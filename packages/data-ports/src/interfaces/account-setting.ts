import type {
	AccountSettingItem,
	ClaimDailyCountInput,
	DailyCountClaim,
	UpsertAccountSettingInput,
} from "../types.js";

export interface IAccountSettingRepository {
	get(
		accountConfigId: string,
		name: string,
	): Promise<AccountSettingItem | null>;
	getMany(
		accountConfigIds: readonly string[],
		names: readonly string[],
	): Promise<AccountSettingItem[]>;
	listByAccountConfig(accountConfigId: string): Promise<AccountSettingItem[]>;
	upsert(input: UpsertAccountSettingInput): Promise<AccountSettingItem>;
	/** Writes a setting that carries this account in its name, while the account is there. */
	upsertOfAccount(
		accountId: string,
		input: UpsertAccountSettingInput,
	): Promise<void>;
	delete(accountConfigId: string, name: string): Promise<void>;
	claimDailyCount(input: ClaimDailyCountInput): Promise<DailyCountClaim>;
}
