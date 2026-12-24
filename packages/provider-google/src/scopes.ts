import {
	type AccountServiceName,
	orderServices,
} from "@remit/mail-oauth-service";

const SERVICE_SCOPES: Readonly<Record<AccountServiceName, readonly string[]>> =
	{
		Mail: ["https://mail.google.com/"],
		Calendar: [
			"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
			"https://www.googleapis.com/auth/calendar.events",
		],
	};

/** They say who signed in, and Google always gives them. */
const IDENTITY_SCOPES = ["openid", "email"];

/** Google answers with the long name of `email`. */
const GIVEN_IDENTITY_SCOPES = [
	...IDENTITY_SCOPES,
	"https://www.googleapis.com/auth/userinfo.email",
];

export const googleScopes = (
	services: readonly AccountServiceName[],
): string[] => [
	...orderServices(services).flatMap((service) => SERVICE_SCOPES[service]),
	...IDENTITY_SCOPES,
];

/** What a token answer says the person gave, without who they are. */
export const givenScopes = (scope = ""): string[] =>
	scope
		.split(" ")
		.filter((name) => name !== "" && !GIVEN_IDENTITY_SCOPES.includes(name));

/** A service counts only with every permission it needs. */
export const googleServicesGranted = (
	grantedScopes: readonly string[],
): AccountServiceName[] =>
	(Object.keys(SERVICE_SCOPES) as AccountServiceName[]).filter((service) =>
		SERVICE_SCOPES[service].every((scope) => grantedScopes.includes(scope)),
	);
