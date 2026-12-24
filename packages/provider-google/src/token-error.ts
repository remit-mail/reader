import type { ClassifyTokenError } from "@remit/mail-oauth-service";

const CLIENT_REFUSALS = [
	"invalid_client",
	"unauthorized_client",
	"deleted_client",
	"disabled_client",
	"redirect_uri_mismatch",
];

/**
 * Only `invalid_grant` ends a sign-in. A refused client is for the operator to
 * solve, and everything else is worth another try. Both keep the token.
 */
export const classifyGoogleError: ClassifyTokenError = (
	_httpStatus,
	{ error: code },
) => {
	if (code === "invalid_grant") return { kind: "reauth-required", code };
	if (CLIENT_REFUSALS.includes(code)) return { kind: "config", code };
	return { kind: "transient", code };
};
