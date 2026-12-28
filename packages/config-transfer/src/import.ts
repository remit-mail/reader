import { isDeepStrictEqual } from "node:util";
import type {
	ConfigAccount,
	ConfigAddressFlagsEntry,
	ConfigFilter,
	ReaderConfigDocument,
} from "@remit/config-format/document";
import { ConfigReadError } from "@remit/config-format/errors";
import { readConfigDocument } from "@remit/config-format/read";
import {
	type AccountAsRead,
	type AccountItem,
	type AccountSettingValue,
	type ConfigImportUnresolvedRefItem,
	changedServers,
	deriveFilterTtl,
	type FilterItem,
	filterRuleLimitRefusal,
	isFolderOnServer,
	type LabelItem,
	narrowFromDomainRule,
	type RemovableAccountField,
	smtpLoginOf,
	type UpdateAccountInput,
} from "@remit/data-ports";
import {
	ensureAccountConfig,
	findKeptAccountConfig,
} from "@remit/data-ports/account-config";
import {
	type AccountSettingNameValue,
	composeSettingName,
} from "@remit/data-ports/account-settings";
import {
	linkedProviderOf,
	signInProviderOf,
} from "@remit/data-ports/account-sign-in";
import { AccountRemovedError } from "@remit/data-ports/errors";
import type { CanonicalMailboxRoleValue } from "@remit/data-ports/folder-role";
import { deriveAddressId, deriveNextAccountId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	AccountSettingName,
	ConfigImportRefKind,
	ConfigImportState,
	ConnectionState,
	FilterDisabledReason,
	FilterState,
} from "@remit/domain-enums";
import {
	bringsNoMail,
	hasService,
	type ListedProvider,
	offeredServices,
	orderServices,
} from "@remit/mail-oauth-service";
import { shownConnection } from "@remit/mailbox-service/account-credentials";
import { saveSyncMonths } from "@remit/mailbox-service/sync-limit";
import { carriesUserFlag } from "./export.js";
import type { ConfigImportDeps } from "./import-repositories.js";
import {
	type ConfigImportItemReport,
	type ConfigImportOutcome,
	type ConfigImportProblem,
	ConfigImportSection,
	ConfigImportVerdict,
} from "./report.js";

/** The named sentinel a Filter carries for "no action of this kind". */
const NO_ACTION = "None";

export interface ImportConfigInput {
	accountConfigId: string;
	document: unknown;
	mode: "validate" | "apply";
	onExisting: "abort" | "merge";
}

const normalize = (value: string): string => value.trim().toLowerCase();

const filterFolderPendingMessage = (name: string, folderPath: string): string =>
	`Filter "${name}" files mail into "${folderPath}", which is not ready on the mail server yet. If it is missing, it is created when the account next syncs, and the filter stays off until the server confirms it.`;

const folderPendingMessage = (folderPath: string): string =>
	`"${folderPath}" is not ready on the mail server yet. If it is missing, it is created when the account next syncs, and it is bound once the server confirms it.`;

const awaitingFolderReason = (folderPath: string): string =>
	`Off until "${folderPath}" exists on the mail server.`;

/**
 * The version a document claims, read straight off the raw input. The parse
 * failed, so this is the only honest answer the report can give — and a report
 * that omitted it would leave "written by a newer reader" unexplained.
 */
const claimedVersion = (input: unknown): number => {
	if (typeof input !== "object" || input === null) return 0;
	const version = (input as { schemaVersion?: unknown }).schemaVersion;
	return typeof version === "number" ? version : 0;
};

const problem = (
	code: string,
	message: string,
	details?: Record<string, string>,
): ConfigImportProblem =>
	details ? { code, message, details } : { code, message };

const rejected = (
	schemaVersion: number,
	errors: ConfigImportProblem[],
): ConfigImportOutcome => ({
	outcome: "report",
	report: {
		valid: false,
		schemaVersion,
		applied: false,
		items: [],
		errors,
		warnings: [],
		accountsNeedingCredentials: [],
	},
});

interface ExistingConfig {
	accounts: AccountItem[];
	/** Accounts a person removed that the server has yet to clear. */
	removedIds: Set<string>;
	labels: LabelItem[];
	filters: FilterItem[];
	flaggedAddresses: number;
	addressEmails: Set<string>;
	/** accountId → its settled folders by IMAP path. Empty for an account that has never synced. */
	mailboxPaths: Map<string, Map<string, string>>;
}

const readExisting = async (
	deps: ConfigImportDeps,
	accountConfigId: string,
): Promise<ExistingConfig> => {
	const { repositories } = deps;
	const [accounts, labels, filters] = await Promise.all([
		repositories.account.listAllByAccountConfig(accountConfigId),
		repositories.label.listByAccountConfig(accountConfigId),
		repositories.filter.listByAccountConfig(accountConfigId),
	]);
	const live = accounts.filter((account) => account.deletedAt === undefined);

	// Not the suggest listing: it hides an address the machine marked `junkOnly`,
	// so a decision the user made about a junk-only sender would read as absent
	// and be re-created or left out of the conflict count (#1029).
	let flaggedAddresses = 0;
	const addressEmails = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await repositories.address.listAllByAccountConfigPage({
			accountConfigId,
			cursor,
		});
		for (const address of page.items) {
			addressEmails.add(normalize(address.normalizedEmail));
			if (carriesUserFlag(address.flags)) flaggedAddresses++;
		}
		cursor = page.continuationToken;
	} while (cursor);

	const mailboxPaths = new Map(
		await Promise.all(
			live.map(
				async (account): Promise<[string, Map<string, string>]> => [
					account.accountId,
					new Map(
						(await repositories.mailbox.listAllByAccount(account.accountId))
							.filter(isFolderOnServer)
							.map((mailbox) => [mailbox.fullPath, mailbox.mailboxId] as const),
					),
				],
			),
		),
	);

	return {
		accounts: live,
		removedIds: new Set(
			accounts
				.filter((account) => account.deletedAt !== undefined)
				.map((account) => account.accountId),
		),
		labels,
		filters,
		flaggedAddresses,
		addressEmails,
		mailboxPaths,
	};
};

/** The file with other ids for its accounts, in the folders of its filters too. */
const rebindAccountIds = (
	document: ReaderConfigDocument,
	idOf: (accountId: string) => string,
): ReaderConfigDocument => {
	const rebind = <T extends { accountId: string }>(entry: T): T => ({
		...entry,
		accountId: idOf(entry.accountId),
	});
	return {
		...document,
		accounts: document.accounts.map(rebind),
		filters: document.filters.map((filter) => ({
			...filter,
			actionFolder: filter.actionFolder && rebind(filter.actionFolder),
		})),
	};
};

