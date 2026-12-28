import type {
	AccountService as AccountServiceName,
	AccountSignIn,
	SignInProvider,
} from "@remit/api-openapi-types";
import type { AccountItem } from "@remit/data-ports";
import {
	linkedProviderOf,
	signInProviderOf,
} from "@remit/data-ports/account-sign-in";
import type {
	ClassificationSettingRow,
	ResolvedClassification,
} from "@remit/data-ports/classification-resolver";
import { AccountOvertakenError } from "@remit/data-ports/errors";
import {
	AccountAuthType,
	AccountService,
	AccountSignInState,
	ConnectionState,
	OutsideClassification,
} from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	type AccountProvider,
	hasService,
	isMailServerOf,
	type ListedProvider,
	offeredServices,
	orderServices,
	redeemServices,
	type SignInGrant,
	type SignInOutcome,
} from "@remit/mail-oauth-service";
import { encryptRefreshToken, shownConnection } from "@remit/mailbox-service";
import { outsideClassificationOf } from "@remit/mailbox-service/classifier";
import type { OAuthState } from "../oauth-state.js";
import type { RemitClient } from "./data-client.js";
import { testMailLogins } from "./mail-logins.js";

/** The providers a person can sign in with here, one button for each. */
export const signInProvidersOf = (
	listed: readonly ListedProvider[],
): SignInProvider[] =>
	listed
		.map((entry) => ({
			key: entry.provider.key,
			name: entry.provider.name,
			services: offeredServices(entry),
			look: entry.provider.look,
			imapHosts: entry.provider.mailServer?.imapHosts ?? [],
		}))
		.filter(({ services }) => services.length > 0);

/** The address that mail would go to now, if a service is set. */
export const serviceAddressOf = (
	service: ResolvedClassification,
): string | undefined =>
	service.state === "Configured" ? service.baseUrl : undefined;

const isMailSignInEnded = (account: AccountItem): boolean =>
	signInProviderOf(account) !== undefined &&
	shownConnection(account).connectionState === ConnectionState.ReauthRequired;

/**
 * The sign-in of an account as the API shows it. Absent when it never had one,
 * and for a provider that this version doesn't know: after a rollback the
 * account still has to show.
 */
export const toAccountSignIn = (
	account: AccountItem,
	listed: readonly ListedProvider[],
	classification: {
		settings: readonly ClassificationSettingRow[];
		baseUrl: string | undefined;
	},
): AccountSignIn | undefined => {
	const key = linkedProviderOf(account);
	const provider = listed.find((entry) => entry.provider.key === key)?.provider;
	if (!provider) return undefined;
	const grantedServices = provider.signIn.servicesGranted(
		account.grantedScopes,
	);
	const bringsMail =
		signInProviderOf(account) !== undefined &&
		grantedServices.includes(AccountService.Mail);
	return {
		provider: provider.key,
		name: provider.name,
		state:
			!account.oauthRefreshTokenHash || isMailSignInEnded(account)
				? AccountSignInState.Ended
				: AccountSignInState.Active,
		grantedServices,
		outsideClassification: bringsMail
			? outsideClassificationOf(
					account,
					provider,
					classification.settings,
					classification.baseUrl,
				)
			: OutsideClassification.NotNeeded,
	};
};

/**
 * What is on through the sign-in, as far as the provider has it. An app password
 * brings its mail by itself.
 */
export const servicesOfSignIn = (
	account: AccountItem,
	provider: AccountProvider,
): AccountServiceName[] =>
	account.syncedServices.filter(
		(service) =>
			hasService(provider, service) &&
			(service !== AccountService.Mail || signInProviderOf(account)),
	);

/** Whether a sign-in with this provider can go on the account. */
export const takesSignInOf = (
	account: AccountItem,
	provider: AccountProvider,
): boolean =>
	!account.deletedAt &&
	[undefined, provider.key].includes(linkedProviderOf(account));

/** Some mail servers take only the part before the @ as the login. */
export const addressOf = ({ username, email }: AccountItem): string =>
	username.includes("@") ? username : email;

