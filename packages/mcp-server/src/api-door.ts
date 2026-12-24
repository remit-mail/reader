import { extractBearerToken } from "@remit/auth-service/verifier";
import { api } from "@remit/backend/api";
import { base36uuid } from "@remit/data-ports/id";
import { logger, withLogContext } from "@remit/logger";
import {
	API_PATH,
	apiResource,
	PROTECTED_RESOURCE_METADATA_PATH,
} from "./auth/authorization-server.js";
import type { TokenVerifier } from "./auth/token-verifier.js";
import type { McpPrincipal, McpRequestHandler } from "./server.js";

/** Runs an operation the door let through, at the path the contract gives it. */
export type ServeApiRequest = (
	request: Request,
	principal: McpPrincipal,
	correlationId: string,
) => Promise<Response>;

export interface ApiDoorConfig {
	origin: string;
	verifier: TokenVerifier;
	serveApi: ServeApiRequest;
}

export const isApiDoorPath = (pathname: string): boolean =>
	pathname === API_PATH || pathname.startsWith(`${API_PATH}/`);

// The contract's `ApiError`, in the content type it declares for every error.
const refusal = (
	status: number,
	code: string,
	message: string,
	details?: Record<string, string>,
	headers?: Record<string, string>,
): Response => Response.json({ code, message, details }, { status, headers });

const unauthorized = (
	origin: string,
	message: string,
	error: string,
): Response =>
	refusal(401, "unauthorized", message, undefined, {
		"www-authenticate": `Bearer resource_metadata="${origin}${PROTECTED_RESOURCE_METADATA_PATH}${API_PATH}"${error}`,
	});

/** Why these permissions don't open the operation, or nothing when they do. */
const refusalOf = (
	operation: object,
	granted: readonly string[],
): Response | undefined => {
	const marks: Record<string, unknown> = { ...operation };
	const notTool = marks["x-remit-not-tool"];
	if (typeof notTool === "string") return refusal(403, "forbidden", notTool);
	const needed = marks["x-remit-scope"];
	if (typeof needed !== "string") {
		return refusal(
			403,
			"forbidden",
			"The contract names no permission for it.",
		);
	}
	const missing = needed.split(" ").filter((scope) => !granted.includes(scope));
	if (missing.length === 0) return undefined;
	const scope = missing.join(" ");
	return refusal(
		403,
		"forbidden",
		`This sign-in lacks the permission ${scope}.`,
		{ scope },
	);
};

/** What the body has for a field, or false. A body that can't be read has it on. */
const fieldOf = (request: Request, field: string): Promise<unknown> =>
	request
		.clone()
		.json()
		.then(
			(body) => body?.[field] ?? false,
			() => true,
		);

/**
 * Refuses a request with a field the contract keeps from tokens. The app makes
 * and mails something in one request; a program does that in two. Some fields
 * are an answer that only the person can give.
 */
const excessOf = async (
	operation: object,
	request: Request,
): Promise<Response | undefined> => {
	const marks: Record<string, unknown> = { ...operation };
	const refused = {
		...Object(marks["x-remit-token-refused-with"]),
		...Object(marks["x-remit-person-only"]),
	};
	for (const [field, reason] of Object.entries<string>(refused)) {
		const value = await fieldOf(request, field);
		const isEmpty = Array.isArray(value) && value.length === 0;
		if (value !== false && !isEmpty) {
			return refusal(400, "invalid_request", reason);
		}
	}
	return undefined;
};

/**
 * Refuses a request without a parameter the contract marks for tokens, always or
 * only with a field of the body. The API lets an older app leave out the
 * `confirmation` that says what to erase.
 */
const incompleteOf = async (
	operation: ReturnType<typeof api.matchOperation>,
	request: Request,
): Promise<Response | undefined> => {
	const query = new URL(request.url).searchParams;
	for (const parameter of operation?.parameters ?? []) {
		const marks: Record<string, unknown> = { ...parameter };
		const given = marks.in === "header" ? request.headers : query;
		if (given.get(String(marks.name))) continue;
		const field = marks["x-remit-token-required-with"];
		const isRequired =
			marks["x-remit-token-required"] === true ||
			(typeof field === "string" && (await fieldOf(request, field)) !== false);
		if (!isRequired) continue;
		return refusal(
			400,
			"invalid_request",
			`Invalid request: ${marks.name} is required.`,
		);
	}
	return undefined;
};

/**
 * Fills in what the contract has a token say when the request leaves it out. The
 * API lets an older app leave out whether a mail that may have arrived goes again.
 */
const addTokenDefaults = (
	operation: ReturnType<typeof api.matchOperation>,
	query: URLSearchParams,
): void => {
	for (const parameter of operation?.parameters ?? []) {
		const marks: Record<string, unknown> = { ...parameter };
		const name = String(marks.name);
		if ("x-remit-token-default" in marks && !query.has(name)) {
			query.set(name, String(marks["x-remit-token-default"]));
		}
	}
};

export const createApiDoor = ({
	origin,
	verifier,
	serveApi,
}: ApiDoorConfig): McpRequestHandler => {
	const answer = async (
		request: Request,
		correlationId: string,
	): Promise<Response> => {
		const bearer = extractBearerToken(
			request.headers.get("authorization") ?? undefined,
		);
		if (!bearer) return unauthorized(origin, "Sign in first.", "");
		const verification = await verifier.verify(bearer, apiResource(origin));
		if (!verification.ok) {
			return unauthorized(
				origin,
				verification.description,
				', error="invalid_token"',
			);
		}
		const { principal } = verification;
		const url = new URL(request.url);
		url.pathname = url.pathname.slice(API_PATH.length);
		// The router that runs the request, so both read the path the same way.
		const operation = api.matchOperation({
			method: request.method,
			path: url.pathname,
			headers: {},
		});
		if (!operation) return refusal(404, "not_found", "Not found");
		addTokenDefaults(operation, url.searchParams);
		// Copied first: the request of the Node server is a stand-in, which
		// can't be the second argument.
		const forwarded = new Request(url, new Request(request));
		return (
			refusalOf(operation, principal.scopes) ??
			(await incompleteOf(operation, forwarded)) ??
			(await excessOf(operation, forwarded)) ??
			serveApi(forwarded, principal, correlationId)
		);
	};

	return (request) => {
		const correlationId = base36uuid();
		return withLogContext({ correlationId }, () =>
			answer(request, correlationId).catch((error: unknown) => {
				logger.error({ error }, "The token door failed");
				return refusal(
					500,
					"internal_error",
					"Internal server error",
					undefined,
					{ "x-correlation-id": correlationId },
				);
			}),
		);
	};
};
