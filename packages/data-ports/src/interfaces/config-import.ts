import type {
	ConfigImportItem,
	ConfigImportUnresolvedRefItem,
	StartConfigImportInput,
} from "../types.js";

export type PendingConfigImportRefs = Pick<
	ConfigImportItem,
	"importId" | "unresolvedRefs"
>;

/**
 * An import is Pending while it holds a reference and Complete once it holds
 * none, also while it still writes. A filter's reference changes only together
 * with the filter, through `IFilterRepository`.
 *
 * An import runs from `start` to `end`, and a configuration has at most one that
 * runs.
 *
 * Nothing can tell an import that was cut off from a slow one, so a refused
 * `start` asks: it marks the running import, and the next `keepRunning` of that
 * import takes the mark off. A `start` that finds the mark still there takes
 * over. An import that lost its place that way creates nothing more, because
 * each create it makes is conditional on it still running.
 */
export interface IConfigImportRepository {
	/** Null when another import of the configuration still runs. */
	start(input: StartConfigImportInput): Promise<ConfigImportItem | null>;
	/** Rejects with `ImportTakenOverError` once another import took over. */
	keepRunning(importId: string): Promise<void>;
	/** Stops the import, adding `refs` to what it waits for. */
	end(
		importId: string,
		refs: readonly ConfigImportUnresolvedRefItem[],
	): Promise<void>;
	/** Removes a running import that has written nothing. */
	discard(importId: string): Promise<void>;
	get(importId: string): Promise<ConfigImportItem>;
	/** Newest first, so the caller reads the import a person just ran. */
	listByAccountConfig(accountConfigId: string): Promise<ConfigImportItem[]>;
	/** What the pending imports still wait for, newest first, without their documents. */
	listPendingRefs(accountConfigId: string): Promise<PendingConfigImportRefs[]>;
	/** Writes nothing when the import no longer holds `ref`. */
	replaceRef(
		importId: string,
		ref: ConfigImportUnresolvedRefItem,
		next: ConfigImportUnresolvedRefItem | null,
	): Promise<void>;
}