/**
 * The file with a new id for each account whose id a removed one still holds.
 * The clearing goes by that id, so it never reaches what this import writes.
 */
const withFreeAccountIds = (
	document: ReaderConfigDocument,
	{ removedIds }: ExistingConfig,
): ReaderConfigDocument => {
	const freeId = (accountId: string): string =>
		removedIds.has(accountId)
			? freeId(deriveNextAccountId(accountId))
			: accountId;
	return rebindAccountIds(document, freeId);
};

/**
 * The file without the calendar of an account whose provider has none for
 * remit. An older file can have it next to the mail, and nobody can sign in for
 * a service that isn't there.
 */
const withoutMissingCalendars = (
	document: ReaderConfigDocument,
	listed: readonly ListedProvider[],
): ReaderConfigDocument => ({
	...document,
	accounts: document.accounts.map((account) => {
		const entry = listed.find(
			({ provider }) => provider.key === account.credentials.provider,
		);
		return entry &&
			!hasService(entry.provider, AccountService.Calendar) &&
			account.syncedServices.includes(AccountService.Mail)
			? { ...account, syncedServices: [AccountService.Mail] }
			: account;
	}),
});

const firstDuplicate = (keys: readonly string[]): string | undefined => {
	const seen = new Set<string>();
	for (const key of keys) {
		if (seen.has(key)) return key;
		seen.add(key);
	}
	return undefined;
};

/** One person at one provider. Empty when the provider's id isn't known. */
const personKey = (
	provider: string | undefined,
	providerAccountId: string,
): string => (providerAccountId ? `${provider}:${providerAccountId}` : "");

const personOf = ({ credentials }: ConfigAccount): string =>
	personKey(credentials.provider, credentials.providerAccountId);

/** Its services say so. An account with only a calendar can have a mail server too. */
const hasMail = ({ imap, syncedServices }: ConfigAccount): boolean =>
	imap.host !== "" && syncedServices.includes(AccountService.Mail);

/** The provider that the mail in the file signs in with, if any. */
const mailProviderOf = ({ credentials }: ConfigAccount): string | undefined =>
	credentials.required === "oauth" ? credentials.provider : undefined;

const sameAddress = (account: ConfigAccount, held: AccountItem): boolean =>
	normalize(held.email) === normalize(account.email);

const sameMailSignIn = (account: ConfigAccount, held: AccountItem): boolean =>
	signInProviderOf(held) === mailProviderOf(account);

/** Whether both have a sign-in, at two providers or of two people at one. */
const hasAnotherSignIn = (
	account: ConfigAccount,
	held: AccountItem,
): boolean => {
	const { provider, providerAccountId } = account.credentials;
	const linked = linkedProviderOf(held);
	if (provider === "" || linked === undefined) return false;
	if (provider !== linked) return true;
	return (
		providerAccountId !== "" &&
		held.providerAccountId !== "" &&
		providerAccountId !== held.providerAccountId
	);
};

/**
 * One address can have an account at two providers, and it can go to somebody
 * else. With an app password on both sides it is one mailbox, so one account.
 */
const isAnotherAccount = (account: ConfigAccount, held: AccountItem): boolean =>
	hasAnotherSignIn(account, held) &&
	(signInProviderOf(held) !== undefined ||
		mailProviderOf(account) !== undefined);

const isSameMailbox = (account: ConfigAccount, held: AccountItem): boolean =>
	sameAddress(account, held) &&
	sameMailSignIn(account, held) &&
	!isAnotherAccount(account, held);

/**
 * What makes an account here the one in the file, strongest first. The
 * provider's own id of the person decides before anything else, as it does when
 * they sign in: their address can change there, and one person has one account.
 */
const MATCHES: ((account: ConfigAccount, held: AccountItem) => boolean)[] = [
	(account, held) =>
		personOf(account) !== "" &&
		personOf(account) ===
			personKey(linkedProviderOf(held), held.providerAccountId),
	(account, held) => held.accountId === account.accountId,
	isSameMailbox,
	(account, held) =>
		sameAddress(account, held) && !isAnotherAccount(account, held),
];

/**
 * The account this instance already has for each one in the file. One address can
 * have two accounts, so each account here is taken once. A second entry for the
 * mailbox of a taken account gets that same account, which `validateDocument`
 * refuses, unless the first one gives the address another way to sign in.
 */
const heldAccounts = (
	document: ReaderConfigDocument,
	existing: ExistingConfig,
	listed: readonly ListedProvider[],
): ((account: ConfigAccount) => AccountItem | undefined) => {
	const free = new Set(existing.accounts);
	const taken = new Map<ConfigAccount, AccountItem>();
	const takenMailbox = (account: ConfigAccount): AccountItem | undefined =>
		[...taken].find(
			([other, held]) =>
				isSameMailbox(account, held) &&
				!(
					sameAddress(other, held) &&
					mailChangeOf(held, other, listed) === "AnotherSignIn"
				),
		)?.[1];
	for (const matches of MATCHES) {
		for (const account of document.accounts) {
			if (taken.has(account)) continue;
			const held =
				[...free].find((candidate) => matches(account, candidate)) ??
				(matches === isSameMailbox ? takenMailbox(account) : undefined);
			if (!held) continue;
			free.delete(held);
			taken.set(account, held);
		}
	}
	return (account) => taken.get(account);
};

const endpointsOf = (account: ConfigAccount) => ({
	username: account.username,
	email: account.email,
	imapHost: account.imap.host,
	imapPort: account.imap.port,
	imapTls: account.imap.tls,
	imapStartTls: account.imap.startTls,
	smtpEnabled: account.smtp.enabled,
	smtpHost: account.smtp.host,
	smtpPort: account.smtp.port,
	smtpTls: account.smtp.tls,
	smtpStartTls: account.smtp.startTls,
	smtpUsername: account.smtp.username,
});

const hasOnlyCalendar = (
	held: AccountItem,
	listed: readonly ListedProvider[],
): boolean => {
	const key = signInProviderOf(held);
	if (key === undefined) return false;
	const provider = listed.find((entry) => entry.provider.key === key)?.provider;
	return provider ? bringsNoMail(provider, held) : held.imapHost === "";
};

/** What the file does to how the mail of a held account signs in. */
type MailChange =
	| "Same"
	/** The mail joins an account that had only a calendar. */
	| "Joins"
	| "AnotherSignIn"
	/** The file has a sign-in that nobody can do here, so the app password stays. */
	| "KeepsPassword";