export const hasAddress = (
	account: AccountItem,
	provider: AccountProvider,
	email: string,
): boolean => provider.signIn.sameMailbox(addressOf(account), email);

/**
 * Whether the account belongs to the person who signed in. The provider's own id
 * decides once it is stored, because an address can change or go to somebody else.
 */
const belongsTo = (
	account: AccountItem,
	provider: AccountProvider,
	{ providerAccountId, email }: SignInGrant,
): boolean =>
	account.providerAccountId
		? account.providerAccountId === providerAccountId
		: hasAddress(account, provider, email);

/**
 * Whether the mail of an account comes from the mailbox of this person at the
 * provider, with an app password. The login decides and not the address, which
 * can be an alias of another mailbox. The same address at another mail server is
 * another mailbox, with other folders and other mail.
 */
const readsMailboxWithPassword = (
	account: AccountItem,
	provider: AccountProvider,
	person: SignInGrant,
): boolean => {
	if (
		account.deletedAt ||
		signInProviderOf(account) ||
		!isMailServerOf(provider, account.imapHost)
	)
		return false;
	const isKnown =
		linkedProviderOf(account) === provider.key &&
		account.providerAccountId !== "";
	return isKnown && account.username.includes("@")
		? account.providerAccountId === person.providerAccountId
		: provider.signIn.sameMailbox(account.username, person.email);
};

type Target =
	/** `movesMail` when the sign-in takes the place of an app password. */
	| { kind: "Account"; account?: AccountItem; movesMail: boolean }
	| Exclude<SignInOutcome, { kind: "Connected" }>;

/** Where a sign-in goes that brings mail. One mailbox never gets two accounts. */
const mailTargetOf = (
	accounts: readonly AccountItem[],
	provider: AccountProvider,
	person: SignInGrant,
	linkedOrMeant: AccountItem | undefined,
): Target => {
	const withPassword = accounts.filter((account) =>
		readsMailboxWithPassword(account, provider, person),
	);
	const account = linkedOrMeant ?? withPassword[0];
	if (!account) return { kind: "Account", movesMail: false };
	if (withPassword.includes(account) && takesSignInOf(account, provider)) {
		return { kind: "Account", account, movesMail: true };
	}
	const isElsewhere =
		withPassword.length > 0 &&
		!account.syncedServices.includes(AccountService.Mail);
	return signInProviderOf(account) && !isElsewhere
		? { kind: "Account", account, movesMail: false }
		: { kind: "Refused", code: "mail_uses_app_password" };
};

/** The account a sign-in goes on. None makes a new one. */
const targetOf = (
	accounts: readonly AccountItem[],
	provider: AccountProvider,
	{ accountId, picked }: Pick<OAuthState, "accountId" | "picked">,
	person: SignInGrant,
): Target => {
	const usable = accounts.filter((account) => takesSignInOf(account, provider));
	const meant = usable.find((account) => account.accountId === accountId);
	if (accountId && !meant) return { kind: "Refused", code: "account_changed" };
	if (
		accountId &&
		meant &&
		!belongsTo(meant, provider, person) &&
		!readsMailboxWithPassword(meant, provider, person)
	) {
		return { kind: "OtherMailbox", accountId, email: person.email };
	}

	const theirs = usable.filter((account) =>
		belongsTo(account, provider, person),
	);
	if (meant) theirs.unshift(meant);
	const linked =
		theirs.find((account) => account.providerAccountId) ??
		theirs.find(linkedProviderOf);
	return picked.includes(AccountService.Mail)
		? mailTargetOf(accounts, provider, person, linked ?? meant)
		: {
				kind: "Account",
				account: linked ?? meant ?? theirs[0],
				movesMail: false,
			};
};

/** For an account at a provider without mail servers. */
const NO_MAIL_SERVERS = {
	imapHost: "",
	imapPort: 993,
	imapTls: true,
	imapStartTls: false,
};

