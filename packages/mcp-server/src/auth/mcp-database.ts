import {
	asyncBatch,
	type BatchingDatabase,
	syncBatch,
	type WriteBatch,
} from "@remit/drizzle-service/batch";
import * as mcpTables from "@remit/drizzle-service/schema-sets/mcp";
import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { SQLiteAsyncDatabase, SQLiteTable } from "drizzle-orm/sqlite-core";

export interface McpUserTables {
	user: SQLiteTable;
	account: SQLiteTable;
}

export type McpSqliteDatabase = SQLiteAsyncDatabase<"async" | "sync", unknown>;

export interface McpDatabase {
	adapter: BetterAuthOptions["database"];
	db: McpSqliteDatabase;
	batch: WriteBatch;
}

// D1 has `batch` and no interactive transaction; node:sqlite is the reverse.
const hasBatch = (db: object): db is BatchingDatabase => "batch" in db;

export const mcpDatabase = (
	db: McpSqliteDatabase,
	tables: McpUserTables,
): McpDatabase => ({
	adapter: drizzleAdapter(db, {
		provider: "sqlite",
		schema: { ...mcpTables, user: tables.user, account: tables.account },
	}),
	db,
	batch: hasBatch(db)
		? asyncBatch(db)
		: syncBatch(
				(work) =>
					(db as SQLiteAsyncDatabase<"sync", unknown>).transaction(
						() => ({ value: work() }),
						{
							behavior: "immediate",
						},
					).value,
			),
});
