import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
	type ConnectedApps,
	createConnectedApps,
} from "@remit/auth-service/connected-apps";
import {
	mcp_oauth_client,
	mcp_oauth_consent,
} from "@remit/drizzle-service/schema-sets/mcp";
import {
	applyMigrationSet,
	createShippedSqliteDb,
} from "@remit/drizzle-service/test-sqlite";
import { testApiConfig } from "../config/test-config.js";
import { serveApi } from "../serve.js";
import type { RemitClient } from "../service/data-client.js";
import { ConnectedAppOperations } from "./connected-apps.js";

const api = serveApi({ handlers: ConnectedAppOperations, publicHandlers: {} });

const call = (
	person: string,
	method: string,
	path: string,
	connectedApps: ConnectedApps | null,
) =>
	api.handleFetch(
		new Request(`https://reader.test/connected-apps${path}`, { method }),
		{
			config: testApiConfig(),
			client: async () => ({}) as RemitClient,
			identity: async () => ({
				kind: "user",
				accountConfigId: `config-${person}`,
				sub: person,
				email: `${person}@remit.test`,
			}),
			operator: async () => false,
			peopleDirectory: async () => null,
			connectedApps: async () => connectedApps,
		},
		"connected-apps-test",
	);

describe("the connected apps of the signed-in person", () => {
	const handle = createShippedSqliteDb();
	applyMigrationSet(handle, "mcp");
	after(() => handle.close());

	it("lists and disconnects the caller's own", async () => {
		const { db } = handle;
		await db.insert(mcp_oauth_client).values({
			id: "assistant",
			clientId: "assistant",
			name: "Assistant",
			redirectUris: [],
		});
		await db.insert(mcp_oauth_consent).values([
			{
				id: "ann",
				userId: "ann",
				clientId: "assistant",
				scopes: ["mail:read"],
				createdAt: new Date(1000),
			},
			{
				id: "bob",
				userId: "bob",
				clientId: "assistant",
				scopes: ["mail:send"],
				createdAt: new Date(2000),
			},
		]);
		const connectedApps = createConnectedApps(db);
		const listOf = async (person: string) => {
			const listed = await call(person, "GET", "", connectedApps);
			assert.equal(listed.status, 200);
			return listed.json();
		};
		const app = { clientId: "assistant", name: "Assistant" };
		const ofBob = {
			items: [
				{
					...app,
					permissions: [
						{ scope: "mail:send", description: "Compose and send mail" },
					],
					connectedAt: 2000,
				},
			],
		};

		assert.deepEqual(await listOf("ann"), {
			items: [
				{
					...app,
					permissions: [
						{
							scope: "mail:read",
							description: "Read your mail, drafts and outbox",
						},
					],
					connectedAt: 1000,
				},
			],
		});
		assert.deepEqual(await listOf("bob"), ofBob);

		const disconnected = await call(
			"ann",
			"DELETE",
			"/assistant",
			connectedApps,
		);
		assert.equal(disconnected.status, 204);
		assert.deepEqual(await listOf("ann"), { items: [] });
		assert.deepEqual(await listOf("bob"), ofBob);
	});

	it("answers 404 on a host without the connector", async () => {
		assert.equal((await call("ann", "GET", "", null)).status, 404);
		assert.equal((await call("ann", "DELETE", "/assistant", null)).status, 404);
	});
});
