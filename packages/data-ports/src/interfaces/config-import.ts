import type {
	ConfigImportItem,
	ConfigImportUnresolvedRefItem,
	CreateConfigImportInput,
} from "../types.js";

export type PendingConfigImportRefs = Pick<
	ConfigImportItem,
	"importId" | "unresolvedRefs"
>;

/**
 * An import is Pending while it holds a reference and Complete once it holds
 * none. A filter's reference changes only together with the filter, through
 * `IFilterRepository`. A reference to an account that is gone is not stored.
 */
export interface IConfigImportRepository {
	/**
	 * Throws `AccountOvertakenError` when one of `heldAccountIds`, the accounts
	 * here that the document has, was removed since the caller read it.
	 */
	create(
		input: CreateConfigImportInput,
		heldAccountIds?: readonly string[],
	): Promise<ConfigImportItem>;
	get(importId: string): Promise<ConfigImportItem>;
	/** Newest first, so the caller reads the import a person just ran. */
	listByAccountConfig(accountConfigId: string): Promise<ConfigImportItem[]>;
	/** What the pending imports still wait for, newest first, without their documents. */
	listPendingRefs(accountConfigId: string): Promise<PendingConfigImportRefs[]>;
	addRefs(
		importId: string,
		refs: readonly ConfigImportUnresolvedRefItem[],
	): Promise<void>;
	/** Writes nothing when the import no longer holds `ref`. */
	replaceRef(
		importId: string,
		ref: ConfigImportUnresolvedRefItem,
		next: ConfigImportUnresolvedRefItem | null,
	): Promise<void>;
}