const mailChangeOf = (
	held: AccountItem,
	account: ConfigAccount,
	listed: readonly ListedProvider[],
): MailChange => {
	if (!hasMail(account)) return "Same";
	if (hasOnlyCalendar(held, listed)) return "Joins";
	const from = signInProviderOf(held);
	const to = mailProviderOf(account);
	if (from === to) return "Same";
	const entry = listed.find(({ provider }) => provider.key === to);
	const canSignIn =
		entry && offeredServices(entry).includes(AccountService.Mail);
	return from === undefined && held.passwordHash && !canSignIn
		? "KeepsPassword"
		: "AnotherSignIn";
};

/** The sign-in as the file has it, which waits for the person to do it here. */
const signInFieldsOf = (account: ConfigAccount) => {
	const { provider, providerAccountId } = account.credentials;
	return {
		authType:
			mailProviderOf(account) === undefined
				? AccountAuthType.Password
				: AccountAuthType.Oauth,
		provider,
		providerAccountId,
		syncedServices: account.syncedServices,
		grantedScopes: [],
	};
};

/**
 * What the file changes about the sign-in of a held account. One that is here
 * stays, unless the mail signs in another way. Only an account without one
 * takes it from the file. Mail that the file has is on afterwards.
 */
const signInAfter = (
	held: AccountItem,
	account: ConfigAccount,
	change: MailChange,
): UpdateAccountInput => {
	if (change === "AnotherSignIn") return signInFieldsOf(account);
	if (change === "KeepsPassword") return {};
	const linked = linkedProviderOf(held);
	if (linked === undefined) {
		const { provider, providerAccountId } = account.credentials;
		return {
			provider,
			providerAccountId,
			syncedServices: orderServices([
				...held.syncedServices,
				...account.syncedServices,
			]),
		};
	}
	if (!hasMail(account)) return {};
	return {
		...(change === "Joins" && {
			authType: AccountAuthType.Password,
			provider: linked,
		}),
		syncedServices: orderServices([
			...held.syncedServices,
			AccountService.Mail,
		]),
	};
};

/**
 * What the file changes about a held account. Only that is written, so a change
 * that somebody saves while the import runs stays.
 */
const changedFields = (
	held: AccountItem,
	next: UpdateAccountInput,
): UpdateAccountInput => {
	const changed = { ...next };
	for (const field of Object.keys(next) as (keyof UpdateAccountInput)[]) {
		const isSame =
			field === "imapHost" || field === "smtpHost"
				? normalize(held[field]) === normalize(next[field] ?? "")
				: isDeepStrictEqual(held[field], next[field]);
		if (isSame) delete changed[field];
	}
	return changed;
};

/**
 * Which passwords or sign-ins an account loses to the file. Another server or
 * another way to sign in needs a new one. Another login for sending, or none
 * any more, waits for the password of the account too, because only that makes
 * an account wait. Without an SMTP server the SMTP password stays unused, and a
 * server that comes back needs a new one. A sign-in for the calendar never goes
 * to a mail server, so another server leaves it alone.
 */
const outdatedCredentials = (
	held: AccountItem,
	account: ConfigAccount,
	change: MailChange,
): { account: boolean; smtp: boolean; signIn: boolean } => {
	if (!hasMail(account) || change === "KeepsPassword")
		return { account: false, smtp: false, signIn: false };
	const next = endpointsOf(account);
	const changed = changedServers(held, next);
	const signIn = change === "AnotherSignIn";
	const isNew = signIn || change === "Joins";
	const smtp =
		isNew ||
		changed.smtp ||
		(next.smtpHost.trim() !== "" && smtpLoginOf(held) !== smtpLoginOf(next));
	return {
		account:
			isNew ||
			changed.imap ||
			changed.smtp ||
			(smtp && !mailProviderOf(account)),
		smtp,
		signIn,
	};
};

/**
 * The mail settings a held account takes from the file. An account with only a
 * calendar has none, so the mail that is here stays. The address of an account
 * that signs in with a provider comes from there, and can be newer than the file.
 */
const endpointsAfter = (
	account: ConfigAccount,
	change: MailChange,
): UpdateAccountInput => {
	if (!hasMail(account) || change === "KeepsPassword") return {};
	const { username, email, ...servers } = endpointsOf(account);
	return mailProviderOf(account) && change === "Same"
		? servers
		: { username, email, ...servers };
};

/** Whether an account can't sync until somebody enters its password or signs in. */
const waitsForCredential = (account: AccountItem): boolean => {
	const { connectionState } = shownConnection(account);
	return (
		connectionState === ConnectionState.CredentialsMissing ||
		connectionState === ConnectionState.ReauthRequired
	);
};

interface AccountLanding {
	input: UpdateAccountInput;
	remove: RemovableAccountField[];
	needsCredential: boolean;
}

/** What an import does to an account that is here, for the dry run and the apply alike. */
const landAccount = (
	held: AccountItem,
	account: ConfigAccount,
	listed: readonly ListedProvider[],
): AccountLanding => {
	const change = mailChangeOf(held, account, listed);
	const outdated = outdatedCredentials(held, account, change);
	const input = {
		...changedFields(held, {
			...endpointsAfter(account, change),
			...signInAfter(held, account, change),
		}),
		...(outdated.account && { connectionState: landingState(account) }),
	};
	return {
		input,
		remove: [
			...(outdated.account ? (["passwordHash", "lastError"] as const) : []),
			...(outdated.smtp ? (["smtpPasswordHash"] as const) : []),
			...(outdated.signIn
				? (["oauthRefreshTokenHash", "oauthTokenUpdatedAt"] as const)
				: []),
		],
		needsCredential:
			outdated.account || waitsForCredential({ ...held, ...input }),
	};
};

/**
 * Says of an account that nobody can sign in to it here, because this instance
 * has no client for its provider or doesn't offer a service that it needs.
 */
const notOfferedWarnings = (
	account: ConfigAccount,
	held: AccountItem | undefined,
	listed: readonly ListedProvider[],
): ConfigImportProblem[] => {
	const change = held && mailChangeOf(held, account, listed);
	if (held?.oauthRefreshTokenHash && change !== "AnotherSignIn") return [];
	const lands = change
		? { ...held, ...signInAfter(held, account, change) }
		: signInFieldsOf(account);
	const key = linkedProviderOf(lands);
	if (key === undefined) return [];
	const entry = listed.find(({ provider }) => provider.key === key);
	const missing = lands.syncedServices.filter(
		(service) =>
			!entry?.client?.services.includes(service) &&
			(service !== AccountService.Mail || signInProviderOf(lands)),
	);
	if (missing.length === 0) return [];
	const name = entry?.provider.name ?? key;
	const services = missing.join(" and ").toLowerCase();
	return [
		problem(
			"sign_in_not_offered",
			`${account.email} signs in with ${name} for its ${services}, and nobody can do that on this Remit yet. Its operator has to set up the sign-in with ${name} first.`,
			{ accountId: held?.accountId ?? account.accountId, provider: key },
		),
	];
};

