import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { Db } from "@remit/drizzle-service/sqlite";
import { createShippedSqliteFiles } from "@remit/drizzle-service/test-sqlite";
import { buildDataPortsFromEnv } from "./data-ports.js";

it("has every outbox write on disk before it goes on, so a claim survives a power cut", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "smtp-data-ports-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	createShippedSqliteFiles(directory);

	const { outboxMessage } = await buildDataPortsFromEnv();
	const { db } = outboxMessage as unknown as { db: Db };

	const FULL = 2;
	assert.deepEqual(await db.get("PRAGMA synchronous"), { synchronous: FULL });
});
