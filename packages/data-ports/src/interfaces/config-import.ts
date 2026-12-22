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
 * `IFilterRepository`.
 */
export interface IConfigImportRepository {
	create(input: CreateConfigImportInput): Promise<ConfigImportItem>;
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