/** Says that the sign-in in the file is left out, because another one is here. */
const keptWarnings = (
	account: ConfigAccount,
	held: AccountItem | undefined,
	listed: readonly ListedProvider[],
): ConfigImportProblem[] => {
	if (!held || !hasAnotherSignIn(account, held)) return [];
	if (mailChangeOf(held, account, listed) === "AnotherSignIn") return [];
	const key = account.credentials.provider;
	const name =
		listed.find(({ provider }) => provider.key === key)?.provider.name ?? key;
	return [
		problem(
			"sign_in_kept",
			`${held.email} already has another sign-in here, which stays. The one with ${name} in this file is left out.`,
			{ accountId: held.accountId, provider: key },
		),
	];
};

const signInWarnings = (
	account: ConfigAccount,
	held: AccountItem | undefined,
	listed: readonly ListedProvider[],
): ConfigImportProblem[] => {
	if (held && mailChangeOf(held, account, listed) === "KeepsPassword") {
		const key = account.credentials.provider;
		const name =
			listed.find(({ provider }) => provider.key === key)?.provider.name ?? key;
		return [
			problem(
				"sign_in_not_offered",
				`${held.email} signs in with ${name} in this file, and nobody can do that on this Remit yet. The app password that is here stays. Its operator has to set up the sign-in with ${name} first.`,
				{ accountId: held.accountId, provider: key },
			),
		];
	}
	return [
		...keptWarnings(account, held, listed),
		...notOfferedWarnings(account, held, listed),
	];
};

/**
 * Everything that makes a document unimportable, gathered before the first
 * write. One rejected item stops the whole import: half a configuration is
 * worse than none, because nothing says which half.
 */
const validateDocument = (
	document: ReaderConfigDocument,
	existing: ExistingConfig,
	listed: readonly ListedProvider[],
): ConfigImportProblem[] => {
	const errors: ConfigImportProblem[] = [];

	const held = heldAccounts(document, existing, listed);
	for (const account of document.accounts) {
		const current = held(account);
		if (!current || !signInProviderOf(current) || !hasMail(account)) continue;
		if (hasOnlyCalendar(current, listed)) {
			if (!mailProviderOf(account)) continue;
			errors.push(
				problem(
					"mail_sign_in_missing",
					`${current.email} has only a calendar here, and this file has its mail too. Sign in for its mail here first, then import the file again.`,
					{ accountId: current.accountId },
				),
			);
			continue;
		}
		const { imap, smtp } = changedServers(current, endpointsOf(account));
		if (!imap && !smtp) continue;
		errors.push(
			problem(
				"account_servers_fixed",
				`${current.email} signs in with its provider, so its mail servers can't be changed. This file gives it other ones.`,
				{ accountId: current.accountId },
			),
		);
	}

	const duplicate = (
		section: string,
		keys: readonly string[],
		messageOf?: (key: string) => string | undefined,
	): void => {
		const key = firstDuplicate(keys);
		if (key === undefined) return;
		const message =
			messageOf?.(key) ??
			`Two entries in ${section} share the key "${key}". A configuration names each of these once.`;
		errors.push(problem("duplicate_key", message, { section, key }));
	};

	duplicate(
		"accounts",
		document.accounts.map((account) =>
			mailProviderOf(account) === undefined
				? normalize(account.email)
				: `${normalize(account.email)} ${personOf(account) || account.credentials.provider}`,
		),
	);
	duplicate(
		"accounts",
		// Its id in the file, and the id of the account here that it belongs to.
		document.accounts.flatMap((account) => [
			...new Set([
				account.accountId,
				held(account)?.accountId ?? account.accountId,
			]),
		]),
		(key) => {
			const here = existing.accounts.find(({ accountId }) => accountId === key);
			return (
				here &&
				`Two accounts in this file belong to ${here.email}, which is one account here. Take one of them out of the file, then import it again.`
			);
		},
	);
	duplicate("accounts", document.accounts.map(personOf).filter(Boolean));
	duplicate(
		"labels",
		document.labels.map((label) => label.name),
	);
	duplicate(
		"filters",
		document.filters.map((filter) => filter.name),
	);
	duplicate(
		"addressFlags",
		document.addressFlags.map((entry) => normalize(entry.normalizedEmail)),
	);

	const labelNames = new Set([
		...document.labels.map((label) => label.name),
		...existing.labels.map((label) => label.name),
	]);
	const accountIds = new Set([
		...document.accounts.map((account) => account.accountId),
		...existing.accounts.map((account) => account.accountId),
	]);

	for (const filter of document.filters) {
		const ruleRefusal = filterRuleLimitRefusal(filter.rule);
		if (ruleRefusal !== null) {
			errors.push(
				problem("invalid_rule", `Filter "${filter.name}": ${ruleRefusal}`, {
					filter: filter.name,
				}),
			);
		}
		if (
			filter.actionLabelName !== null &&
			!labelNames.has(filter.actionLabelName)
		) {
			errors.push(
				problem(
					"unknown_label",
					`Filter "${filter.name}" applies the label "${filter.actionLabelName}", which this file does not carry and this configuration does not hold.`,
					{ filter: filter.name, label: filter.actionLabelName },
				),
			);
		}
		if (
			filter.actionFolder !== null &&
			!accountIds.has(filter.actionFolder.accountId)
		) {
			errors.push(
				problem(
					"unknown_account",
					`Filter "${filter.name}" files mail into a folder on an account this file does not carry.`,
					{ filter: filter.name, accountId: filter.actionFolder.accountId },
				),
			);
		}
	}

	return errors;
};

/** Which credential an imported account needs before it can sync again. */
const landingState = (
	account: ConfigAccount,
): AccountItem["connectionState"] =>
	account.credentials.required === "oauth"
		? ConnectionState.ReauthRequired
		: ConnectionState.CredentialsMissing;

/**
 * What the apply has decided so far. Owned by `importConfig` rather than by
 * `applyDocument` so a write that fails part-way still has it: those items are
 * what actually landed, and a report that threw them away would name a stopping
 * point without naming the state.
 */
interface ApplyProgress {
	items: ConfigImportItemReport[];
	warnings: ConfigImportProblem[];
	accountsNeedingCredentials: string[];
}

const emptyProgress = (): ApplyProgress => ({
	items: [],
	warnings: [],
	accountsNeedingCredentials: [],
});

/**
 * The id this instance will hold each account in the file under: the one of the
 * account it already has, or the file's own, which `create` preserves verbatim.
 * Derived before any write so the dry run resolves folders against exactly the
 * accounts an apply would.
 */
