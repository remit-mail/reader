import { request as httpRequest, type IncomingMessage } from "node:http";
import { buffer } from "node:stream/consumers";
import { api } from "@remit/backend/api";
import type { handlers } from "@remit/backend/handlers";
import type { UserIdentity } from "@remit/backend/serve";
import { logger } from "@remit/logger";

const EVENT_SAVES: readonly (keyof typeof handlers)[] = [
	"CalendarEventOperations_createCalendarEvent",
	"CalendarEventDetailOperations_updateCalendarEvent",
	"CalendarEventDetailOperations_deleteCalendarEvent",
];

export type SaveEvent = (
	request: Request,
	person: UserIdentity,
	correlationId: string,
) => Promise<Response>;

/** Whether a request makes, changes or deletes an event, which only the backend does. */
export const isEventSave = (request: Request): boolean => {
	const { pathname } = new URL(request.url);
	const operation = api.matchOperation({
		method: request.method,
		path: pathname,
		headers: {},
	});
	return EVENT_SAVES.some((id) => id === operation?.operationId);
};

/**
 * Hands a request on to the backend once, and gives back what it says.
 *
 * It is `node:http` with a connection of its own because `fetch` can send the
 * same request again by itself, after a redirect or a 421.
 */
export const createEventSaver =
	(
		backendOrigin: string,
		tokenFor: (person: UserIdentity) => Promise<string>,
	): SaveEvent =>
	async (request, person, correlationId) => {
		const { pathname, search } = new URL(request.url);
		const ifMatch = request.headers.get("if-match");
		const body = Buffer.from(await request.arrayBuffer());
		const sent = httpRequest(backendOrigin, {
			agent: false,
			method: request.method,
			path: `${pathname}${search}`,
			headers: {
				authorization: `Bearer ${await tokenFor(person)}`,
				"content-type": "application/json",
				...(ifMatch === null ? {} : { "if-match": ifMatch }),
			},
		});
		let isConnected = false;
		sent.on("socket", (socket) =>
			socket.once("connect", () => {
				isConnected = true;
			}),
		);
		const failure = (status: number, message: string): Response =>
			Response.json(
				{ code: "internal_error", message },
				{ status, headers: { "x-correlation-id": correlationId } },
			);

		return new Promise<IncomingMessage>((resolve, reject) => {
			sent.on("response", resolve).on("error", reject).end(body);
		})
			.then(async (answer) => {
				const text = await buffer(answer);
				// The person's own token was fine, so theirs is not the sign-in to renew.
				if (answer.statusCode === 401) {
					logger.error("The backend refused the token of the MCP server");
					return failure(
						500,
						"The backend of remit refused the request. Nothing was saved.",
					);
				}
				const headers = new Headers();
				for (const name of ["content-type", "x-correlation-id"]) {
					const value = answer.headers[name];
					if (typeof value === "string") headers.set(name, value);
				}
				return new Response(new Uint8Array(text), {
					status: answer.statusCode,
					headers,
				});
			})
			.catch((error: unknown) => {
				logger.error({ error, isConnected }, "The backend did not answer");
				if (!isConnected) {
					return failure(
						503,
						"The backend of remit can't be reached. Nothing was saved.",
					);
				}
				return failure(
					502,
					"The connection to the backend of remit broke before it answered. The event may have been saved, so look at it before you try again.",
				);
			});
	};
