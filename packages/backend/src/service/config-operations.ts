import type {
	AccountConfigResponse,
	ConfigDescriptionResponse,
	ConfigImportReport,
	ImportConfigInput,
	SignInProvider,
} from "@remit/api-openapi-types";
import type { ReaderConfigDocument } from "@remit/config-format/document";
import {
	type ConfigExportIdentity,
	importConfig,
	pendingImportOf,
	readConfigForExport,
} from "@remit/config-transfer";
import type {
	AccountConfigItem,
	AccountItem,
	MailboxItem,
} from "@remit/data-ports";
import { linkedProviderOf } from "@remit/data-ports/account-sign-in";
import { ConfigNotEmptyError } from "@remit/data-ports/errors";
import type { CanonicalMailboxRoleValue } from "@remit/data-ports/folder-role";
import { listedProvider, type ProviderList } from "@remit/mail-oauth-service";
import { toAccountResponse } from "../handlers/account-guards.js";
import {
	type AccountOverrides,
	groupAccountOverrides,
} from "../handlers/account-overrides.js";
import {
	type AccountSignature,
	groupSignaturesByAccount,
} from "../handlers/account-signature.js";
import {
	groupFolderAppointmentsByAccount,
	resolveFolderAppointments,
	writeFolderRoleAppointment,
} from "../handlers/folder-role-appointments.js";
import type { RemitClient } from "./data-client.js";
import { signInProvidersOf, toAccountSignIn } from "./sign-in.js";
import { startRead } from "./start-read.js";

const toAccountConfigResponse = (
	config: AccountConfigItem,
): AccountConfigResponse => ({
	accountConfigId: config.accountConfigId,
	userId: config.userId,
	name: config.name,
	state: ((config as unknown as { state?: string }).state ??
		"active") as AccountConfigResponse["state"],
	createdAt: config.createdAt,
	updatedAt: config.updatedAt,
});

/**
 * Returned by GET /config when no AccountConfig row exists yet for this user.
 * GET must never mutate state, so instead of creating a row we synthesize a
 * stable, empty shape the frontend can render as a "no accounts yet" state.
 * The POST account-creation flow will materialize the real row when the user
 * adds their first account.
 */
const emptyConfigResponse = (
	accountConfigId: string,
	commit: string,
	signInProviders: SignInProvider[],
): ConfigDescriptionResponse => {
	const now = Date.now();
	return {
		accountConfig: {
			accountConfigId,
			userId: accountConfigId,
			state: "active",
			createdAt: now,
			updatedAt: now,
		},
		accounts: [],
		signInProviders,
		buildCommit: commit,
	};
};

export const getConfigFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	commit: string,
	providers: ProviderList,
): Promise<ConfigDescriptionResponse> => {
	const accountsRead = startRead(
		client.account.listAllByAccountConfig(accountConfigId),
	);
	const settingsRead = startRead(
		client.accountSetting.listByAccountConfig(accountConfigId),
	);
	const importsRead = startRead(
		client.configImport.listByAccountConfig(accountConfigId),
	);
	const providersRead = startRead(providers());
	const [accountConfig] = await client.accountConfig.get([accountConfigId]);
	if (!accountConfig) {
		return emptyConfigResponse(
			accountConfigId,
			commit,
			signInProvidersOf(await providersRead),
		);
	}

	// Filter out deleted accounts (tombstone pattern)
	const accounts = await accountsRead;
	const activeAccounts = accounts.filter((acc) => acc.deletedAt === undefined);

	// Signatures and the display-name/mute overrides are stored per-account in
	// AccountSetting rows (RFC 032). Load the whole set for this config once and
	// key both by accountId so the account mapping below surfaces each without
	// an N+1. The per-account folder-role map (RFC 032
	// exclusive-folder-appointment, #976) rides the same settings rows, grouped
	// the same way.
	const allSettings = await settingsRead;
	const signaturesByAccount = groupSignaturesByAccount(allSettings);
	const overridesByAccount = groupAccountOverrides(allSettings);
	const appointmentsByAccount = groupFolderAppointmentsByAccount(allSettings);
	const signatureOf = (accountId: string): AccountSignature =>
		signaturesByAccount.get(accountId) ?? {};
	const overridesOf = (accountId: string): AccountOverrides =>
		overridesByAccount.get(accountId) ?? {};

	const listed = await providersRead;
	const openChangesRead = startRead(
		activeAccounts.some(linkedProviderOf)
			? client.calendarStore.repos.calendarChange.list(accountConfigId)
			: Promise.resolve([]),
	);

	// One mailbox list per account, fetched in parallel: `findFolderForRole`
	// needs each account's folders to fill any role the user hasn't appointed
	// yet (RFC 032: "the map is never empty for a normal provider").
	const mailboxesByAccount = new Map<string, MailboxItem[]>(
		await Promise.all(
			activeAccounts.map(
				async (acc): Promise<[string, MailboxItem[]]> => [
					acc.accountId,
					await client.mailbox.listAllByAccount(acc.accountId),
				],
			),
		),
	);

	// An import that named folders IMAP had not produced yet rides the config
	// read rather than a route of its own, so nothing has to poll for it.
	const pendingImport = pendingImportOf(await importsRead);

	const openChanges = await openChangesRead;
	const signInOf = (acc: AccountItem) => {
		const key = linkedProviderOf(acc);
		if (!key) return undefined;
		return toAccountSignIn(
			acc,
			listedProvider(listed, key).provider,
			openChanges.filter(({ accountId }) => accountId === acc.accountId).length,
		);
	};

	return {
		accountConfig: toAccountConfigResponse(accountConfig),
		...(pendingImport ? { pendingImport } : {}),
		buildCommit: commit,
		signInProviders: signInProvidersOf(listed),
		accounts: activeAccounts.map((acc) =>
			toAccountResponse(
				acc,
				signatureOf(acc.accountId),
				overridesOf(acc.accountId),
				resolveFolderAppointments(
					appointmentsByAccount.get(acc.accountId) ?? new Map(),
					mailboxesByAccount.get(acc.accountId) ?? [],
				),
				signInOf(acc),
			),
		),
	};
};

export const exportConfigFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	identity: ConfigExportIdentity,
): Promise<{ schemaVersion: number; document: ReaderConfigDocument }> => {
	const document = await readConfigForExport(client, accountConfigId, identity);
	return { schemaVersion: document.schemaVersion, document };
};

export const importConfigFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	body: ImportConfigInput,
): Promise<ConfigImportReport> => {
	const outcome = await importConfig(
		{
			repositories: client,
			appointFolderRole: (
				configId,
				accountId,
				role,
				mailboxId,
				lastKnownPath,
			) =>
				writeFolderRoleAppointment(
					client.accountSetting,
					configId,
					accountId,
					role as CanonicalMailboxRoleValue,
					mailboxId,
					lastKnownPath,
				),
		},
		{
			accountConfigId,
			document: body.document,
			mode: body.mode ?? "validate",
			onExisting: body.onExisting ?? "abort",
		},
	);

	if (outcome.outcome === "conflict") {
		throw new ConfigNotEmptyError(
			outcome.conflict.message,
			outcome.conflict.details,
		);
	}
	return outcome.report;
};