const resolveLiveAccountIds = (
	document: ReaderConfigDocument,
	existing: ExistingConfig,
	listed: readonly ListedProvider[],
): Map<string, string> => {
	const held = heldAccounts(document, existing, listed);
	return new Map(
		document.accounts.map(
			(account) =>
				[
					account.accountId,
					held(account)?.accountId ?? account.accountId,
				] as const,
		),
	);
};

/** The folders this instance holds for an account the file names, by IMAP path. */
const foldersFor = (
	existing: ExistingConfig,
	liveAccountId: ReadonlyMap<string, string>,
	fileAccountId: string,
): Map<string, string> =>
	existing.mailboxPaths.get(
		liveAccountId.get(fileAccountId) ?? fileAccountId,
	) ?? new Map();

/** The reasons a named folder answers: the filter was off only for want of one. */
const FOLDER_REASONS: ReadonlySet<FilterItem["disabledReason"]> = new Set([
	FilterDisabledReason.AwaitingFolder,
	FilterDisabledReason.FolderCreateFailed,
	FilterDisabledReason.FolderMissing,
]);

type FilterStatus = Pick<FilterItem, "state" | "disabledReason">;

const RUNNING: FilterStatus = {
	state: FilterState.Active,
	disabledReason: FilterDisabledReason.None,
};

interface FilterLanding
	extends FilterStatus,
		Pick<FilterItem, "actionMailboxId"> {
	/** The folder the file names that is not ready to bind to yet. */
	pendingFolder: ConfigFilter["actionFolder"];
}

/**
 * Where a filter's folder and its state end up, for the dry run and the apply
 * alike. A file from before v4 does not know the state, so a filter already
 * here keeps its own: merging an old file never turns on what the user turned
 * off.
 */
const landFilter = (
	filter: ConfigFilter,
	held: FilterItem | undefined,
	foldersOf: (fileAccountId: string) => ReadonlyMap<string, string>,
): FilterLanding => {
	const { actionFolder } = filter;
	const mailboxId =
		actionFolder === null
			? undefined
			: foldersOf(actionFolder.accountId).get(actionFolder.folderPath);
	const folder = {
		actionMailboxId: mailboxId ?? NO_ACTION,
		pendingFolder: mailboxId === undefined ? actionFolder : null,
	};
	const { state, disabledReason }: FilterStatus =
		filter.status === null
			? (held ?? RUNNING)
			: { disabledReason: FilterDisabledReason.None, ...filter.status };

	const runs =
		state === FilterState.Active ||
		(actionFolder !== null && FOLDER_REASONS.has(disabledReason));
	if (runs)
		return folder.pendingFolder === null
			? { ...folder, ...RUNNING }
			: {
					...folder,
					state: FilterState.Disabled,
					disabledReason: FilterDisabledReason.AwaitingFolder,
				};
	// Nothing names the folder it waited for, so nothing would ever turn it on.
	if (disabledReason === FilterDisabledReason.AwaitingFolder)
		return {
			...folder,
			state,
			disabledReason: FilterDisabledReason.UserDisabled,
		};
	return { ...folder, state, disabledReason };
};

const filterReport = (
	name: string,
	{ pendingFolder, disabledReason }: FilterLanding,
): { reason?: string; warnings: ConfigImportProblem[] } => {
	if (pendingFolder === null) return { warnings: [] };
	const { folderPath } = pendingFolder;
	const awaiting = disabledReason === FilterDisabledReason.AwaitingFolder;
	return {
		...(awaiting ? { reason: awaitingFolderReason(folderPath) } : {}),
		warnings: [
			problem(
				"folder_not_found_yet",
				awaiting
					? filterFolderPendingMessage(name, folderPath)
					: folderPendingMessage(folderPath),
				{ filter: name, folderPath },
			),
		],
	};
};

/**
 * A write that failed after validation. It carries the item it stopped on so
 * the report can name it beside what landed before it.
 */
