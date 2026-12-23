import type {
	ConfigImportItem,
	ConfigImportUnresolvedRefItem,
	StartConfigImportInput,
} from "../types.js";
import type { IAccountRepository } from "./account.js";
import type { IAccountConfigRepository } from "./account-config.js";
import type { IAccountSettingRepository } from "./account-setting.js";
import type { IFilterRepository } from "./filter.js";
import type { ILabelRepository } from "./label.js";

/**
 * An import that writes. Everything goes through `stores`: a write there commits
 * only while the import runs, in one step with that check, and rejects with
 * `ImportTakenOverError` once another import took over.
 */
export interface ConfigImportRun {
	importId: string;
	stores: {
		accountConfig: Pick<IAccountConfigRepository, "get" | "create" | "update">;
		account: Pick<IAccountRepository, "create" | "update">;
		accountSetting: Pick<IAccountSettingRepository, "upsert" | "delete">;
		label: Pick<ILabelRepository, "create" | "update">;
		filter: Pick<IFilterRepository, "get" | "create" | "updateUnchanged">;
	};
	/** The same check, for a write to a store that cannot commit with it. */
	keepRunning(): Promise<void>;
	/** Stops the import, adding `refs` to what it waits for. */
	end(refs: readonly ConfigImportUnresolvedRefItem[]): Promise<void>;
	/** Removes the record of an import that has written nothing. */
	discard(): Promise<void>;
}

export type PendingConfigImportRefs = Pick<
	ConfigImportItem,
	"importId" | "unresolvedRefs"
>;

/**
 * An import is Pending while it holds a reference and Complete once it holds
 * none, also while it still writes. A filter's reference changes only together
 * with the filter, through `IFilterRepository`.
 *
 * An import runs from `start` to its `end`, and a configuration has at most one
 * that runs.
 *
 * Nothing can tell an import that was cut off from a slow one, so a refused
 * `start` asks: it marks the running import, and the next write of that import
 * takes the mark off. A `start` that finds the mark still there takes over.
 */
export interface IConfigImportRepository {
	/** Null when another import of the configuration still runs. */
	start(input: StartConfigImportInput): Promise<ConfigImportRun | null>;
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
