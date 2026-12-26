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
	 * `update`, only while the account is not removed and its servers, logins and
	 * passwords are as in `read`. Writes nothing and answers `null` otherwise.
	 */
	updateUnchanged(
		read: AccountItem,
		input: UpdateAccountInput,
		remove?: RemovableAccountField[],
	): Promise<AccountItem | null>;
	/**
	 * `update` for what a job found out about the sign-in it used, only while the
	 * account is not removed and still has that sign-in. `refreshTokenHash` is the
	 * `oauthRefreshTokenHash` that the job used, and undefined when it found none.
	 * Writes nothing and answers `null` otherwise, so an old job never undoes a
	 * sign-in that came after it.
	 */
	updateSignIn(
		accountId: string,
		refreshTokenHash: string | undefined,
		input: UpdateAccountInput,
		remove?: RemovableAccountField[],
	): Promise<AccountItem | null>;
	/**
	 * `updateUnchanged` for a new sign-in, only while the sign-in is as in `read`
	 * too. Throws `AccountOvertakenError` otherwise. A sync can renew the token of
	 * a sign-in, so no other write waits for that.
	 *
	 * The same commit sets `watchedUntil` of its calendars to 0: the provider's
	 * reports can have ended with the sign-in before.
	 */
	updateAsRead(
		read: AccountItem,
		input: UpdateAccountInput,
		remove?: RemovableAccountField[],
	): Promise<AccountItem>;
	markAuthenticated(accountId: string): Promise<AccountItem>;
	/**
	 * Mark an account as removed. The same commit forgets its password and sign-in
	 * token, and takes its connected calendars with their open changes. A row that
	 * is already gone was removed, so it is no error.
	 *
	 * Throws `CalendarOvertakenError` and writes nothing when the account has an
	 * open change that isn't in `changeIds`. Every edit gives a change a new id, so
	 * none is lost that the caller hasn't seen.
	 */
	markRemoved(
		accountId: string,
		deletedAt: number,
		changeIds?: readonly string[],
	): Promise<void>;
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
