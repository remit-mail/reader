import type {
	ClassificationPresetId,
	ClassificationUnrunnableReason,
} from "@remit/api-openapi-types";
import {
	AccountSettingName,
	ClassificationUnrunnableReason as UnrunnableReason,
} from "@remit/domain-enums";
import {
	type AccountSettingValueFor,
	parseAccountSettingValue,
} from "./account-settings.js";
import {
	CLASSIFICATION_PRESETS,
	CLASSIFICATION_SETTING_NAMES,
	type ClassificationApiKeyCiphertext,
	DEFAULT_CLASSIFICATION_DAILY_LIMIT,
	isClassificationPresetId,
} from "./classification-presets.js";
import type { IAccountSettingRepository } from "./interfaces/account-setting.js";
import type { AccountSettingItem } from "./types.js";
export type ClassificationSettingRow = Pick<
	AccountSettingItem,
	"name" | "value" | "updatedAt"
>;

export type SavedClassificationApiKey = {
	ciphertext: ClassificationApiKeyCiphertext;
};

export interface ResolvedClassificationProvider<
	Saved = SavedClassificationApiKey,
> {
	state: "Configured";
	presetId: ClassificationPresetId;
	model: string;
	baseUrl: string;
	/** Absent when no key is saved for this base URL. */
	apiKey?: Saved;
	enabled: boolean;
	dailyLimit: number;
	classifiesAfter: number;
}

export type ResolvedClassification<Saved = SavedClassificationApiKey> =
	| { state: "NotConfigured" }
	| { state: "UnknownPreset"; presetId: string }
	| {
			state: "Unrunnable";
			presetId: ClassificationPresetId;
			reason: ClassificationUnrunnableReason;
	  }
	| ResolvedClassificationProvider<Saved>;

const settingOf = (
	rows: readonly ClassificationSettingRow[],
	name: string,
): ClassificationSettingRow | undefined =>
	rows.find((row) => row.name === name);

const savedValue = <N extends (typeof CLASSIFICATION_SETTING_NAMES)[number]>(
	rows: readonly ClassificationSettingRow[],
	name: N,
): AccountSettingValueFor<N>["value"] | undefined => {
	const row = settingOf(rows, name);
	return row ? parseAccountSettingValue(name, row.value).value : undefined;
};

/** A key saved before keys carried a base URL counts only for a saved one: never send it to the preset's own. */
const isKeyFor = (
	{ ciphertext }: Partial<SavedClassificationApiKey>,
	savedBaseUrl: string | undefined,
	baseUrl: string,
): boolean =>
	ciphertext === undefined || (ciphertext.baseUrl ?? savedBaseUrl) === baseUrl;

export const savedClassificationApiKey = (
	rows: readonly ClassificationSettingRow[],
): SavedClassificationApiKey | undefined => {
	const ciphertext = savedValue(rows, AccountSettingName.ClassificationApiKey);
	return ciphertext === undefined ? undefined : { ciphertext };
};

export const resolveClassificationWith = <
	Saved extends Partial<SavedClassificationApiKey>,
>(
	rows: readonly ClassificationSettingRow[],
	savedApiKey: Saved | undefined,
): ResolvedClassification<Saved> => {
	const presetRow = settingOf(rows, AccountSettingName.ClassificationPresetId);
	if (presetRow === undefined) return { state: "NotConfigured" };
	const presetId = parseAccountSettingValue(
		AccountSettingName.ClassificationPresetId,
		presetRow.value,
	).value;
	if (!isClassificationPresetId(presetId)) {
		return { state: "UnknownPreset", presetId };
	}
	const preset = CLASSIFICATION_PRESETS[presetId];
	const savedBaseUrl = savedValue(
		rows,
		AccountSettingName.ClassificationBaseUrl,
	);
	const baseUrl = savedBaseUrl ?? preset.defaultBaseUrl;
	if (baseUrl === undefined) {
		return {
			state: "Unrunnable",
			presetId,
			reason: UnrunnableReason.NoBaseUrl,
		};
	}
	const apiKey =
		savedApiKey && isKeyFor(savedApiKey, savedBaseUrl, baseUrl)
			? savedApiKey
			: undefined;
	if (preset.needsKey && apiKey === undefined) {
		return {
			state: "Unrunnable",
			presetId,
			reason: UnrunnableReason.NoApiKey,
		};
	}
	return {
		state: "Configured",
		presetId,
		model:
			savedValue(rows, AccountSettingName.ClassificationModel) ??
			preset.defaultModel,
		baseUrl,
		...(apiKey && { apiKey }),
		enabled:
			savedValue(rows, AccountSettingName.ClassificationEnabled) ?? false,
		dailyLimit:
			savedValue(rows, AccountSettingName.ClassificationDailyLimit) ??
			DEFAULT_CLASSIFICATION_DAILY_LIMIT,
		classifiesAfter: presetRow.updatedAt,
	};
};

export const resolveClassification = (
	rows: readonly ClassificationSettingRow[],
): ResolvedClassification =>
	resolveClassificationWith(rows, savedClassificationApiKey(rows));

export interface ClassificationResolverDeps {
	accountSetting: Pick<IAccountSettingRepository, "getMany">;
}

export const readClassificationRows = (
	deps: ClassificationResolverDeps,
	accountConfigId: string,
): Promise<ClassificationSettingRow[]> =>
	deps.accountSetting.getMany([accountConfigId], CLASSIFICATION_SETTING_NAMES);

export const readResolvedClassification = async (
	deps: ClassificationResolverDeps,
	accountConfigId: string,
): Promise<ResolvedClassification> =>
	resolveClassification(await readClassificationRows(deps, accountConfigId));
