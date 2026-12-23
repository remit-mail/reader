import type {
	ConfigImportItem,
	ConfigImportUnresolvedRefItem,
	CreateFilterInput,
	FilterItem,
	ResultList,
	UpdateFilterInput,
} from "../types.js";

/** The folder a filter waits for, and the import that names it. */
export type AwaitedFilterFolder = Pick<ConfigImportItem, "importId"> &
	Pick<ConfigImportUnresolvedRefItem, "accountId" | "folderPath">;

/**
 * A filter an import could not give its folder yet is waited for by a reference
 * on that import. `awaitedFolder` replaces every such reference in the same
 * write as the filter: with the folder it waits for now, or with none when it is
 * `null`. Leaving it out leaves the references alone.
 */
export interface IFilterRepository {
	create(
		input: CreateFilterInput,
		awaitedFolder?: AwaitedFilterFolder,
	): Promise<FilterItem>;
	/** `create`, or `null` and nothing written when a filter has exactly that name. */
	createUnlessNamed(
		input: CreateFilterInput,
		awaitedFolder?: AwaitedFilterFolder,
	): Promise<FilterItem | null>;
	get(accountConfigId: string, filterId: string): Promise<FilterItem>;
	update(
		accountConfigId: string,
		filterId: string,
		input: UpdateFilterInput,
		awaitedFolder?: AwaitedFilterFolder | null,
	): Promise<FilterItem>;
	/**
	 * `update`, only while the filter's state and folder are as in `read`. Writes
	 * nothing and answers `false` otherwise, so the caller can read it again.
	 */
	updateUnchanged(
		read: FilterItem,
		input: UpdateFilterInput,
		awaitedFolder: AwaitedFilterFolder | null,
	): Promise<boolean>;
	/**
	 * End a filter's wait for a folder: write `input` and drop its references, in
	 * one write. Writes nothing and answers `false` when `importId` no longer
	 * holds the reference, or the filter's state or folder changed since `read`.
	 */
	settleAwaitedFolder(
		read: FilterItem,
		importId: string,
		input: Pick<
			UpdateFilterInput,
			"state" | "disabledReason" | "actionMailboxId"
		>,
	): Promise<boolean>;
	delete(accountConfigId: string, filterId: string): Promise<void>;
	listByAccountConfig(accountConfigId: string): Promise<FilterItem[]>;
	/**
	 * A single signed page of an account config's filters via the primary index —
	 * the settings-page/API list (RFC 034). Mirrors
	 * `IMailboxRepository.listByAccount`, so the API surface paginates identically
	 * to `listMailboxes`; `continuationToken` round-trips a backend-native cursor.
	 */
	listPageByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<FilterItem>>;
	listByAccountAndState(
		accountConfigId: string,
		state: FilterItem["state"],
	): Promise<FilterItem[]>;
	/**
	 * Lazily patch a Temporary filter read past its `expiresAt` to `Expired` and
	 * return the refreshed row (RFC 034 Decision 1.2). `expiresAt`/`now` are the
	 * source of truth for whether a filter is still active — `state` is only a
	 * cache of that comparison, refreshed here on whatever read touches the row
	 * next. A no-op (returns the item unchanged) for a Standing filter or one
	 * already Expired.
	 */
	refreshExpiry(item: FilterItem): Promise<FilterItem>;
}
