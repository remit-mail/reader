import type {
	AccountConfigResponse,
	ConfigDescriptionResponse,
	ConfigImportReport,
	ImportConfigInput,
} from "@remit/api-openapi-types";
import type { ReaderConfigDocument } from "@remit/config-format/document";
import {
	type ConfigExportIdentity,
	importConfig,
	pendingImportOf,
	readConfigForExport,
} from "@remit/config-transfer";
import type { AccountConfigItem, MailboxItem } from "@remit/data-ports";
import { ConfigNotEmptyError, NotFoundError } from "@remit/data-ports/errors";
import type { CanonicalMailboxRoleValue } from "@remit/data-ports/folder-role";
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
		buildCommit: commit,
	};
};

export const getConfigFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	commit: string,
): Promise<ConfigDescriptionResponse> => {
	const description = await client.accountConfig
		.describe(accountConfigId)
		.catch((err: unknown) => {
			if (err instanceof NotFoundError) return undefined;
			throw err;
		});

	if (!description || description.accountConfig.length === 0) {
		return emptyConfigResponse(accountConfigId, commit);
	}

	const accountConfig = description.accountConfig[0];
	if (!accountConfig) {
		return emptyConfigResponse(accountConfigId, commit);
	}

	// Filter out deleted accounts (tombstone pattern)
	const activeAccounts = description.account.filter(
		(acc) => acc.deletedAt === undefined,
	);

	// Signatures and the display-name/mute overrides are stored per-account in
	// AccountSetting rows (RFC 032). Load the whole set for this config once and
	// key both by accountId so the account mapping below surfaces each without
	// an N+1. The per-account folder-role map (RFC 032
	// exclusive-folder-appointment, #976) rides the same settings rows, grouped
	// the same way.
	const allSettings =
		await client.accountSetting.listByAccountConfig(accountConfigId);
	const signaturesByAccount = groupSignaturesByAccount(allSettings);
	const overridesByAccount = groupAccountOverrides(allSettings);
	const appointmentsByAccount = groupFolderAppointmentsByAccount(allSettings);
	const signatureOf = (accountId: string): AccountSignature =>
		signaturesByAccount.get(accountId) ?? {};
	const overridesOf = (accountId: string): AccountOverrides =>
		overridesByAccount.get(accountId) ?? {};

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
	const pendingImport = pendingImportOf(
		await client.configImport.listByAccountConfig(accountConfigId),
	);

	return {
		accountConfig: toAccountConfigResponse(accountConfig),
		...(pendingImport ? { pendingImport } : {}),
		buildCommit: commit,
		accounts: activeAccounts.map((acc) =>
			toAccountResponse(
				acc,
				signatureOf(acc.accountId),
				overridesOf(acc.accountId),
				resolveFolderAppointments(
					appointmentsByAccount.get(acc.accountId) ?? new Map(),
					mailboxesByAccount.get(acc.accountId) ?? [],
				),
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
