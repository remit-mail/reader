import { CanonicalMailboxRole } from "@remit/domain-enums";
import {
	type AccountProvider,
	type IssuedToken,
	type ProviderPlugin,
	parseJwtClaims,
	RefreshTokenError,
	requestToken,
	requireClient,
	type ServerAddress,
	type SignInClient,
	type SignInGrant,
} from "@remit/mail-oauth-service";
import { googleCaller } from "./call.js";
import { GOOGLE_LOOK } from "./look.js";
import { sameGoogleMailbox } from "./mailbox.js";
import { googleCalendarReader } from "./read.js";
import { givenScopes, googleScopes, googleServicesGranted } from "./scopes.js";
import { classifyGoogleError } from "./token-error.js";
import { googleCalendarReports } from "./watch.js";
import { googleCalendarWriter } from "./write.js";

const AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

const IMAP_SERVER: ServerAddress = {
	host: "imap.gmail.com",
	port: 993,
	tls: true,
	startTls: false,
};

const SMTP_SERVER: ServerAddress = {
	host: "smtp.gmail.com",
	port: 465,
	tls: true,
	startTls: false,
};

/** What a host puts in Google's place, to run against a stand-in. */
export interface GoogleOverrides {
	authorizationEndpoint?: string;
	tokenEndpoint?: string;
	/** The root of the Calendar API. */
	calendarApi?: string;
	imapServer?: ServerAddress;
	smtpServer?: ServerAddress;
}

const CLIENT_ID = /^[0-9a-z-]+\.apps\.googleusercontent\.com$/;

/** Never says the value: it can be the secret, pasted in the wrong field. */
const checkClient = ({ clientId, clientSecret }: SignInClient): void => {
	if (!CLIENT_ID.test(clientId)) {
		throw new Error("The id is not a Google client ID");
	}
	if (CLIENT_ID.test(clientSecret)) {
		throw new Error("The secret is a Google client ID");
	}
};

/**
 * Who signed in. The ID token comes straight from Google, so its signature
 * doesn't matter: https://developers.google.com/identity/openid-connect/openid-connect
 */
const personOf = ({
	idToken = "",
}: IssuedToken): Pick<SignInGrant, "providerAccountId" | "email"> => {
	const claims = parseJwtClaims(idToken);
	// An empty id would leave it to the address who somebody is, and an address
	// can go to another person.
	if (!claims?.sub) {
		throw new RefreshTokenError({ kind: "transient", code: "no_account_id" });
	}
	const { sub, email, email_verified: isTheirs } = claims;
	return {
		providerAccountId: String(sub),
		// It finds an account with an app password, so it has to be theirs.
		email: isTheirs && email ? String(email) : "",
	};
};

const connect = (
	client: SignInClient | undefined,
	overrides: GoogleOverrides = {},
): AccountProvider => {
	if (client) checkClient(client);
	const issueToken = (grant: Record<string, string>): Promise<IssuedToken> => {
		const { clientId, clientSecret } = requireClient(client);
		return requestToken(
			overrides.tokenEndpoint ?? TOKEN_ENDPOINT,
			{ ...grant, client_id: clientId, client_secret: clientSecret },
			classifyGoogleError,
		);
	};

	const callCalendar = googleCaller(overrides.calendarApi);
	const reader = googleCalendarReader(callCalendar);
	const imap = overrides.imapServer ?? IMAP_SERVER;

	return {
		key: "google",
		name: "Google",
		look: GOOGLE_LOOK,
		outsideClassificationNeedsConsent: true,
		signIn: {
			authorizationUrl: ({ state, services, email }) => {
				const { clientId, redirectUri } = requireClient(client);
				const url = new URL(
					overrides.authorizationEndpoint ?? AUTHORIZATION_ENDPOINT,
				);
				url.search = new URLSearchParams({
					client_id: clientId,
					response_type: "code",
					scope: googleScopes(services).join(" "),
					redirect_uri: redirectUri,
					state,
					// Without both, a second sign-in brings no refresh token.
					access_type: "offline",
					prompt: "consent",
					...(email && { login_hint: email }),
				}).toString();
				return url.href;
			},
			// One token covers every service, so what was asked for doesn't matter
			// here or in a refresh. The scopes say what the person gave.
			redeem: async (code) => {
				const issued = await issueToken({
					grant_type: "authorization_code",
					code,
					redirect_uri: requireClient(client).redirectUri,
				});
				return {
					...personOf(issued),
					refreshToken: issued.refreshToken,
					grantedScopes: givenScopes(issued.scope),
				};
			},
			servicesGranted: googleServicesGranted,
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
			sameMailbox: sameGoogleMailbox,
		},
		calendar: {
			listCalendars: reader.listCalendars,
			readChanges: reader.readChanges,
			...googleCalendarWriter(reader, callCalendar),
			...googleCalendarReports(callCalendar),
			takesInvitations: sameGoogleMailbox,
		},
		mailServer: {
			imapHosts: [imap.host, "imap.googlemail.com"],
			trustedAuthservIds: ["mx.google.com"],
			// After 30 days: https://support.google.com/mail/answer/7015314
			spamCheckKeepsOutOf: [
				CanonicalMailboxRole.Junk,
				CanonicalMailboxRole.Trash,
			],
		},
		mail: {
			imap,
			smtp: overrides.smtpServer ?? SMTP_SERVER,
			// https://support.google.com/mail/answer/78892
			savesSentCopy: true,
		},
	};
};

/** Google for the list of a host. */
export const googlePlugin: ProviderPlugin = {
	key: "google",
	settings: "GOOGLE_OAUTH",
	connect,
};
