import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AccountSettingName,
	ClassificationPresetId,
} from "@remit/domain-enums";
import {
	type ResolvedClassificationProvider,
	resolveClassification,
} from "./classification-resolver.js";
import type { AccountSettingItem, AccountSettingValue } from "./types.js";

const SAVED_AT = 9_000;
const CIPHERTEXT = {
	encryptedDek: "dek",
	encryptedData: "data",
	iv: "iv",
	authTag: "tag",
};

const row = (name: string, value: AccountSettingValue): AccountSettingItem => ({
	accountSettingId: name,
	accountConfigId: "config-1",
	name,
	value,
	createdAt: SAVED_AT,
	updatedAt: SAVED_AT,
});

const preset = (presetId: string) =>
	row(AccountSettingName.ClassificationPresetId, {
		kind: "String",
		value: presetId,
	});

const model = (value: string) =>
	row(AccountSettingName.ClassificationModel, { kind: "String", value });

const baseUrl = (value: string) =>
	row(AccountSettingName.ClassificationBaseUrl, { kind: "String", value });

const apiKey = (savedFor?: string) =>
	row(AccountSettingName.ClassificationApiKey, {
		kind: "Map",
		value: savedFor ? { ...CIPHERTEXT, baseUrl: savedFor } : CIPHERTEXT,
	});

const enabled = (value: boolean) =>
	row(AccountSettingName.ClassificationEnabled, { kind: "Boolean", value });

const dailyLimit = (value: number) =>
	row(AccountSettingName.ClassificationDailyLimit, { kind: "Number", value });

const configured = (
	rows: AccountSettingItem[],
): ResolvedClassificationProvider => {
	const resolved = resolveClassification(rows);
	assert.equal(resolved.state, "Configured");
	return resolved as ResolvedClassificationProvider;
};

const JEV_WITHOUT_KEY = {
	state: "Unrunnable",
	presetId: ClassificationPresetId.Jev,
	reason: "NoApiKey",
};

describe("resolveClassification", () => {
	it("is not configured without a saved preset", () => {
		for (const rows of [[], [enabled(true), dailyLimit(3)]]) {
			assert.deepEqual(resolveClassification(rows), { state: "NotConfigured" });
		}
	});

	it("reports an unknown saved preset", () => {
		assert.deepEqual(resolveClassification([preset("RetiredPreset")]), {
			state: "UnknownPreset",
			presetId: "RetiredPreset",
		});
	});

	it("takes every field from the saved rows when all are saved", () => {
		assert.deepEqual(
			configured([
				preset(ClassificationPresetId.Jev),
				model("jev-saved"),
				baseUrl("https://jev.example"),
				apiKey(),
				enabled(true),
				dailyLimit(7),
			]),
			{
				state: "Configured",
				presetId: ClassificationPresetId.Jev,
				model: "jev-saved",
				baseUrl: "https://jev.example",
				apiKey: { ciphertext: CIPHERTEXT },
				enabled: true,
				dailyLimit: 7,
				classifiesAfter: SAVED_AT,
			},
		);
	});

	it("runs a preset that needs no key without one", () => {
		assert.deepEqual(configured([preset(ClassificationPresetId.Local)]), {
			state: "Configured",
			presetId: ClassificationPresetId.Local,
			model: "clef-flash",
			baseUrl: "http://localhost:8080",
			enabled: false,
			dailyLimit: 500,
			classifiesAfter: SAVED_AT,
		});
	});

	it("cannot run a preset that misses its key", () => {
		assert.deepEqual(
			resolveClassification([preset(ClassificationPresetId.Jev)]),
			JEV_WITHOUT_KEY,
		);
	});

	it("uses a saved key only for the base URL it was saved with", () => {
		const jev = preset(ClassificationPresetId.Jev);
		const key = apiKey("https://own.example");

		assert.ok(configured([jev, baseUrl("https://own.example"), key]).apiKey);
		for (const rows of [
			[jev, key],
			[jev, baseUrl("https://other.example"), key],
		]) {
			assert.deepEqual(resolveClassification(rows), JEV_WITHOUT_KEY);
		}
	});

	it("does not send a key without a base URL to the preset's own", () => {
		assert.deepEqual(
			resolveClassification([preset(ClassificationPresetId.Jev), apiKey()]),
			JEV_WITHOUT_KEY,
		);
	});

	it("cannot run a preset with no base URL from anywhere", () => {
		assert.deepEqual(
			resolveClassification([
				preset(ClassificationPresetId.OpenAiCompatible),
				apiKey(),
			]),
			{
				state: "Unrunnable",
				presetId: ClassificationPresetId.OpenAiCompatible,
				reason: "NoBaseUrl",
			},
		);
	});
});
