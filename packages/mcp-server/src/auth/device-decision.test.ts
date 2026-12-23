import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	mcp_account,
	mcp_device_code,
	mcp_oauth_client,
	mcp_oauth_consent,
	mcp_user,
} from "@remit/drizzle-service/schema-sets/mcp";
import { openD1TestStore } from "@remit/drizzle-service/test-d1";
import { createShippedSqliteDb } from "@remit/drizzle-service/test-sqlite";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { approveDevice, denyDevice } from "./device-decision.js";
import { type McpSqliteDatabase, mcpDatabase } from "./mcp-database.js";

const MCP_MIGRATIONS = fileURLToPath(
	new URL("../../../../deploy/vps/migrations-sqlite/mcp", import.meta.url),
);

const withMcpTables = async (db: McpSqliteDatabase) => {
	const migrations = readMigrationFiles({ migrationsFolder: MCP_MIGRATIONS });
	for (const statement of migrations.flatMap((migration) => migration.sql))
		if (statement.trim()) await db.run(sql.raw(statement));
	return db;
};

const openMemory = async () => {
	const handle = createShippedSqliteDb();
	return { db: await withMcpTables(handle.db), close: () => handle.close() };
};

const openD1 = async () => {
	const { store, close } = await openD1TestStore("app");
	return { db: await withMcpTables(store.db as McpSqliteDatabase), close };
};

const APPROVAL = {
	codeId: "code",
	userId: "person",
	clientId: "client",
	consentId: "consent",
	scopes: ["mail:read", "account"],
	resources: ["https://mcp.remit.test/mcp"],
};

for (const [name, open] of [
	["node:sqlite", openMemory],
	["D1", openD1],
] as const) {
	describe(`device decisions on ${name}`, async () => {
		const { db, close } = await open();
		const database = mcpDatabase(db, { user: mcp_user, account: mcp_account });
		after(close);

		const seed = async (
			code: Partial<typeof mcp_device_code.$inferInsert> = {},
			owner: string | null = null,
		) => {
			await db.delete(mcp_oauth_client);
			await db.delete(mcp_device_code);
			await db.insert(mcp_oauth_client).values({
				id: "client",
				clientId: "client",
				redirectUris: [],
				userId: owner,
			});
			await db.insert(mcp_device_code).values({
				id: "code",
				deviceCode: "device-code",
				userCode: "USERCODE",
				userId: "person",
				status: "pending",
				expiresAt: new Date(Date.now() + 60_000),
				oauthClientId: "client",
				...code,
			});
		};
		const stored = async () => ({
			owner: (await db.select().from(mcp_oauth_client))[0]?.userId,
			status: (await db.select().from(mcp_device_code))[0]?.status,
			consents: (await db.select().from(mcp_oauth_consent)).map(
				({ userId, scopes, resources }) => ({ userId, scopes, resources }),
			),
		});
		const { userId, scopes, resources } = APPROVAL;
		const consents = [{ userId, scopes, resources }];

		it("approves with the owner and the consent, once", async () => {
			await seed();
			assert.equal(await approveDevice(database, APPROVAL), true);
			const approved = { owner: "person", status: "approved", consents };
			assert.deepEqual(await stored(), approved);
			const again = { ...APPROVAL, consentId: "second" };
			assert.equal(await approveDevice(database, again), false);
			assert.equal(await denyDevice(database, APPROVAL), false);
			assert.deepEqual(await stored(), approved);
		});

		it("keeps the one consent of a client that asks again", async () => {
			await seed();
			await approveDevice(database, APPROVAL);
			await db.update(mcp_device_code).set({ status: "pending" });
			const again = { ...APPROVAL, consentId: "second" };
			assert.equal(await approveDevice(database, again), true);
			assert.deepEqual((await stored()).consents, consents);
		});

		it("writes nothing for a code that is not open to this person", async () => {
			for (const [code, owner] of [
				[{ userId: null }, null],
				[{ userId: "other" }, null],
				[{ expiresAt: new Date(Date.now() - 1) }, null],
				[{ status: "denied" }, null],
				[{}, "other"],
			] as const) {
				await seed(code, owner);
				const before = await stored();
				assert.equal(await approveDevice(database, APPROVAL), false);
				assert.deepEqual(await stored(), before);
				assert.deepEqual(before.consents, []);
			}
		});

		it("denies only a code that is open to this person", async () => {
			await seed({ userId: "other" });
			assert.equal(await denyDevice(database, APPROVAL), false);
			await seed();
			assert.equal(await denyDevice(database, APPROVAL), true);
			assert.deepEqual(await stored(), {
				owner: null,
				status: "denied",
				consents: [],
			});
		});
	});
}
