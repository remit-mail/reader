import type {
	AccountResponse,
	AccountService as AccountServiceName,
	FolderAppointment,
	UpdateAccountInput,
} from "@remit/api-openapi-types";
import {
	type AccountItem,
	changedServers,
	isSameHost,
} from "@remit/data-ports";
import {
	AccountPasswordRequiredError,
	BadRequestError,
	ConflictError,
} from "@remit/data-ports/errors";
import { AccountAuthType, AccountService } from "@remit/domain-enums";
import {
	microsoftServicesGranted,
	orderServices,
} from "@remit/mail-oauth-service";
import { shownConnection } from "@remit/mailbox-service";
import type { AccountOverrides } from "./account-overrides.js";
import type { AccountSignature } from "./account-signature.js";

/**
 * Natural key identifying "the same mailbox in the same place" within an
 * account config. IMAP host and login username are both case-insensitive, so we
 * fold to lowercase before comparing. Used as the explicit server-side
 * uniqueness key now that message identity is account-scoped (entropy per
 * onboard) and no longer incidentally dedups duplicate onboards (#633/#635).
 */
export interface MailboxNaturalKey {
	imapHost: string;
	username: string;
}

const mailboxKeyOf = (key: MailboxNaturalKey): string =>
	`${key.imapHost.toLowerCase()}\u0000${key.username.toLowerCase()}`;

/**
 * Find an existing ACTIVE (non-deleted) account that occupies the same
 * mailbox-in-the-same-place as `key`. Soft-deleted accounts are ignored so a
 * re-onboard after delete still succeeds.
 *
 * Callers pass the accounts already scoped to one account config (the natural
 * key's accountConfigId component), so this only matches on host + username.
 */
export const findActiveDuplicateMailbox = (
	existing: AccountItem[],
	key: MailboxNaturalKey,
): AccountItem | undefined => {
	const target = mailboxKeyOf(key);
	return existing.find(
		(account) =>
			!account.deletedAt &&
			mailboxKeyOf({
				imapHost: account.imapHost,
				username: account.username,
			}) === target,
	);
};

/**
 * Reject the create when an active account already onboards the same mailbox in
 * the same place. Surfaces as a typed 409 ConflictError so the web-client can
 * show a "already added" message instead of silently creating a duplicate.
 */
export const assertNoDuplicateMailbox = (
	existing: AccountItem[],
	key: MailboxNaturalKey,
): void => {
	const duplicate = findActiveDuplicateMailbox(existing, key);
	if (!duplicate) return;
	throw new ConflictError(
		`An account for ${key.username} on ${key.imapHost} already exists`,
	);
};

/** Rejects OAuth accounts that must go through the dedicated connect flow. */
export const assertNotOAuthCreate = (authType: string | undefined): void => {
	if (authType !== undefined && authType !== AccountAuthType.Password) {
		throw new BadRequestError(
			"OAuth accounts must be created via the OAuth connect flow (POST /accounts/oauth/microsoft/start)",
		);
	}
};

/** Rejects password-auth account creation when no password is supplied. */
export const assertPasswordProvided = (
	authType: string | undefined,
	password: string | undefined,
): void => {
	const isPasswordAuth = authType === AccountAuthType.Password || !authType;
	if (isPasswordAuth && !password) {
		throw new BadRequestError(
			"password is required when authType is 'password' (or when authType is omitted)",
		);
	}
};

/** The SMTP server the app fills in on every save of an account without one. */
const filledInSmtpHost = (imapHost: string): string =>
	imapHost.trim().replace(/^imap\./i, "smtp.");

type ServerSettings = Pick<
	UpdateAccountInput,
	| "imapHost"
	| "imapPort"
	| "imapTls"
	| "imapStartTls"
	| "smtpEnabled"
	| "smtpHost"
	| "smtpPort"
	| "smtpTls"
	| "smtpStartTls"
>;

export interface ServerUpdate {
	settings: ServerSettings;
	/** The password of the account is for the new SMTP server too. */
	dropsSmtpPassword: boolean;
}

/**
 * The server settings an update saves. Another server needs its password in the
 * same update.
 *
 * The app sends every server on every save, and fills in an empty SMTP server
 * by itself. Without a password that isn't a wish to send, so the account goes
 * on without an SMTP server.
 */
