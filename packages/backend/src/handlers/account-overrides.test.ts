import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccountSettingItem } from "@remit/data-ports";
import {
	groupAccountOverrides,
	groupMailboxOverrides,
} from "./account-overrides.js";
import { groupSignaturesByAccount } from "./account-signature.js";

const setting = (
	name: string,
	value: AccountSettingItem["value"],
): AccountSettingItem =>
	({
		accountSettingId: `s-${name}`,
		accountConfigId: "cfg-1",
		name,
		value,
		createdAt: 0,
		updatedAt: 0,
	}) as AccountSettingItem;

const stringSetting = (name: string, value: string): AccountSettingItem =>
	setting(name, { kind: "String", value });

describe("groupAccountOverrides", () => {
	it("groups displayName and muted overrides by accountId", () => {
		const settings = [
			stringSetting("AccountDisplayName#acc-1", "Alice"),
			stringSetting("AccountDisplayName#acc-2", "Bob"),
		];
		const grouped = groupAccountOverrides(settings);
		assert.equal(grouped.get("acc-1")?.displayName, "Alice");
		assert.equal(grouped.get("acc-2")?.displayName, "Bob");
	});

	it("groups the compose-language list by accountId", () => {
		const settings = [
			setting("AccountComposeLanguages#acc-1", {
				kind: "StringList",
				value: ["nl", "en"],
			}),
			stringSetting("AccountDisplayName#acc-1", "Alice"),
		];
		const grouped = groupAccountOverrides(settings);
		assert.deepEqual(grouped.get("acc-1")?.composeLanguages, ["nl", "en"]);
		assert.equal(grouped.get("acc-1")?.displayName, "Alice");
	});

	it("ignores a compose-language row stored under the wrong value kind", () => {
		const settings = [stringSetting("AccountComposeLanguages#acc-1", "nl")];
		const grouped = groupAccountOverrides(settings);
		assert.equal(grouped.get("acc-1"), undefined);
	});

	it("passes over a setting that another release wrote", () => {
		const grouped = groupAccountOverrides([
			stringSetting("AccountDisplayName#acc-1", "Alice"),
			stringSetting("FromAnotherRelease#acc-1", "new"),
		]);
		assert.deepEqual([...grouped], [["acc-1", { displayName: "Alice" }]]);
	});
});

describe("groupMailboxOverrides", () => {
	it("groups displayNameOverride and muted overrides by mailboxId", () => {
		const settings = [stringSetting("MailboxDisplayName#mb-1", "Work")];
		const grouped = groupMailboxOverrides(settings);
		assert.equal(grouped.get("mb-1")?.displayNameOverride, "Work");
	});

	it("passes over a setting that another release wrote", () => {
		const grouped = groupMailboxOverrides([
			stringSetting("MailboxDisplayName#mb-1", "Bills"),
			stringSetting("FromAnotherRelease#mb-1", "new"),
		]);
		assert.deepEqual(
			[...grouped],
			[["mb-1", { displayNameOverride: "Bills" }]],
		);
	});
});

describe("groupSignaturesByAccount", () => {
	it("passes over a setting that another release wrote", () => {
		const grouped = groupSignaturesByAccount([
			stringSetting("AccountSignaturePlainText#acc-1", "Alice"),
			stringSetting("FromAnotherRelease#acc-1", "new"),
		]);
		assert.deepEqual([...grouped], [["acc-1", { plainText: "Alice" }]]);
	});
});
