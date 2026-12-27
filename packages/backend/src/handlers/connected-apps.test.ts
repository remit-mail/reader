import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConnectedApps } from "@remit/auth-service/connected-apps";
import { testApiConfig } from "../config/test-config.js";
import { serveApi } from "../serve.js";
import type { RemitClient } from "../service/data-client.js";
import { ConnectedAppOperations } from "./connected-apps.js";

const api = serveApi({ handlers: ConnectedAppOperations, publicHandlers: {} });

const APP = {
	clientId: "client-1",
	name: "Assistant",
	permissions: [{ scope: "mail:read", description: "Read your mail" }],
	connectedAt: 1000,
};

const call = (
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
				accountConfigId: "config-1",
				sub: "person-1",
				email: "person@remit.test",
			}),
			operator: async () => false,
			peopleDirectory: async () => null,
			connectedApps: async () => connectedApps,
		},
		"connected-apps-test",
	);

describe("the connected apps of the signed-in person", () => {
	it("lists and disconnects the caller's own", async () => {
		const asked: string[][] = [];
		const connectedApps: ConnectedApps = {
			list: async (userId) => {
				asked.push(["list", userId]);
				return [APP];
			},
			disconnect: async (userId, clientId) => {
				asked.push(["disconnect", userId, clientId]);
			},
		};
		const listed = await call("GET", "", connectedApps);
		assert.equal(listed.status, 200);
		assert.deepEqual(await listed.json(), { items: [APP] });
		const disconnected = await call("DELETE", "/client-1", connectedApps);
		assert.equal(disconnected.status, 204);
		assert.deepEqual(asked, [
			["list", "person-1"],
			["disconnect", "person-1", "client-1"],
		]);
	});

	it("answers 404 on a host without the connector", async () => {
		assert.equal((await call("GET", "", null)).status, 404);
		assert.equal((await call("DELETE", "/client-1", null)).status, 404);
	});
});
