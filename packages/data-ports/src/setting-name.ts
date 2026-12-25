import type { AccountSettingName } from "@remit/domain-enums";

export type AccountSettingNameValue =
	(typeof AccountSettingName)[keyof typeof AccountSettingName];

/**
 * Separator between a setting's base enum member and its per-target suffix in a
 * composite stored name (e.g. `AccountSignaturePlainText#<accountId>`). Some
 * settings are per-account, but `AccountSetting` is keyed per accountConfigId, so
 * the stored `name` encodes the target after this separator. The registry still
 * validates by the base member; readers filter by the suffix.
 */
export const SETTING_NAME_SEPARATOR = "#";

/**
 * A persisted setting `name`. Either a plain closed-enum member or a composite
 * `<base>#<suffix>` for a per-target setting. Always a `string` whose first
 * segment is a known base member.
 */
export type StoredSettingName = string;

/** Compose the stored name for a per-target setting (e.g. one signature per account). */
export function composeSettingName(
	base: AccountSettingNameValue,
	target: string,
): StoredSettingName {
	return `${base}${SETTING_NAME_SEPARATOR}${target}`;
}

/** The two parts of a stored name. A setting without a target has an empty one. */
export const splitSettingName = (
	name: StoredSettingName,
): { base: string; target: string } => {
	const index = name.indexOf(SETTING_NAME_SEPARATOR);
	if (index === -1) return { base: name, target: "" };
	return {
		base: name.slice(0, index),
		target: name.slice(index + SETTING_NAME_SEPARATOR.length),
	};
};
