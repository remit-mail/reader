import {
	type Client,
	createClient,
} from "@remit/api-http-client/client/index.js";
import type { PeopleDirectory } from "@remit/auth-service/people";
import type { RemitClient } from "@remit/backend/create-remit-client";
import { handlers, publicHandlers } from "@remit/backend/handlers";
import type { ApiConfig } from "@remit/backend/serve";
import { serveApi } from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";

const api = serveApi({ handlers, publicHandlers });

export interface OperatorApiHost {
	config: ApiConfig;
	client: () => Promise<RemitClient>;
	peopleDirectory: () => Promise<PeopleDirectory | null>;
}

export const createOperatorClient = (
	origin: string,
	host: OperatorApiHost,
	userId: string,
): Client =>
	createClient({
		baseUrl: origin,
		fetch: (request, init) =>
			api.handleFetch(
				request instanceof Request ? request : new Request(request, init),
				{
					...host,
					identity: async () => ({
						kind: "user",
						accountConfigId: deriveAccountConfigId(userId),
						sub: userId,
						email: `${userId}@subject.invalid`,
					}),
					operator: async () => true,
					connectedApps: async () => null,
				},
				"mcp-operator",
			),
	});
