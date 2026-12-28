import { runWithAdapter } from "@better-auth/core/context";
import { isAPIError } from "better-auth/api";
import type { Auth } from "./auth.js";

/** A person as the claims of their token state them, and the end of their session. */
export interface SessionPerson {
	sub: string;
	email: string;
	/** In milliseconds. */
	expiresAt: number;
}

/**
 * The person whose session cookie is in these headers. It is null without a
 * session, for a person who is disabled, and while sign-in is turned off.
 *
 * This read doesn't prolong the session. better-auth prolongs the row and the
 * cookie together, and a caller of this function sends no cookie back: the row
 * alone would keep the next read of `/get-session` from sending one.
 *
 * The connector asks this inside a request of its own better-auth, and there
 * better-auth reads from the tables of that request unless it is told otherwise.
 */
export const personOfSession = async (
	auth: Auth,
	headers: Headers,
): Promise<SessionPerson | null> => {
	const { adapter } = await auth.$context;
	const session = await runWithAdapter(adapter, () =>
		auth.api.getSession({ headers, query: { disableRefresh: true } }),
	).catch((error: unknown) => {
		if (isAPIError(error) && error.statusCode === 403) return null;
		throw error;
	});
	return (
		session && {
			sub: session.user.id,
			email: session.user.email,
			expiresAt: session.session.expiresAt.getTime(),
		}
	);
};
