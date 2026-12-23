import { CanonicalMailboxRole } from "@remit/domain-enums";
import {
	type AccessToken,
	type AccountServiceName,
	type IssuedToken,
	type ListedProvider,
	orderServices,
	parseJwtClaims,
	RefreshTokenError,
	redeemServices,
	requestToken,
	type ServerAddress,
	type SignInClient,
} from "@remit/mail-oauth-service";
import { classifyMicrosoftError } from "./errors.js";
import {
	microsoftScopes,
	microsoftServicesGranted,
	normalizeMicrosoftScopes,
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

export interface MicrosoftOptions {
	client?: SignInClient;
	overrides?: MicrosoftOverrides;
}

// The access tokens for Outlook's IMAP and SMTP are opaque, so the ID token
// says who signed in. Only a stand-in leaves that one out.
const emailOf = (token: IssuedToken): string => {
	const claims = parseJwtClaims(token.idToken ?? token.accessToken);
	const email = claims?.preferred_username ?? claims?.email ?? claims?.upn;
	return typeof email === "string" ? email : "";
};

/** Microsoft for a host's provider list. */
export const microsoftProvider = ({
	client,
	overrides = {},
}: MicrosoftOptions): ListedProvider => {
	const requireClient = (): SignInClient => {
		if (client) return client;
		throw new RefreshTokenError({
			kind: "config",
			code: "client_not_configured",
		});
	};

	const issueToken = (
		service: AccountServiceName,
		grant: Record<string, string>,
	): Promise<IssuedToken> => {
		const { clientId, clientSecret } = requireClient();
		return requestToken(
			overrides.tokenEndpoint ?? TOKEN_ENDPOINT,
			{
				...grant,
				client_id: clientId,
				client_secret: clientSecret,
				scope: microsoftScopes([service]).join(" "),
			},
			classifyMicrosoftError,
		);
	};

	const refresh = async (
		refreshToken: string,
		service: AccountServiceName,
	): Promise<AccessToken> => {
		const { accessToken, expiresAt, scope, ...issued } = await issueToken(
			service,
			{ grant_type: "refresh_token", refresh_token: refreshToken },
		);
		return {
			accessToken,
			expiresAt,
			grantedScopes: normalizeMicrosoftScopes(scope),
			...(issued.refreshToken ? { refreshToken: issued.refreshToken } : {}),
		};
	};

	return {
		client,
		provider: {
			key: "microsoft",
			name: "Microsoft",
			outsideClassificationNeedsConsent: false,
			signIn: {
				authorizationUrl: ({ state, services, email }) => {
					const { clientId, redirectUri } = requireClient();
					const url = new URL(AUTHORIZATION_ENDPOINT);
					url.searchParams.set("client_id", clientId);
					url.searchParams.set("response_type", "code");
					url.searchParams.set("scope", microsoftScopes(services).join(" "));
					url.searchParams.set("redirect_uri", redirectUri);
					url.searchParams.set("state", state);
					if (email) url.searchParams.set("login_hint", email);
					return url.toString();
				},
				// A Microsoft token covers one service, so the code goes in for the
				// first one and its refresh token for each of the others.
				redeem: async (code, services) => {
					const [first, ...others] = orderServices(services);
					const issued = await issueToken(first, {
						grant_type: "authorization_code",
						code,
						redirect_uri: requireClient().redirectUri,
					});
					return redeemServices(
						refresh,
						{
							providerAccountId: "",
							email: emailOf(issued),
							refreshToken: issued.refreshToken,
							grantedScopes: normalizeMicrosoftScopes(issued.scope),
						},
						others,
					);
				},
				servicesGranted: microsoftServicesGranted,
				refresh,
				sameMailbox: (a, b) => a.toLowerCase() === b.toLowerCase(),
			},
			mail: {
				imap: overrides.imapServer ?? IMAP_SERVER,
				smtp: overrides.smtpServer ?? SMTP_SERVER,
				imapHosts: [IMAP_SERVER.host, "imap-mail.outlook.com"],
				// Exchange files one too, unless an admin turned that off for the
				// mailbox. Without remit's own copy such a mail would be in no folder.
				savesSentCopy: false,
				emptiedByServer: [
					CanonicalMailboxRole.Junk,
					CanonicalMailboxRole.Trash,
				],
			},
		},
	};
};
