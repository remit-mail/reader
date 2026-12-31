import { AccountService } from "@remit/domain-enums";
import type { AccountServiceName } from "@remit/mail-oauth-service";

/**
 * What each service needs. A token is for one API, so each service has its own:
 * https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow
 */
const PERMISSIONS: Record<AccountServiceName, string[]> = {
	[AccountService.Mail]: [
		"https://outlook.office.com/IMAP.AccessAsUser.All",
		"https://outlook.office.com/SMTP.Send",
	],
	[AccountService.Calendar]: [
		"https://graph.microsoft.com/Calendars.ReadWrite",
	],
};

const permissionsFor = (services: readonly AccountServiceName[]): string[] =>
	services.flatMap((service) => PERMISSIONS[service]);

/** Without `profile` the ID token has no `oid`. */
export const signInScopes = (services: readonly AccountServiceName[]): string =>
	[
		...permissionsFor(services),
		"offline_access",
		"openid",
		"profile",
		"email",
	].join(" ");

/** Who somebody is, is known by then. An older sign-in never allowed `profile`. */
export const refreshScopes = (service: AccountServiceName): string =>
	[...permissionsFor([service]), "offline_access"].join(" ");

/** Without the ones that only say who signed in, which are no address. */
export const givenScopes = (scope = ""): string[] =>
	scope.split(" ").filter((name) => name.includes("://"));

export const microsoftServicesGranted = (
	grantedScopes: readonly string[],
): AccountServiceName[] => {
	const granted = grantedScopes.map((scope) => scope.toLowerCase());
	return Object.values(AccountService).filter((service) =>
		PERMISSIONS[service].every((scope) =>
			granted.includes(scope.toLowerCase()),
		),
	);
};
