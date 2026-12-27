import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
	mcp_oauth_access_token,
	mcp_oauth_client,
	mcp_oauth_consent,
	mcp_oauth_refresh_token,
} from "@remit/drizzle-service/schema-sets/mcp";
import { openD1TestStore } from "@remit/drizzle-service/test-d1";
import {
	applyMigrationSet,
	createShippedSqliteDb,
} from "@remit/drizzle-service/test-sqlite";
import { createConnectedApps } from "./connected-apps.js";

const openMemory = async () => {
	const handle = createShippedSqliteDb();
	applyMigrationSet(handle, "mcp");
	return { db: handle.db, close: async () => handle.close() };
};

const openD1 = async () => {
	const { store, close } = await openD1TestStore("app", "mcp");
	return { db: store.db, close };
};

const READ = {
	scope: "mail:read",
	description: "Read your mail, drafts and outbox",
};
const SEND = { scope: "mail:send", description: "Compose and send mail" };

for (const [name, open] of [
	["node:sqlite", openMemory],
	["D1", openD1],
] as const) {
	describe(`connected apps on ${name}`, async () => {
		const { db, close } = await open();
		const apps = createConnectedApps(db);
		after(close);

		await db.insert(mcp_oauth_client).values(
			[
				{ clientId: "assistant", name: "Assistant" },
				{ clientId: "nameless", name: null },
			].map((client) => ({ id: client.clientId, redirectUris: [], ...client })),
		);
		const connect = async (
			userId: string,
			clientId: string,
			connectedAt: number,
			scopes: unknown,
		) => {
			const id = `${userId}-${clientId}-${connectedAt}`;
			const grant = { id, userId, clientId, scopes };
			const createdAt = new Date(connectedAt);
			await db.insert(mcp_oauth_consent).values({ ...grant, createdAt });
			await db.insert(mcp_oauth_access_token).values({ ...grant, token: id });
			await db.insert(mcp_oauth_refresh_token).values({ ...grant, token: id });
		};
		await connect("ann", "nameless", 3000, ["mail:read"]);
		await connect("ann", "assistant", 2000, ["mail:read", "mail:send"]);
		// The library hands over a list as text.
		await connect("ann", "assistant", 1000, '["mail:read"]');
		await connect("bob", "assistant", 1000, ["mail:read"]);

		const nameless = {
			clientId: "nameless",
			name: "nameless",
			permissions: [READ],
			connectedAt: 3000,
		};
		const revoked = async () => {
			const tokens = [
				...(await db.select().from(mcp_oauth_access_token)),
				...(await db.select().from(mcp_oauth_refresh_token)),
			];
			return tokens
				.filter((token) => token.revoked !== null)
				.map((token) => token.id)
				.sort();
		};

		it("lists each app of the person once, with all its permissions", async () => {
			assert.deepEqual(await apps.list("ann"), [
				{
					clientId: "assistant",
					name: "Assistant",
					permissions: [READ, SEND],
					connectedAt: 1000,
				},
				nameless,
			]);
			assert.deepEqual(await apps.list("nobody"), []);
		});

		it("disconnects one app of one person, also when it is already gone", async () => {
			const ofBob = await apps.list("bob");
			for (const _ of ["connected", "gone"]) {
				await apps.disconnect("ann", "assistant");
				assert.deepEqual(await apps.list("ann"), [nameless]);
			}
			assert.deepEqual(await apps.list("bob"), ofBob);
			assert.deepEqual(await revoked(), [
				"ann-assistant-1000",
				"ann-assistant-1000",
				"ann-assistant-2000",
				"ann-assistant-2000",
			]);
		});
	});
}
