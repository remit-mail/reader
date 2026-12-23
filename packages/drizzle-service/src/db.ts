import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";
import type { WriteBatch } from "./batch.js";
import type { SqliteLimits } from "./bound-parameters.js";

/**
 * A synchronous SQLite handle: node:sqlite, or a Cloudflare Durable
 * Object's `durable-sqlite`. Only `syncBatch` and the node:sqlite
 * composition name it; a repository never does.
 */
export type Db = SQLiteAsyncDatabase<"sync", unknown>;

/**
 * The handle a repository runs on: any SQLite driver, synchronous or not
 * (node:sqlite, Durable Object storage, D1, libsql). It has no
 * `transaction` and no `batch`, so a repository writes a set through the
 * injected `WriteBatch` and cannot open an interactive transaction (C5).
 */
export type RepositoryDb = Omit<
	SQLiteAsyncDatabase<"sync" | "async", unknown>,
	"transaction" | "batch"
>;

export interface SqliteStore<_TSchema extends Record<string, unknown>>
	extends SqliteLimits {
	db: RepositoryDb;
	batch: WriteBatch;
	/** On a search store that shares no database with the mail: a handle that reads both, the index as `search`. */
	joined?: RepositoryDb;
}
