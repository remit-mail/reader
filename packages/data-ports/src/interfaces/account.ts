import type {
	AccountDescription,
	AccountItem,
	AccountSchedulerPage,
	CreateAccountInput,
	RemovableAccountField,
	ResultList,
	UpdateAccountInput,
} from "../types.js";

export interface IAccountRepository {
	/**
	 * Throws `AccountOvertakenError` when the person already has an account for
	 * this `providerAccountId`, so two sign-ins at once make one row, and when the
	 * `accountId` is taken.
	 */
	create(input: CreateAccountInput): Promise<AccountItem>;
	get(accountId: string): Promise<AccountItem>;
	get(accountIds: string[]): Promise<AccountItem[]>;
	update(
		accountId: string,
		input: UpdateAccountInput,
		remove?: RemovableAccountField[],
	): Promise<AccountItem>;
	/**
	 * Updates an account only while it isn't removed and still holds the sign-in
	 * that was read. Throws `AccountOvertakenError` otherwise.
	 */
	updateAsRead(
		read: Pick<AccountItem, "accountId" | "oauthRefreshTokenHash">,
		input: UpdateAccountInput,
		remove?: RemovableAccountField[],
	): Promise<AccountItem>;
	markAuthenticated(accountId: string): Promise<AccountItem>;
	/**
	 * Mark an account as removed and forget its password and sign-in token in the
	 * same write. A row that is already gone was removed, so it is no error.
	 */
	markRemoved(accountId: string, deletedAt: number): Promise<void>;
	delete(accountId: string): Promise<void>;
	deleteMany(accountIds: string[]): Promise<void>;
	list(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<AccountItem>>;
	listAllByAccountConfig(accountConfigId: string): Promise<AccountItem[]>;
	listMailSourcesByAccountConfig(
		accountConfigId: string,
	): Promise<AccountItem[]>;
	describe(accountId: string): Promise<AccountDescription>;
	listAll(): Promise<AccountItem[]>;
	incrementMailboxSynced(accountId: string): Promise<AccountItem>;
	/**
	 * Page through every account system-wide, oldest-created first, for the
	 * scheduled-sync tick (#1247). Unlike `list()` this is not accountConfig
	 * scoped and the cursor is a raw backend-native token (no salt/tamper
	 * checking) — internal use only, never exposed over the API.
	 */
	listAllAccountsPage(options?: {
		limit?: number;
		cursor?: string;
	}): Promise<AccountSchedulerPage>;
}