class ImportWriteError extends Error {
	constructor(
		readonly section: ConfigImportItemReport["section"],
		readonly key: string,
		readonly cause: unknown,
	) {
		super(
			`${section} "${key}" could not be written: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
		this.name = "ImportWriteError";
	}
}

const applyDocument = async (
	deps: ConfigImportDeps,
	input: ImportConfigInput,
	document: ReaderConfigDocument,
	existing: ExistingConfig,
	listed: readonly ListedProvider[],
	progress: ApplyProgress,
): Promise<string> => {
	const { repositories } = deps;
	const now = deps.now ?? Date.now;
	const { accountConfigId } = input;

	const { items, warnings, accountsNeedingCredentials } = progress;

	const record = (
		section: ConfigImportItemReport["section"],
		key: string,
		verdict: ConfigImportItemReport["verdict"],
	): void => {
		items.push({ section, key, verdict });
	};

	const write = async <T>(
		section: ConfigImportItemReport["section"],
		key: string,
		run: () => Promise<T>,
	): Promise<T> =>
		run().catch((error: unknown) => {
			throw new ImportWriteError(section, key, error);
		});

	// ---- the configuration row ------------------------------------------
	const { name } = document.accountConfig;
	if (name !== "")
		await write(ConfigImportSection.Settings, "accountConfig", () =>
			repositories.accountConfig.update(accountConfigId, { name }),
		);

	const heldFor = heldAccounts(document, existing, listed);
	/** The id in the file → the id this instance actually holds it under. */
	const liveAccountId = resolveLiveAccountIds(document, existing, listed);

	// The record comes before the filters, so each filter lands together with the
	// folder it waits for. An import that stops part-way keeps both or neither.
	// It has the ids that the accounts have here: a removal goes by them.
	const recorded = rebindAccountIds(
		document,
		(accountId) => liveAccountId.get(accountId) ?? accountId,
	);
	const recordedIds = new Set([
		...recorded.accounts.map(({ accountId }) => accountId),
		...recorded.filters.flatMap(({ actionFolder }) =>
			actionFolder ? [actionFolder.accountId] : [],
		),
	]);
	const { importId } = await write(
		ConfigImportSection.Settings,
		"import record",
		() =>
			repositories.configImport.create(
				{
					accountConfigId,
					schemaVersion: document.schemaVersion,
					state: ConfigImportState.Complete,
					document: recorded as unknown as Record<string, unknown>,
					unresolvedRefs: [],
					completedAt: now(),
				},
				existing.accounts
					.map(({ accountId }) => accountId)
					.filter((accountId) => recordedIds.has(accountId)),
			),
	);

	// ---- accounts -------------------------------------------------------
	const landed: [ConfigAccount, AccountItem][] = [];
	for (const account of document.accounts) {
		const held = heldFor(account);

		if (held) {
			// `isActive` is left alone: once it has its password, the account goes on
			// as before.
			const { input, remove, needsCredential } = landAccount(
				held,
				account,
				listed,
			);
			await write(ConfigImportSection.Accounts, account.email, async () => {
				const updated = await repositories.account.updateUnchanged(
					held,
					input,
					remove,
				);
				if (updated === null)
					throw new Error(
						"its mail servers, login or password changed during the import.",
					);
			});
			warnings.push(...signInWarnings(account, held, listed));
			if (needsCredential) accountsNeedingCredentials.push(held.accountId);
			liveAccountId.set(account.accountId, held.accountId);
			landed.push([account, held]);
			record(
				ConfigImportSection.Accounts,
				account.email,
				ConfigImportVerdict.Updated,
			);
			continue;
		}

		const created = await write(
			ConfigImportSection.Accounts,
			account.email,
			() =>
				repositories.account.create({
					// The file's own where it is free: a resynced message id hashes from it.
					accountId: account.accountId,
					accountConfigId,
					...endpointsOf(account),
					...signInFieldsOf(account),
					isActive: false,
					connectionState: landingState(account),
				}),
		);
		liveAccountId.set(account.accountId, created.accountId);
		landed.push([account, created]);
		warnings.push(...signInWarnings(account, undefined, listed));
		accountsNeedingCredentials.push(created.accountId);
		record(
			ConfigImportSection.Accounts,
			account.email,
			ConfigImportVerdict.Created,
		);
	}

	const foldersOf = (fileAccountId: string): Map<string, string> =>
		foldersFor(existing, liveAccountId, fileAccountId);

	// ---- labels ---------------------------------------------------------
	const labelIdByName = new Map(
		existing.labels.map((label) => [label.name, label.labelId] as const),
	);

	for (const label of document.labels) {
		const { labelId } = await write(
			ConfigImportSection.Labels,
			label.name,
			() =>
				repositories.label.upsertByName({
					accountConfigId,
					name: label.name,
					color: label.color,
				}),
		);
		record(
			ConfigImportSection.Labels,
			label.name,
			labelIdByName.has(label.name)
				? ConfigImportVerdict.Updated
				: ConfigImportVerdict.Created,
		);
		labelIdByName.set(label.name, labelId);
	}

	// ---- filters --------------------------------------------------------
	const existingFilterByName = new Map(
		existing.filters.map((filter) => [filter.name, filter] as const),
	);

	for (const filter of document.filters) {
		const held = existingFilterByName.get(filter.name);
		const fields = {
			name: filter.name,
			scope: filter.scope,
			expiresAt: filter.expiresAt ?? undefined,
			ttl: deriveFilterTtl(filter.scope, filter.expiresAt ?? undefined),
			rule: narrowFromDomainRule(filter.rule),
			priority: filter.priority,
			stop: filter.stop,
			actionLabelId:
				filter.actionLabelName === null
					? NO_ACTION
					: (labelIdByName.get(filter.actionLabelName) ?? NO_ACTION),
		};
		const landOn = (current: FilterItem | undefined) => {
			const landing = landFilter(filter, current, foldersOf);
			const { pendingFolder, ...landed } = landing;
			return {
				landing,
				input: { ...fields, ...landed },
				awaitedFolder: pendingFolder && {
					importId,
					accountId:
						liveAccountId.get(pendingFolder.accountId) ??
						pendingFolder.accountId,
					folderPath: pendingFolder.folderPath,
				},
			};
		};
		const writeOver = async (
			current: FilterItem,
		): Promise<FilterLanding | undefined> => {
			const { landing, input, awaitedFolder } = landOn(current);
			const written = await repositories.filter.updateUnchanged(
				current,
				input,
				awaitedFolder,
			);
			return written ? landing : undefined;
		};
		/** Lands on the filter as stored, read once more when it changed in between. */
		const merge = async (read: FilterItem): Promise<FilterLanding> => {
			const landing =
				(await writeOver(read)) ??
				(await writeOver(
					await repositories.filter.get(accountConfigId, read.filterId),
				));
			if (!landing) throw new Error("it kept changing while it was merged");
			return landing;
		};
		const create = async (): Promise<FilterLanding> => {
			const { landing, input, awaitedFolder } = landOn(undefined);
			const created = await repositories.filter.createUnlessNamed(
				{ accountConfigId, ...input },
				awaitedFolder ?? undefined,
			);
			if (created) return landing;
			// Something else created it since this import read what is here.
			const current = (
				await repositories.filter.listByAccountConfig(accountConfigId)
			).find(({ name }) => name === filter.name);
			if (!current) throw new Error("it kept changing while it was merged");
			return merge(current);
		};
		const landing = await write(ConfigImportSection.Filters, filter.name, () =>
			held ? merge(held) : create(),
		);

		const { reason, warnings: folderWarnings } = filterReport(
			filter.name,
			landing,
		);
		items.push({
			section: ConfigImportSection.Filters,
			key: filter.name,
			verdict: held ? ConfigImportVerdict.Updated : ConfigImportVerdict.Created,
			...(reason === undefined ? {} : { reason }),
		});
		warnings.push(...folderWarnings);
	}

	// ---- address flags --------------------------------------------------
	for (const entry of document.addressFlags) {
		await write(ConfigImportSection.AddressFlags, entry.normalizedEmail, () =>
			writeAddressFlags(deps, accountConfigId, entry),
		);
		record(
			ConfigImportSection.AddressFlags,
			entry.normalizedEmail,
			existing.addressEmails.has(normalize(entry.normalizedEmail))
				? ConfigImportVerdict.Updated
				: ConfigImportVerdict.Created,
		);
	}

	// The address book is in another database than the configuration row, so a
	// write to it can't look for that row itself.
	if (
		!(await findKeptAccountConfig(repositories.accountConfig, accountConfigId))
	) {
		await repositories.address.deleteManyAddresses(
			accountConfigId,
			document.addressFlags.map((entry) =>
				deriveAddressId(accountConfigId, normalize(entry.normalizedEmail)),
			),
		);
		throw new AccountRemovedError(accountConfigId);
	}

	// ---- settings -------------------------------------------------------
	const settings = new SettingWriter(deps, accountConfigId);

	const composerFormat = document.accountConfig.defaultComposerFormat;
	if (composerFormat !== undefined) {
		await write(ConfigImportSection.Settings, "composer format", () =>
			settings.put(AccountSettingName.DefaultComposerFormat, {
				kind: "String",
				value: composerFormat,
			}),
		);
	}

	const pinned = [
		...new Set(document.accounts.flatMap((account) => account.pinnedFolders)),
	];
	if (pinned.length > 0) {
		await write(ConfigImportSection.Settings, "pinned folders", () =>
			settings.put(AccountSettingName.PinnedFolders, {
				kind: "StringList",
				value: pinned,
			}),
		);
	}

	const unresolvedRefs: ConfigImportUnresolvedRefItem[] = [];
	for (const [account, here] of landed) {
		await write(ConfigImportSection.Settings, account.email, () =>
			settings.writeAccount(account, here),
		);
		unresolvedRefs.push(
			...(await write(ConfigImportSection.Settings, account.email, () =>
				settings.writeFolders(account, here, foldersOf(account.accountId)),
			)),
		);
		record(
			ConfigImportSection.Settings,
			account.email,
			ConfigImportVerdict.Updated,
		);
	}

	for (const ref of unresolvedRefs) {
		warnings.push(
			problem("folder_not_found_yet", folderPendingMessage(ref.folderPath), {
				folderPath: ref.folderPath,
				accountId: ref.accountId,
			}),
		);
	}

	await write(ConfigImportSection.Settings, "import record", () =>
		repositories.configImport.addRefs(importId, unresolvedRefs),
	);

	return importId;
};

/**
 * An address arrives ahead of any mail, keyed on the email string, so its id
 * re-derives from the importing configuration. The flags then go on through the
 * existing merge fold rather than replacing the stored object: a resync running
 * alongside this keeps the counters and the machine-derived flags it has
 * already worked out.
 */
const writeAddressFlags = async (
	deps: ConfigImportDeps,
	accountConfigId: string,
	entry: ConfigAddressFlagsEntry,
): Promise<void> => {
	const normalizedEmail = normalize(entry.normalizedEmail);
	const at = normalizedEmail.lastIndexOf("@");
	const addressId = deriveAddressId(accountConfigId, normalizedEmail);
	await deps.repositories.address.upsertAddress({
		addressId,
		accountConfigId,
		displayName: entry.displayName,
		localPart: at === -1 ? normalizedEmail : normalizedEmail.slice(0, at),
		domain: at === -1 ? "" : normalizedEmail.slice(at + 1),
		normalizedEmail,
		normalizedCompound:
			`${entry.displayName.toLowerCase()} ${normalizedEmail}`.trim(),
	});
	await deps.repositories.address.mergeFlags(
		accountConfigId,
		addressId,
		entry.flags,
	);
};

/** Every per-account setting an import writes, keyed the way the registry spells it. */
class SettingWriter {
	constructor(
		private readonly deps: ConfigImportDeps,
		private readonly accountConfigId: string,
	) {}

	put(name: string, value: AccountSettingValue): Promise<unknown> {
		return this.deps.repositories.accountSetting.upsert({
			accountConfigId: this.accountConfigId,
			name,
			value,
		});
	}

	private putOf(
		here: AccountAsRead,
		name: string,
		value: AccountSettingValue,
	): Promise<void> {
		return this.deps.repositories.accountSetting.upsertOfAccount(here, {
			accountConfigId: this.accountConfigId,
			name,
			value,
		});
	}

	async writeAccount(
		account: ConfigAccount,
		here: AccountAsRead,
	): Promise<void> {
		const put = (
			base: AccountSettingNameValue,
			value: AccountSettingValue,
		): Promise<void> =>
			this.putOf(here, composeSettingName(base, here.accountId), value);

		if (account.displayName !== "") {
			await put(AccountSettingName.AccountDisplayName, {
				kind: "String",
				value: account.displayName,
			});
		}
		if (account.muted !== null) {
			await put(AccountSettingName.AccountMuted, {
				kind: "MutedFlag",
				value: account.muted,
			});
		}
		if (account.composeLanguages.length > 0) {
			await put(AccountSettingName.AccountComposeLanguages, {
				kind: "StringList",
				value: account.composeLanguages,
			});
		}
		if (account.syncMonths !== undefined) {
			await saveSyncMonths(
				this.deps.repositories,
				{ ...here, accountConfigId: this.accountConfigId },
				account.syncMonths,
			);
		}
		if (account.signature.plainText !== "") {
			await put(AccountSettingName.AccountSignaturePlainText, {
				kind: "String",
				value: account.signature.plainText,
			});
		}
		if (account.signature.html !== "") {
			await put(AccountSettingName.AccountSignatureHtml, {
				kind: "String",
				value: account.signature.html,
			});
		}
	}

	/**
	 * The folder-keyed half. A role whose folder is not here yet waits whole:
	 * the appointment and the path it was made on are one decision, and half of
	 * one is read by nothing.
	 */
	async writeFolders(
		account: ConfigAccount,
		here: AccountAsRead,
		folders: ReadonlyMap<string, string>,
	): Promise<ConfigImportUnresolvedRefItem[]> {
		const { accountId } = here;
		const pending: ConfigImportUnresolvedRefItem[] = [];

		for (const role of account.folderRoles) {
			const mailboxId = folders.get(role.folderPath);
			if (mailboxId === undefined) {
				pending.push({
					kind: ConfigImportRefKind.FolderRole,
					accountId,
					folderPath: role.folderPath,
					target: role.role,
					mailboxId: NO_ACTION,
				});
				continue;
			}
			await this.deps.appointFolderRole(
				this.accountConfigId,
				here,
				role.role as CanonicalMailboxRoleValue,
				mailboxId,
				role.folderPath,
			);
		}

		for (const override of account.folderOverrides) {
			const mailboxId = folders.get(override.folderPath);
			if (mailboxId === undefined) {
				pending.push({
					kind: ConfigImportRefKind.MailboxOverride,
					accountId,
					folderPath: override.folderPath,
					target: override.folderPath,
					mailboxId: NO_ACTION,
				});
				continue;
			}
			await this.writeMailboxOverride(here, mailboxId, override);
		}

		return pending;
	}

	async writeMailboxOverride(
		here: AccountAsRead,
		mailboxId: string,
		override: ConfigAccount["folderOverrides"][number],
	): Promise<void> {
		if (override.displayName !== "") {
			await this.putOf(
				here,
				composeSettingName(AccountSettingName.MailboxDisplayName, mailboxId),
				{ kind: "String", value: override.displayName },
			);
		}
		if (override.muted !== null) {
			await this.putOf(
				here,
				composeSettingName(AccountSettingName.MailboxMuted, mailboxId),
				{ kind: "MutedFlag", value: override.muted },
			);
		}
	}
}

/**
 * Validate, or validate and apply, one configuration document.
 *
 * The order is fixed: parse and migrate, check every reference and every
 * natural key against what this configuration already holds, and only then
 * write — accounts before labels before filters before
 * addresses before settings, because each of those reads
 * an id the one before it minted.
 *
 * A document this reader will not import is the operation's expected outcome,
 * not a fault: it comes back as a report saying why. A fault on the way to the
 * store is a fault, and propagates.
 */
export const importConfig = async (
	deps: ConfigImportDeps,
	input: ImportConfigInput,
): Promise<ConfigImportOutcome> => {
	let file: ReaderConfigDocument;
	try {
		file = readConfigDocument(input.document);
	} catch (error) {
		if (!(error instanceof ConfigReadError)) throw error;
		return rejected(claimedVersion(input.document), [
			problem(error.code, error.message),
		]);
	}

	if (input.mode === "apply")
		await ensureAccountConfig(
			deps.repositories.accountConfig,
			input.accountConfigId,
		);

	const existing = await readExisting(deps, input.accountConfigId);
	const held =
		existing.accounts.length +
		existing.labels.length +
		existing.filters.length +
		existing.flaggedAddresses;

	if (held > 0 && input.onExisting === "abort") {
		return {
			outcome: "conflict",
			conflict: {
				code: "config_not_empty",
				message:
					"This configuration already holds accounts, labels, filters or flagged senders. Import it again with merge to fold the file into what is here.",
				details: {
					accounts: String(existing.accounts.length),
					labels: String(existing.labels.length),
					filters: String(existing.filters.length),
					addressFlags: String(existing.flaggedAddresses),
				},
			},
		};
	}

	const listed = await deps.providers();
	const document = withoutMissingCalendars(
		withFreeAccountIds(file, existing),
		listed,
	);
	const errors = validateDocument(document, existing, listed);
	if (errors.length > 0) return rejected(document.schemaVersion, errors);

	if (input.mode === "validate") {
		const dryRun = plan(document, existing, listed);
		return {
			outcome: "report",
			report: {
				valid: true,
				schemaVersion: document.schemaVersion,
				applied: false,
				items: dryRun.items,
				errors: [],
				warnings: dryRun.warnings,
				accountsNeedingCredentials: dryRun.accountsNeedingCredentials,
			},
		};
	}

	const progress = emptyProgress();

	try {
		const importId = await applyDocument(
			deps,
			input,
			document,
			existing,
			listed,
			progress,
		);
		return {
			outcome: "report",
			report: {
				importId,
				valid: true,
				schemaVersion: document.schemaVersion,
				applied: true,
				items: progress.items,
				errors: [],
				warnings: progress.warnings,
				accountsNeedingCredentials: progress.accountsNeedingCredentials,
			},
		};
	} catch (error) {
		if (!(error instanceof ImportWriteError)) throw error;
		// What the report owes the reader is where it stopped and what is now in
		// the store: everything recorded up to the failure. Every write is keyed on
		// a natural key, so importing the same file again with merge folds the
		// rest in over what landed.
		const landed = progress;
		return {
			outcome: "report",
			report: {
				valid: true,
				schemaVersion: document.schemaVersion,
				applied: landed.items.length > 0,
				items: [
					...landed.items,
					{
						section: error.section,
						key: error.key,
						verdict: ConfigImportVerdict.Rejected,
						reason: error.message,
					},
				],
				errors: [
					problem(
						"import_write_failed",
						`${error.message} The items above it were written and remain; import the same file again with merge to finish.`,
						{ section: error.section, key: error.key },
					),
				],
				warnings: landed.warnings,
				accountsNeedingCredentials: landed.accountsNeedingCredentials,
			},
		};
	}
};

interface PlannedImport {
	items: ConfigImportItemReport[];
	warnings: ConfigImportProblem[];
	accountsNeedingCredentials: string[];
}

/**
 * What an apply would do — the dry run's whole answer, and the same answer.
 * The wizard shows this before commit, so it resolves folder references against
 * the mailboxes already read and names the accounts that would land needing a
 * credential; a plan that reported neither would show a clean run and then
 * surprise the person with both.
 */
const plan = (
	document: ReaderConfigDocument,
	existing: ExistingConfig,
	listed: readonly ListedProvider[],
): PlannedImport => {
	const items: ConfigImportItemReport[] = [];
	const warnings: ConfigImportProblem[] = [];
	const accountsNeedingCredentials: string[] = [];
	const liveAccountId = resolveLiveAccountIds(document, existing, listed);
	const heldFor = heldAccounts(document, existing, listed);
	const heldLabels = new Set(existing.labels.map((label) => label.name));
	const heldFilters = new Map(
		existing.filters.map((filter) => [filter.name, filter] as const),
	);

	const verdict = (held: boolean): ConfigImportItemReport["verdict"] =>
		held ? ConfigImportVerdict.Updated : ConfigImportVerdict.Created;

	for (const account of document.accounts) {
		const held = heldFor(account);
		items.push({
			section: ConfigImportSection.Accounts,
			key: account.email,
			verdict: verdict(held !== undefined),
		});
		// Exactly as `applyDocument` records it.
		warnings.push(...signInWarnings(account, held, listed));
		if (!held || landAccount(held, account, listed).needsCredential) {
			accountsNeedingCredentials.push(held?.accountId ?? account.accountId);
		}
	}
	for (const label of document.labels) {
		items.push({
			section: ConfigImportSection.Labels,
			key: label.name,
			verdict: verdict(heldLabels.has(label.name)),
		});
	}
	for (const filter of document.filters) {
		const held = heldFilters.get(filter.name);
		const { reason, warnings: folderWarnings } = filterReport(
			filter.name,
			landFilter(filter, held, (fileAccountId) =>
				foldersFor(existing, liveAccountId, fileAccountId),
			),
		);
		items.push({
			section: ConfigImportSection.Filters,
			key: filter.name,
			verdict: verdict(held !== undefined),
			...(reason === undefined ? {} : { reason }),
		});
		warnings.push(...folderWarnings);
	}
	for (const entry of document.addressFlags) {
		items.push({
			section: ConfigImportSection.AddressFlags,
			key: entry.normalizedEmail,
			verdict: verdict(
				existing.addressEmails.has(normalize(entry.normalizedEmail)),
			),
		});
	}
	for (const account of document.accounts) {
		items.push({
			section: ConfigImportSection.Settings,
			key: account.email,
			verdict: ConfigImportVerdict.Updated,
		});
	}

	// Folder references, resolved the way the apply resolves them: a path this
	// account has not synced yet waits for the binder rather than blocking.
	for (const account of document.accounts) {
		const folders = foldersFor(existing, liveAccountId, account.accountId);
		const accountId = liveAccountId.get(account.accountId) ?? account.accountId;
		const paths = [
			...account.folderRoles.map((role) => role.folderPath),
			...account.folderOverrides.map((override) => override.folderPath),
		];
		for (const folderPath of paths) {
			if (folders.has(folderPath)) continue;
			warnings.push(
				problem("folder_not_found_yet", folderPendingMessage(folderPath), {
					folderPath,
					accountId,
				}),
			);
		}
	}

	return { items, warnings, accountsNeedingCredentials };
};
