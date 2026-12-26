import {
	type Client,
	createClient,
} from "@remit/api-http-client/client/index.js";
import type { RemitClient } from "@remit/backend/create-remit-client";
import { handlers, publicHandlers } from "@remit/backend/handlers";
import {
	type ApiConfig,
	serveApi,
	type UserIdentity,
} from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { ServeApiRequest } from "./api-door.js";
import { isEventSave, type SaveEvent } from "./event-saves.js";

const api = serveApi({ handlers, publicHandlers });

const personOf = (userId: string): UserIdentity => ({
	kind: "user",
	accountConfigId: deriveAccountConfigId(userId),
	sub: userId,
	email: `${userId}@subject.invalid`,
});

/** Runs a request here, except one that saves an event: `saveEvent` does those. */
export const createLocalApi =
	(
		config: ApiConfig,
		client: RemitClient,
		saveEvent: SaveEvent,
	): ServeApiRequest =>
	async (request, { userId }, correlationId) => {
		const person = personOf(userId);
		if (isEventSave(request)) return saveEvent(request, person, correlationId);
		return api.handleFetch(
			request,
			{
				config,
				client: async () => client,
				identity: async () => person,
				operator: async () => false,
				peopleDirectory: async () => null,
			},
			correlationId,
		);
	};

export const createApiClient = (
	origin: string,
	serveLocalApi: ServeApiRequest,
	userId: string,
): Client =>
	createClient({
		baseUrl: origin,
		fetch: (request, init) =>
			serveLocalApi(
				request instanceof Request ? request : new Request(request, init),
				{ userId, scopes: [] },
				"mcp",
			),
	});
