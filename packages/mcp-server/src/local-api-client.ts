import { createClient } from "@remit/api-http-client/client/index.js";
import type { RemitClient } from "@remit/backend/create-remit-client";
import { handlers, publicHandlers } from "@remit/backend/handlers";
import { type ApiConfig, serveApi } from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { ServeApiRequest } from "./api-door.js";
import type { CalendarClient } from "./calendar-tools.js";

const api = serveApi({ handlers, publicHandlers });

const hostOf = (
	config: ApiConfig,
	client: RemitClient,
	userId: string,
): Parameters<typeof api.handleFetch>[1] => ({
	config,
	client: async () => client,
	identity: async () => ({
		kind: "user",
		accountConfigId: deriveAccountConfigId(userId),
		sub: userId,
		email: `${userId}@subject.invalid`,
	}),
	operator: async () => false,
	peopleDirectory: async () => null,
});

export const createCalendarClient = (
	origin: string,
	config: ApiConfig,
	client: RemitClient,
	userId: string,
): CalendarClient =>
	createClient({
		baseUrl: origin,
		fetch: (request, init) =>
			api.handleFetch(
				request instanceof Request ? request : new Request(request, init),
				hostOf(config, client, userId),
				"mcp-calendar",
			),
	});

export const createLocalApi =
	(config: ApiConfig, client: RemitClient): ServeApiRequest =>
	(request, { userId }, correlationId) =>
		api.handleFetch(request, hostOf(config, client, userId), correlationId);
