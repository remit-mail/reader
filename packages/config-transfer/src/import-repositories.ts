import type {
	AccountAsRead,
	AccountConfigItem,
	CreateAccountConfigInput,
	IAccountRepository,
	IAccountSettingRepository,
	IAddressRepository,
	IConfigImportRepository,
	IFilterRepository,
	ILabelRepository,
	IMailboxRepository,
	UpdateAccountConfigInput,
} from "@remit/data-ports";
import type { ProviderList } from "@remit/mail-oauth-service";

/**
 * Everything the import reads and writes, and nothing else. Repositories rather
 * than a client or an HTTP surface, for the same reason the export takes them:
 * what a configuration contains is decided here, not by whichever process
 * happens to be holding the file.
 */
export interface ConfigImportRepositories {
	accountConfig: {
		get: (accountConfigId: string) => Promise<AccountConfigItem>;
		create: (input: CreateAccountConfigInput) => Promise<AccountConfigItem>;
		update: (
			accountConfigId: string,
			input: UpdateAccountConfigInput,
		) => Promise<AccountConfigItem>;
	};
	account: Pick<
		IAccountRepository,
		"listAllByAccountConfig" | "create" | "updateUnchanged"
	>;
	accountSetting: Pick<
		IAccountSettingRepository,
		"listByAccountConfig" | "getMany" | "upsert" | "upsertOfAccount"
	>;
	mailbox: Pick<IMailboxRepository, "listAllByAccount" | "readAgain">;
	label: Pick<ILabelRepository, "listByAccountConfig" | "upsertByName">;
	filter: Pick<
		IFilterRepository,
		"listByAccountConfig" | "get" | "createUnlessNamed" | "updateUnchanged"
	>;
	/**
	 * Not the suggest listing, for the reason the export refuses it too: what a
	 * configuration already holds is decided over every stored row, junk-only
	 * ones included (#1029).
	 */
	address: Pick<
		IAddressRepository,
		| "listAllByAccountConfigPage"
		| "upsertAddress"
		| "mergeFlags"
		| "deleteManyAddresses"
	>;
	configImport: Pick<IConfigImportRepository, "create" | "addRefs">;
}

/**
 * Persist one role's folder appointment. Injected rather than composed here:
 * an appointment row means a person decided, and it keeps that meaning only
 * while one writer produces it — the same one every other appointment in the
 * repo goes through.
 */
export type AppointFolderRole = (
	accountConfigId: string,
	account: AccountAsRead,
	role: string,
	mailboxId: string,
	lastKnownPath: string,
) => Promise<void>;

export interface ConfigImportDeps {
	repositories: ConfigImportRepositories;
	appointFolderRole: AppointFolderRole;
	/** Whether somebody can sign in here with the provider of an account. */
	providers: ProviderList;
	now?: () => number;
}
