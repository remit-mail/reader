import type {
	ConfigImportItem,
	CreateConfigImportInput,
	UpdateConfigImportInput,
} from "../types.js";

export type PendingConfigImportRefs = Pick<
	ConfigImportItem,
	"importId" | "unresolvedRefs"
>;

export interface IConfigImportRepository {
	create(input: CreateConfigImportInput): Promise<ConfigImportItem>;
	get(importId: string): Promise<ConfigImportItem>;
	update(
		importId: string,
		input: UpdateConfigImportInput,
	): Promise<ConfigImportItem>;
	/** Newest first, so the caller reads the import a person just ran. */
	listByAccountConfig(accountConfigId: string): Promise<ConfigImportItem[]>;
	/** What the pending imports still wait for, newest first, without their documents. */
	listPendingRefs(accountConfigId: string): Promise<PendingConfigImportRefs[]>;
	/**
	 * Forget the folders earlier imports wait to give these filters, because the
	 * filters' move action has been set since.
	 */
	dropFilterRefs(
		accountConfigId: string,
		filterIds: readonly string[],
	): Promise<void>;
}
