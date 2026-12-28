import {
	type AccountProvider,
	type IssuedToken,
	type ProviderPlugin,
	parseJwtClaims,
	RefreshTokenError,
	redeemServices,
	requestToken,
	requireClient,
	type ServerAddress,
	type SignInClient,
	type SignInGrant,
} from "@remit/mail-oauth-service";
import { microsoftCaller } from "./call.js";
import { classifyMicrosoftError } from "./errors.js";
import { MICROSOFT_LOOK } from "./look.js";
import { MAIN_CALENDAR, microsoftCalendarReader } from "./read.js";
import {
	givenScopes,
	microsoftServicesGranted,
	refreshScopes,
	signInScopes,
} from "./scopes.js";
import { microsoftCalendarReports } from "./watch.js";
import { microsoftCalendarWriter } from "./write.js";

const TOKEN_ENDPOINT =
	"https://login.microsoftonline.com/common/oauth2/v2.0/token";
const AUTHORIZATION_ENDPOINT =
	"https://login.microsoftonline.com/common/oauth2/v2.0/authorize";

const IMAP_SERVER: ServerAddress = {
	host: "outlook.office365.com",
	port: 993,
	tls: true,
	startTls: false,
};

const SMTP_SERVER: ServerAddress = {
	host: "smtp.office365.com",
	port: 587,
	tls: false,
	startTls: true,
};

/**
 * Microsoft gives personal accounts another one than organisations:
 * https://support.microsoft.com/en-us/office/pop-imap-and-smtp-settings-for-outlook-com-d088b986-291d-42b8-9564-9c414e2aa040
 */
const PERSONAL_SMTP_SERVER: ServerAddress = {
	...SMTP_SERVER,
	host: "smtp-mail.outlook.com",
};

/** The `tid` of every personal account. */
const PERSONAL_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

/** What a host puts in Microsoft's place, to run against a stand-in. */
export interface MicrosoftOverrides {
	authorizationEndpoint?: string;
	tokenEndpoint?: string;
	/** The root of Microsoft Graph. */
	graphApi?: string;
	imapServer?: ServerAddress;
	smtpServer?: ServerAddress;
}

/**
 * The access token for Outlook's IMAP and SMTP is opaque, so only the ID token
 * says who signed in. The `tid` and `oid` stay when an address changes, and `sub`
 * is another one for every registration. The user name can be something else than
 * an address, so `email` goes first:
 * https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference
 */
const personOf = ({
	idToken = "",
}: IssuedToken): Pick<SignInGrant, "providerAccountId" | "email" | "smtp"> => {
	const claims = parseJwtClaims(idToken);
	// Without an id the address would say who somebody is, and an address can go
	// to another person.
	if (!claims?.tid || !claims.oid) {
		throw new RefreshTokenError({ kind: "transient", code: "no_account_id" });
	}
	const { oid, tid, email, preferred_username: userName } = claims;
	return {
		providerAccountId: `${tid}/${oid}`,
		email: String(email ?? userName ?? ""),
		...(tid === PERSONAL_TENANT && { smtp: PERSONAL_SMTP_SERVER }),
	};
};

const connect = (
	client: SignInClient | undefined,
	overrides: MicrosoftOverrides = {},
): AccountProvider => {
	const issueToken = (
		scope: string,
		grant: Record<string, string>,
	): Promise<IssuedToken> => {
		const { clientId, clientSecret } = requireClient(client);
		return requestToken(
			overrides.tokenEndpoint ?? TOKEN_ENDPOINT,
			{
				...grant,
				client_id: clientId,
				client_secret: clientSecret,
				scope,
			},
			classifyMicrosoftError,
		);
	};

	const refresh: AccountProvider["signIn"]["refresh"] = async (
		refreshToken,
		service,
	) => {
		const {
			scope,
			idToken: _idToken,
			...token
		} = await issueToken(refreshScopes(service), {
			grant_type: "refresh_token",
			refresh_token: refreshToken,
		});
		return { ...token, grantedScopes: givenScopes(scope) };
	};

	const graph = microsoftCaller(overrides.graphApi);
	const reader = microsoftCalendarReader(graph);
	const imap = overrides.imapServer ?? IMAP_SERVER;
	return {
		key: "microsoft",
		name: "Microsoft",
		look: MICROSOFT_LOOK,
		outsideClassificationNeedsConsent: false,
		signIn: {
			authorizationUrl: ({ state, services, email }) => {
				const { clientId, redirectUri } = requireClient(client);
				const url = new URL(
					overrides.authorizationEndpoint ?? AUTHORIZATION_ENDPOINT,
				);
				url.searchParams.set("client_id", clientId);
				url.searchParams.set("response_type", "code");
				url.searchParams.set("scope", signInScopes(services));
				url.searchParams.set("redirect_uri", redirectUri);
				url.searchParams.set("state", state);
				if (email) url.searchParams.set("login_hint", email);
				// Otherwise whoever is signed in at Microsoft already goes in unasked.
				else url.searchParams.set("prompt", "select_account");
				return url.toString();
			},
			redeem: async (code, services) => {
				// A code gives a token for one API. The refresh token is for every one.
				const issued = await issueToken(signInScopes(services.slice(0, 1)), {
					grant_type: "authorization_code",
					code,
					redirect_uri: requireClient(client).redirectUri,
				});
				const grant = {
					...personOf(issued),
					...(overrides.smtpServer && { smtp: overrides.smtpServer }),
					refreshToken: issued.refreshToken,
					grantedScopes: givenScopes(issued.scope),
				};
				return redeemServices(refresh, grant, services.slice(1));
			},
			servicesGranted: microsoftServicesGranted,
			refresh,
			sameMailbox: (a, b) => a.toLowerCase() === b.toLowerCase(),
		},
		calendar: {
			listCalendars: reader.listCalendars,
			readChanges: reader.readChanges,
			...microsoftCalendarWriter(reader, graph),
			...microsoftCalendarReports(graph),
			// Outlook puts them there by itself, also those to an alias.
			takesInvitations: (calendarId) => calendarId === MAIN_CALENDAR,
		},
		mailServer: {
			imapHosts: [imap.host, "imap-mail.outlook.com"],
			// It writes its header without a name, and doesn't document that it
			// removes one a sender wrote:
			// https://learn.microsoft.com/en-us/defender-office-365/message-headers-eop-mdo#authentication-results-message-header
			trustedAuthservIds: [],
			// Outlook.com empties Junk after 30 days as well, and the spam check goes
			// on moving mail there.
			spamCheckKeepsOutOf: [],
		},
		mail: {
			imap,
			smtp: overrides.smtpServer ?? SMTP_SERVER,
			// https://learn.microsoft.com/en-us/troubleshoot/exchange/send-emails/smtp-submission-improvements
			// An administrator can switch it off for a mailbox, and then doesn't want
			// a copy:
			// https://learn.microsoft.com/en-us/powershell/module/exchangepowershell/set-mailbox
			savesSentCopy: true,
			// https://learn.microsoft.com/en-us/answers/questions/1421147/how-to-prevent-ms365-smtp-server-to-override-the-o
			sentCopyIdHeader: "X-Microsoft-Original-Message-ID",
		},
	};
};

/** Microsoft for the list of a host. */
export const microsoftPlugin: ProviderPlugin = {
	key: "microsoft",
	settings: "MSOAUTH",
	connect,
};
