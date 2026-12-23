import type {
	ConfigImportRun,
	IAccountRepository,
	IAddressRepository,
	IConfigImportRepository,
	IFilterRepository,
	ILabelRepository,
	IMailboxRepository,
} from "@remit/data-ports";

/**
 * Everything the import reads and writes, and nothing else. Repositories rather
 * than a client or an HTTP surface, for the same reason the export takes them:
 * what a configuration contains is decided here, not by whichever process
 * happens to be holding the file.
 */
export interface ConfigImportRepositories {
	account: Pick<IAccountRepository, "listAllByAccountConfig">;
	mailbox: Pick<IMailboxRepository, "listAllByAccount">;
	label: Pick<ILabelRepository, "listByAccountConfig">;
	filter: Pick<IFilterRepository, "listByAccountConfig">;
	/**
	 * Not the suggest listing, for the reason the export refuses it too: what a
	 * configuration already holds is decided over every stored row, junk-only
	 * ones included (#1029).
	 */
	address: Pick<
		IAddressRepository,
		"listAllByAccountConfigPage" | "upsertAddress" | "mergeFlags"
	>;
	/** Starts the import, and hands it the stores it writes. */
	configImport: Pick<IConfigImportRepository, "start">;
}

/**
 * Persist one role's folder appointment. Injected rather than composed here:
 * an appointment row means a person decided, and it keeps that meaning only
 * while one writer produces it — the same one every other appointment in the
 * repo goes through.
 */
export type AppointFolderRole = (
	accountConfigId: string,
	accountId: string,
	role: string,
	mailboxId: string,
	lastKnownPath: string,
) => Promise<void>;

export interface ConfigImportDeps {
	repositories: ConfigImportRepositories;
	appointFolderRoleIn: (
		accountSetting: ConfigImportRun["stores"]["accountSetting"],
	) => AppointFolderRole;
}