const mailServersOf = (
	{ mail }: AccountProvider,
	{ smtp = mail?.smtp }: SignInGrant,
) =>
	mail &&
	smtp && {
		imapHost: mail.imap.host,
		imapPort: mail.imap.port,
		imapTls: mail.imap.tls,
		imapStartTls: mail.imap.startTls,
		smtpHost: smtp.host,
		smtpPort: smtp.port,
		smtpTls: smtp.tls,
		smtpStartTls: smtp.startTls,
	};

/** The servers and the login that take the place of those of an app password. */
const mailLoginOf = (provider: AccountProvider, person: SignInGrant) => {
	const mailServers = mailServersOf(provider, person);
	if (!mailServers) {
		throw new Error(`Nobody can sign in for mail with ${provider.name}`);
	}
	return {
		...mailServers,
		username: person.email,
		smtpUsername: "",
		smtpEnabled: true,
	};
};

type UsableGrant = SignInGrant & { refreshToken: string };

/**
 * Logs in at the provider's mail servers before mail starts through the sign-in.
 * A provider can give a good token while its IMAP is switched off. SMTP counts
 * only when an app password that works makes room, because without SMTP a person
 * can still read. Answers the refresh token to store, because the provider can
 * replace it here, and nothing when a login fails.
 */
const checkMailLogins = async (
	{ mailTransports }: RemitClient<never>,
	provider: AccountProvider,
	person: UsableGrant,
	movesMail: boolean,
): Promise<string | undefined> => {
	const token = await provider.signIn.refresh(
		person.refreshToken,
		AccountService.Mail,
	);
	const { accessToken } = token;
	const result = await testMailLogins(
		mailTransports,
		{ ...mailLoginOf(provider, person), smtpEnabled: movesMail },
		{ kind: "accessToken", accessToken },
	);
	if (result.imapSuccess && result.smtpSuccess !== false) {
		return token.refreshToken ?? person.refreshToken;
	}
	logger.warn(
		{
			provider: provider.key,
			imapError: result.imapError,
			smtpError: result.smtpError,
		},
		"OAuth: nothing changed, because a mail server refused the sign-in",
	);
	return undefined;
};

/** Throws `AccountOvertakenError` when the accounts changed since they were read. */
const storeSignIn = async (
	client: RemitClient<never>,
	accountConfigId: string,
	provider: AccountProvider,
	{ account: existing, movesMail }: Extract<Target, { kind: "Account" }>,
	services: AccountServiceName[],
	person: UsableGrant,
): Promise<AccountItem> => {
	const { email, providerAccountId, refreshToken, grantedScopes } = person;
	const signIn = {
		providerAccountId,
		grantedScopes,
		oauthRefreshTokenHash: await encryptRefreshToken(
			refreshToken,
			client.secrets,
		),
		oauthTokenUpdatedAt: Date.now(),
	};
	const mailServers = mailServersOf(provider, person);

	if (!existing) {
		return client.account.create({
			accountConfigId,
			email,
			username: email,
			authType: AccountAuthType.Oauth,
			provider: provider.key,
			...signIn,
			syncedServices: services,
			...(mailServers ?? NO_MAIL_SERVERS),
			smtpEnabled: mailServers !== undefined,
			isActive: true,
			connectionState: ConnectionState.NotAuthenticated,
		});
	}
	const syncedServices = orderServices([
		...existing.syncedServices,
		...services,
	]);
	if (movesMail) {
		return client.account.updateAsRead(
			existing,
			{
				...signIn,
				authType: AccountAuthType.Oauth,
				provider: provider.key,
				...mailLoginOf(provider, person),
				syncedServices,
				connectionState: ConnectionState.NotAuthenticated,
			},
			["passwordHash", "smtpPasswordHash", "lastError"],
		);
	}
	if (!signInProviderOf(existing)) {
		return client.account.updateAsRead(existing, {
			...signIn,
			provider: provider.key,
			syncedServices,
		});
	}
	return client.account.updateAsRead(
		existing,
		{
			...signIn,
			...(!hasAddress(existing, provider, email) && {
				email,
				username: email,
			}),
			...mailServers,
			// An account from before the provider had mail servers here.
			...(mailServers && !existing.imapHost && { smtpEnabled: true }),
			syncedServices: services,
			connectionState: ConnectionState.NotAuthenticated,
		},
		["lastError"],
	);
};

