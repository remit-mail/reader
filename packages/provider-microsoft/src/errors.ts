import type {
	RefreshError,
	TokenErrorResponse,
} from "@remit/mail-oauth-service";

/** The person has to sign in again, or to allow something. */
const REAUTH = ["invalid_grant", "interaction_required", "consent_required"];

/** The operator has to change something. */
const CONFIG = [
	"invalid_client",
	"unauthorized_client",
	"invalid_scope",
	"invalid_resource",
	"invalid_request",
	"unsupported_grant_type",
];

/**
 * By `error` alone. Microsoft says that a client should never act on the numbers
 * that come with it, because they change:
 * https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes
 */
export const classifyMicrosoftError = (
	_httpStatus: number,
	{ error: code }: TokenErrorResponse,
): RefreshError => {
	if (REAUTH.includes(code)) return { kind: "reauth-required", code };
	if (CONFIG.includes(code)) return { kind: "config", code };
	return { kind: "transient", code };
};