export const resolveServerUpdate = (
	account: AccountItem,
	input: UpdateAccountInput,
): ServerUpdate => {
	const next = {
		imapHost: input.imapHost ?? account.imapHost,
		imapPort: input.imapPort ?? account.imapPort,
		imapTls: input.imapTls ?? account.imapTls,
		smtpHost: input.smtpHost ?? account.smtpHost,
		smtpPort: input.smtpPort ?? account.smtpPort,
		smtpTls: input.smtpTls ?? account.smtpTls,
	};
	const changed = changedServers(account, next);
	const imap = {
		imapHost: input.imapHost,
		imapPort: input.imapPort,
		imapTls: input.imapTls,
		imapStartTls: input.imapStartTls,
	};

	if (
		(account.authType ?? AccountAuthType.Password) !==
			AccountAuthType.Password &&
		(changed.imap || changed.smtp)
	) {
		throw new BadRequestError(
			`${account.email} signs in with its provider, so its mail servers can't be changed.`,
		);
	}
	if (changed.imap && !input.password) {
		throw new AccountPasswordRequiredError(account.email, next.imapHost);
	}
	const smtpUsername = (input.smtpUsername ?? account.smtpUsername).trim();
	const hasOwnSmtpLogin =
		smtpUsername !== "" && smtpUsername !== account.username;
	const smtpPassword =
		input.smtpPassword || (hasOwnSmtpLogin ? undefined : input.password);
	if (changed.smtp && !smtpPassword) {
		const isFilledIn =
			account.smtpHost === "" &&
			input.smtpEnabled !== true &&
			isSameHost(next.smtpHost, filledInSmtpHost(next.imapHost));
		if (isFilledIn) return { settings: imap, dropsSmtpPassword: false };
		throw new AccountPasswordRequiredError(
			hasOwnSmtpLogin ? smtpUsername : account.email,
			next.smtpHost,
		);
	}
	return {
		settings: {
			...imap,
			// RFC 032 Tier 2: keep the explicit send-capability marker in sync. When a
			// caller changes the SMTP host without passing smtpEnabled, derive it from
			// host presence so the marker can't drift from the config.
			smtpEnabled:
				input.smtpEnabled ??
				(input.smtpHost === undefined ? undefined : Boolean(input.smtpHost)),
			smtpHost: input.smtpHost,
			smtpPort: input.smtpPort,
			smtpTls: input.smtpTls,
			smtpStartTls: input.smtpStartTls,
		},
		dropsSmtpPassword: changed.smtp && !input.smtpPassword,
	};
};

export const resolveSyncedServices = (
	account: Pick<AccountItem, "authType" | "grantedScopes">,
	requested: readonly AccountServiceName[],
): AccountServiceName[] => {
	const services = orderServices(requested);
	if (services.length === 0) {
		throw new BadRequestError(
			"syncedServices must name at least one service. To stop syncing an account entirely, delete it with DELETE /accounts/{accountId}.",
		);
	}
	if (account.authType !== AccountAuthType.OauthMicrosoft) {
		if (services.some((service) => service !== AccountService.Mail)) {
			throw new BadRequestError(
				`A password account syncs mail only, so syncedServices must be ["${AccountService.Mail}"].`,
			);
		}
		return services;
	}
	const granted = microsoftServicesGranted(account.grantedScopes);
	const uncovered = services.filter((service) => !granted.includes(service));
	if (uncovered.length > 0) {
		throw new BadRequestError(
			`This account's granted scopes lack ${uncovered.join(", ")}. Consent to them through POST /accounts/oauth/microsoft/start with services ${JSON.stringify(services)}, then sign in to Microsoft again.`,
		);
	}
	return services;
};

// SECURITY: passwordHash, oauthRefreshTokenHash, and smtpPasswordHash are
// intentionally omitted — never expose token material in API responses.
// Display name, mute flag, and signatures live in per-account AccountSetting
// rows (RFC 032); the caller resolves them and passes them in. Absent means the
// override is unset. `folderAppointments` (RFC 032 exclusive-folder-appointment,
// #976) is resolved the same way — persisted rows merged with server-proposed
// defaults for any unfilled role — via `resolveFolderAppointments`.
export const toAccountResponse = (
	account: AccountItem,
	signature: AccountSignature = {},
	overrides: AccountOverrides = {},
	folderAppointments: FolderAppointment[] = [],
): AccountResponse => ({
	accountId: account.accountId,
	accountConfigId: account.accountConfigId,
	displayName: overrides.displayName,
	username: account.username,
	email: account.email,
	authType: account.authType ?? AccountAuthType.Password,
	syncedServices: account.syncedServices,
	grantedScopes: account.grantedScopes,
	imapHost: account.imapHost,
	imapPort: account.imapPort,
	imapTls: account.imapTls,
	imapStartTls: account.imapStartTls,
	// RFC 032 Tier 2: SMTP config is total. ElectroDB `default` applies on write
	// only, so rows written before this change still lack these attributes —
	// coalesce to the schema defaults on read so the response is always complete.
	smtpEnabled: account.smtpEnabled ?? false,
	smtpHost: account.smtpHost ?? "",
	smtpPort: account.smtpPort ?? 587,
	smtpTls: account.smtpTls ?? false,
	smtpStartTls: account.smtpStartTls ?? true,
	smtpUsername: account.smtpUsername ?? "",
	signaturePlainText: signature.plainText,
	signatureHtml: signature.html,
	composeLanguages: overrides.composeLanguages,
	isActive: account.isActive,
	...shownConnection(account),
	lastConnectedAt: account.lastConnectedAt,
	lastSyncAt: account.lastSyncAt,
	syncPhase: account.syncPhase,
	mailboxCountTotal: account.mailboxCountTotal,
	mailboxCountSynced: account.mailboxCountSynced,
	muted: overrides.muted,
	createdAt: account.createdAt,
	updatedAt: account.updatedAt,
	folderAppointments,
});
