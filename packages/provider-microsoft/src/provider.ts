import {
	type AccountProvider,
	type IssuedToken,
	type ProviderPlugin,
	parseJwtClaims,
	requestToken,
	requireClient,
	type ServerAddress,
	type SignInClient,
} from "@remit/mail-oauth-service";
import { classifyMicrosoftError } from "./errors.js";
import { MICROSOFT_LOOK } from "./look.js";
import {
	givenScopes,
	MICROSOFT_SCOPES,
	microsoftServicesGranted,
} from "./scopes.js";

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

/** What a host puts in Microsoft's place, to run against a stand-in. */
export interface MicrosoftOverrides {
	tokenEndpoint?: string;
	imapServer?: ServerAddress;
	smtpServer?: ServerAddress;
}

// The access tokens for Outlook's IMAP and SMTP are opaque, so only the ID token
// says who signed in.
const emailOf = ({ idToken }: IssuedToken): string => {
	const claims = parseJwtClaims(idToken ?? "");
	const email = claims?.preferred_username ?? claims?.email ?? claims?.upn;
	return typeof email === "string" ? email : "";
};

const connect = (
	client: SignInClient | undefined,
	overrides: MicrosoftOverrides = {},
): AccountProvider => {
	const issueToken = (grant: Record<string, string>): Promise<IssuedToken> => {
		const { clientId, clientSecret } = requireClient(client);
		return requestToken(
			overrides.tokenEndpoint ?? TOKEN_ENDPOINT,
			{
				...grant,
				client_id: clientId,
				client_secret: clientSecret,
				scope: MICROSOFT_SCOPES,
			},
			classifyMicrosoftError,
		);
	};

	return {
		key: "microsoft",
		name: "Microsoft",
		look: MICROSOFT_LOOK,
		outsideClassificationNeedsConsent: false,
		signIn: {
			authorizationUrl: ({ state, email }) => {
				const { clientId, redirectUri } = requireClient(client);
				const url = new URL(AUTHORIZATION_ENDPOINT);
				url.searchParams.set("client_id", clientId);
				url.searchParams.set("response_type", "code");
				url.searchParams.set("scope", MICROSOFT_SCOPES);
				url.searchParams.set("redirect_uri", redirectUri);
				url.searchParams.set("state", state);
				if (email) url.searchParams.set("login_hint", email);
				return url.toString();
			},
			redeem: async (code) => {
				const issued = await issueToken({
					grant_type: "authorization_code",
					code,
					redirect_uri: requireClient(client).redirectUri,
				});
				return {
					providerAccountId: "",
					email: emailOf(issued),
					refreshToken: issued.refreshToken,
					grantedScopes: givenScopes(issued.scope),
				};
			},
			servicesGranted: microsoftServicesGranted,
			refresh: async (refreshToken) => {
				const {
					scope,
					idToken: _idToken,
					...token
				} = await issueToken({
					grant_type: "refresh_token",
					refresh_token: refreshToken,
				});
				return { ...token, grantedScopes: givenScopes(scope) };
			},
			sameMailbox: (a, b) => a.toLowerCase() === b.toLowerCase(),
		},
		mailServer: {
			imapHosts: [IMAP_SERVER.host, "imap-mail.outlook.com"],
			// It writes its header without a name, and doesn't document that it
			// removes one a sender wrote:
			// https://learn.microsoft.com/en-us/defender-office-365/message-headers-eop-mdo#authentication-results-message-header
			trustedAuthservIds: [],
			// Outlook.com empties Junk after 30 days as well, and the spam check goes
			// on moving mail there.
			spamCheckKeepsOutOf: [],
		},
		mail: {
			imap: overrides.imapServer ?? IMAP_SERVER,
			smtp: overrides.smtpServer ?? SMTP_SERVER,
			// Exchange files one too, unless an admin turned that off for the
			// mailbox. Without remit's own copy such a mail would be in no folder.
			savesSentCopy: false,
		},
	};
};

/** Microsoft for the list of a host. */
export const microsoftPlugin: ProviderPlugin = {
	key: "microsoft",
	settings: "MSOAUTH",
	connect,
};
