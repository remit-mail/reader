import type { SessionPerson } from "@remit/auth-service";
import {
	createJwtVerifier,
	extractBearerToken,
	type JwtVerifier,
	resolveVerifierConfig,
} from "@remit/auth-service/verifier";
import { ForbiddenError } from "@remit/data-ports/errors";
import { logger } from "@remit/logger";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { getIdentityFromEvent, userFromClaims } from "./auth.js";
import type { HandlerIdentity } from "./types.js";

let verifier: JwtVerifier | null = null;

const getVerifier = (): JwtVerifier => {
	if (!verifier) verifier = createJwtVerifier(resolveVerifierConfig());
	return verifier;
};

/** Test-only override for the memoized verifier. Pass null to reset. */
export const _setVerifierForTest = (v: JwtVerifier | null): void => {
	verifier = v;
};

const readHeader = (
	headers: APIGatewayProxyEvent["headers"],
	name: string,
): string | undefined => {
	for (const [key, value] of Object.entries(headers ?? {})) {
		if (key.toLowerCase() === name && typeof value === "string") return value;
	}
	return undefined;
};

const READS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

export type FindSessionPerson = (
	headers: Headers,
) => Promise<SessionPerson | null>;

export interface SelfHost {
	localIdentity: HandlerIdentity;
	publicOrigin: string;
	sessionPerson: FindSessionPerson;
}

/**
 * The person of the session cookie. A browser sends the cookie along whichever
 * page asks, so a write also has to come from a page of the app itself.
 */
const identityFromSession = async (
	event: APIGatewayProxyEvent,
	{ localIdentity, publicOrigin, sessionPerson }: SelfHost,
): Promise<HandlerIdentity> => {
	const cookie = readHeader(event.headers, "cookie");
	const person = cookie && (await sessionPerson(new Headers({ cookie })));
	if (!person) return localIdentity;
	if (
		!READS.has(event.httpMethod) &&
		readHeader(event.headers, "origin") !== new URL(publicOrigin).origin
	) {
		throw new ForbiddenError("A change must come from the address of the app.");
	}
	return userFromClaims(person.sub, person.email, person.expiresAt);
};

/**
 * The caller of a self-host request, from a better-auth RS256 JWT or else from
 * the session cookie.
 *
 * Claims that come with the event are trusted as they stand. A token that fails
 * verification is an anonymous caller, so the operation table answers 401. With
 * neither a token nor a session the local bypass, when one is configured, is the
 * caller. Only an operation that needs a caller resolves this, so a public route
 * never does.
 */
export const identityFromSelfHostRequest = async (
	event: APIGatewayProxyEvent,
	host: SelfHost,
): Promise<HandlerIdentity> => {
	const existingSub = event.requestContext?.authorizer?.claims?.sub;
	if (typeof existingSub === "string" && existingSub.length > 0) {
		return getIdentityFromEvent(event, host.localIdentity);
	}

	const token = extractBearerToken(readHeader(event.headers, "authorization"));
	if (!token) return identityFromSession(event, host);

	const claims = await getVerifier()(token).catch((err: unknown) => {
		logger.warn(
			{ err: err instanceof Error ? err.message : String(err) },
			"better-auth JWT verification failed",
		);
		return null;
	});
	if (!claims) return { kind: "anonymous" };
	return userFromClaims(claims.sub, claims.email);
};