export type FinishedSignIn =
	| {
			kind: "Connected";
			account: AccountItem;
			missing: AccountServiceName[];
	  }
	| Exclude<SignInOutcome, { kind: "Connected" }>;

const connectOnce = async (
	client: RemitClient<never>,
	provider: AccountProvider,
	{ accountConfigId, accountId, services: asked, picked }: OAuthState,
	signedIn: SignInGrant,
): Promise<FinishedSignIn> => {
	const { servicesGranted, refresh } = provider.signIn;
	const given = picked.filter((service) =>
		servicesGranted(signedIn.grantedScopes).includes(service),
	);
	const target = targetOf(
		await client.account.listAllByAccountConfig(accountConfigId),
		provider,
		{ accountId, picked: given.length > 0 ? given : picked },
		signedIn,
	);
	if (target.kind !== "Account") return target;
	const { account: existing } = target;
	const kept = existing ? servicesOfSignIn(existing, provider) : [];
	const services = orderServices([...given, ...kept]);

	// The start puts what the account has on in the state when it knows the
	// address. Without one, or with another one picked at the provider, the
	// account turns up only here.
	const grant = await redeemServices(
		refresh,
		signedIn,
		services.filter((service) => !asked.includes(service)),
	).catch((error: unknown) => {
		logger.error(
			{ provider: provider.key, accountConfigId, error },
			"OAuth: redeeming what the account already syncs failed",
		);
		return null;
	});
	if (!grant?.refreshToken) return { kind: "Refused", code: "exchange_failed" };

	const { refreshToken, grantedScopes, email } = grant;
	const grantedServices = servicesGranted(grantedScopes);
	const missing = orderServices([...picked, ...kept]).filter(
		(service) => !grantedServices.includes(service),
	);
	// The person turns on what they gave. What is on already may not go off by
	// itself, so without that nothing changes.
	if (given.length === 0 || missing.some((service) => kept.includes(service))) {
		logger.warn(
			{
				alert: "oauth_callback_failed",
				reason: "scope_not_granted",
				provider: provider.key,
				accountConfigId,
				missingServices: missing,
				grantedScopes,
			},
			"OAuth callback: granted scopes lack a requested service",
		);
		return { kind: "ServicesMissing", email, services: missing };
	}

	const usable = { ...grant, refreshToken };
	const { Mail } = AccountService;
	if (given.includes(Mail) && !kept.includes(Mail)) {
		const checked = await checkMailLogins(
			client,
			provider,
			usable,
			target.movesMail,
		).catch((error: unknown) => {
			logger.error(
				{ provider: provider.key, accountConfigId, error },
				"OAuth: the check of the mail servers failed",
			);
			return undefined;
		});
		if (!checked) return { kind: "Refused", code: "mail_login_failed" };
		usable.refreshToken = checked;
	}

	const account = await storeSignIn(
		client,
		accountConfigId,
		provider,
		target,
		services,
		usable,
	);
	// biome-ignore lint/plugin/no-logger-info: a connected account is an audit-grade signal
	logger.info(
		{
			provider: provider.key,
			accountConfigId,
			accountId: account.accountId,
		},
		existing
			? "OAuth reconnect: refresh token updated"
			: "OAuth: new account created",
	);
	return { kind: "Connected", account, missing };
};

/**
 * Puts a sign-in on the account of its person, or on a new one. When another
 * write came in between, as with two callbacks at once, it looks once more.
 */
export const connectAccount = (
	...args: Parameters<typeof connectOnce>
): Promise<FinishedSignIn> =>
	connectOnce(...args).catch((error: unknown) => {
		if (error instanceof AccountOvertakenError) return connectOnce(...args);
		throw error;
	});
