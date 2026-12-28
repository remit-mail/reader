import { isAPIError } from "better-auth/api";
import type { Auth } from "./auth.js";

/** A person as the claims of their token state them. */
export interface SessionPerson {
	sub: string;
	email: string;
}

/**
 * The person whose session cookie is in these headers. It is null without a
 * session, for a person who is disabled, and while sign-in is turned off.
 *
 * This read doesn't prolong the session. better-auth prolongs the row and the
 * cookie together, and a caller of this function sends no cookie back: the row
 * alone would keep the next read of `/get-session` from sending one.
 */
export const personOfSession = async (
	auth: Auth,
	headers: Headers,
): Promise<SessionPerson | null> => {
	const session = await auth.api
		.getSession({ headers, query: { disableRefresh: true } })
		.catch((error: unknown) => {
			if (isAPIError(error) && error.statusCode === 403) return null;
			throw error;
		});
	return session && { sub: session.user.id, email: session.user.email };
};
