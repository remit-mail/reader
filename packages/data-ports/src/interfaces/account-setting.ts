import type {
	AccountItem,
	AccountSettingItem,
	ClaimDailyCountInput,
	DailyCountClaim,
	UpsertAccountSettingInput,
} from "../types.js";

/**
 * An account as somebody read it. One that was removed and imported again has the
 * same id and another `createdAt`.
 */
export type AccountAsRead = Pick<AccountItem, "accountId" | "createdAt">;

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
	/**
	 * `upsert` for a setting of this account or of one of its folders, only while
	 * the account that was read is there. Writes nothing otherwise.
	 */
	upsertOfAccount(
		account: AccountAsRead,
		input: UpsertAccountSettingInput,
	): Promise<void>;
	delete(accountConfigId: string, name: string): Promise<void>;
	/** `delete`, only while the account that was read is there. */
	deleteOfAccount(
		account: AccountAsRead,
		accountConfigId: string,
		name: string,
	): Promise<void>;
	claimDailyCount(input: ClaimDailyCountInput): Promise<DailyCountClaim>;
}
