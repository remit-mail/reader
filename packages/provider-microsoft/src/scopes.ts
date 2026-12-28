import { AccountService } from "@remit/domain-enums";
import type { AccountServiceName } from "@remit/mail-oauth-service";

const MAIL_SCOPES = [
	"https://outlook.office.com/IMAP.AccessAsUser.All",
	"https://outlook.office.com/SMTP.Send",
];

/** Without `profile` the ID token has no `oid`. */
export const MICROSOFT_SCOPES = [
	...MAIL_SCOPES,
	"offline_access",
	"openid",
	"profile",
	"email",
].join(" ");

/** Without the ones that only say who signed in, which are no address. */
export const givenScopes = (scope = ""): string[] =>
	scope.split(" ").filter((name) => name.includes("://"));

export const microsoftServicesGranted = (
	grantedScopes: readonly string[],
): AccountServiceName[] => {
	const granted = grantedScopes.map((scope) => scope.toLowerCase());
	return MAIL_SCOPES.every((scope) => granted.includes(scope.toLowerCase()))
		? [AccountService.Mail]
		: [];
};
