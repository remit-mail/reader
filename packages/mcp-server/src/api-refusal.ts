import type { ApiError } from "@remit/api-http-client";
import type { Client } from "@remit/api-http-client/client/index.js";

const isApiError = (body: unknown): body is ApiError =>
	typeof body === "object" &&
	body !== null &&
	"code" in body &&
	typeof body.code === "string" &&
	"message" in body &&
	typeof body.message === "string";

const toError = (body: unknown, response: Response | undefined): Error => {
	if (body instanceof Error) return body;
	if (isApiError(body)) return new Error(`${body.code}: ${body.message}`);
	return new Error(`The API answered ${response?.status} without a reason.`);
};

/** The MCP SDK turns a thrown response body into a string. */
export const withReadableRefusals = (client: Client): Client => {
	const { error } = client.interceptors;
	if (!error.exists(toError)) error.use(toError);
	return client;
};
