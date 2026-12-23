import { logger } from "@remit/logger";
import type { APIGatewayProxyResult } from "aws-lambda";

import type { Context as OpenAPIContext } from "openapi-backend";
import type { ApiConfig } from "./config/api-config.js";

const RAW_API_RESPONSE: unique symbol = Symbol("remit.rawApiResponse");

/**
 * A response the caller reads by something other than its JSON body — an
 * iCalendar feed, an OAuth redirect's Location, and whatever later joins them.
 *
 * Every other handler returns a plain object and lets this module decide the
 * status, the content type and the serialization. That is the right default and
 * stays the default; a handler that has to own its own media type or headers
 * says so with `rawApiResponse` rather than by returning a shape this one has
 * to guess at.
 * `dispatch` still adds the envelope headers, so a raw response is not a way
 * around them.
 */
export interface RawApiResponse {
	statusCode: number;
	headers: Record<string, string>;
	body: string;
}

type MarkedRawApiResponse = RawApiResponse & {
	readonly [RAW_API_RESPONSE]: true;
};

export const rawApiResponse = (
	response: RawApiResponse,
): MarkedRawApiResponse =>
	Object.assign(response, { [RAW_API_RESPONSE]: true as const });

const isRawApiResponse = (
	body: Record<string, unknown>,
): body is MarkedRawApiResponse & Record<string, unknown> =>
	RAW_API_RESPONSE in body;

/**
 * The headers every response carries whatever its body is: the CORS grant the
 * browser needs, and the id the request's log lines are already tagged with.
 * Returning that id is what makes a bug report's "correlation id" resolve to a
 * server-side line; the browser can only read a non-safelisted header when it
 * is exposed.
 */
export interface EnvelopeInput {
	origin: string | undefined;
	allowedOrigins: readonly string[];
	correlationId: string;
}

export const resolveAllowedOrigin = (
	origin: string | undefined,
	allowed: readonly string[],
): string => {
	if (allowed.length === 0) return "*";
	if (origin && allowed.includes(origin)) return origin;
	return allowed[0];
};

export const envelopeHeaders = ({
	origin,
	allowedOrigins,
	correlationId,
}: EnvelopeInput): Record<string, string> => {
	const allowOrigin = resolveAllowedOrigin(origin, allowedOrigins);

	const headers: Record<string, string> = {
		"Access-Control-Allow-Origin": allowOrigin,
		"Access-Control-Allow-Headers":
			"Authorization,Content-Type,X-Remit-Step-Up",
		"Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
		Vary: "Origin",
	};

	if (allowOrigin !== "*") {
		headers["Access-Control-Allow-Credentials"] = "true";
	}

	headers["x-correlation-id"] = correlationId;
	headers["Access-Control-Expose-Headers"] = "x-correlation-id";

	return headers;
};

export const formatResponse = (
	body: Record<string, unknown>,
	statusCode = 200,
): APIGatewayProxyResult => {
	const isEnvelope = typeof body.statusCode === "number";
	if (typeof body.statusCode === "number") {
		statusCode = body.statusCode;
	}

	if (isRawApiResponse(body)) {
		logger.debug({ statusCode: body.statusCode }, "response");
		return {
			statusCode: body.statusCode,
			headers: body.headers,
			body: body.body,
		};
	}

	// Only an answer that names its status wraps its body. A plain resource may
	// have a field called `body` of its own, as a message description does.
	if (isEnvelope && body.body && typeof body.body === "object") {
		body = body.body as Record<string, unknown>;
	}

	logger.debug({ statusCode }, "response");

	return {
		statusCode: statusCode,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
};

export const postResponseHandler = (
	context: OpenAPIContext,
	scope: { config: ApiConfig },
) => {
	const { api, response, operation } = context;

	if (response.statusCode) return formatResponse(response, response.statusCode);

	if (scope.config.responseValidation === "Skip")
		return formatResponse(response, 200);

	const { valid, errors } = api.validateResponse(response, operation);

	if (valid) return formatResponse(response, 200);

	const { operationId } = operation;

	const errorDetails: Record<string, unknown> = {
		errors,
		operationId,
		responseKeys: Object.keys(response),
	};

	errors?.forEach((error) => {
		if (error.instancePath) {
			const pathParts = error.instancePath.split("/").filter(Boolean);
			let value = response;
			for (const part of pathParts) {
				value = value?.[part];
			}
			errorDetails[`problematicValue_${error.instancePath}`] = {
				path: error.instancePath,
				value: JSON.stringify(value).substring(0, 500),
				error: error.message,
			};
		}
	});

	logger.error(errorDetails, "Response validation failed");

	return formatResponse(response, 200);
};
