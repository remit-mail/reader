import { existsSync } from "node:fs";
import {
	DatabaseSync,
	type SQLOutputValue,
	type StatementSync,
} from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { Logger } from "drizzle-orm/logger";
import type { MigrationConfig } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import type { Db } from "./db.js";

export type { Db } from "./db.js";

export type SqliteMode = "create" | "open" | "readonly";

export type SqliteSynchronous = "OFF" | "NORMAL" | "FULL";

export interface OpenSqliteOptions {
	filename: string;
	mode: SqliteMode;
	synchronous?: SqliteSynchronous;
	logger?: Logger;
}

export type SqliteValue = null | number | bigint | string | Uint8Array;

export interface SqliteStatement {
	all(...params: SqliteValue[]): unknown[];
	get(...params: SqliteValue[]): unknown;
	run(...params: SqliteValue[]): { changes: number };
	iterate(...params: SqliteValue[]): IterableIterator<unknown>;
}

export interface SqliteConnection {
	prepare(source: string): SqliteStatement;
}

export interface SqliteHandle {
	db: Db;
	sqlite: SqliteConnection;
	exec(sql: string): void;
	immediate<T>(work: () => T): T;
	close(): void;
}

const drivers = new WeakMap<object, DatabaseSync>();

const plain = (
	row: Record<string, SQLOutputValue> | undefined,
): Record<string, SQLOutputValue> | undefined => (row ? { ...row } : row);

function* plainRows(
	rows: Iterator<Record<string, SQLOutputValue>>,
): IterableIterator<unknown> {
	for (let next = rows.next(); !next.done; next = rows.next()) {
		yield { ...next.value };
	}
}

const statement = (prepared: StatementSync): SqliteStatement => ({
	all: (...params) => prepared.all(...params).map((row) => ({ ...row })),
	get: (...params) => plain(prepared.get(...params)),
	run: (...params) => ({
		changes: Number(prepared.run(...params).changes),
	}),
	iterate: (...params) => plainRows(prepared.iterate(...params)),
});

// Cloudflare's SQLite refuses a LIKE or GLOB pattern over 50 bytes (reader#1705).
const CLOUDFLARE_LIKE_PATTERN_LENGTH = 50;

// A writable database runs in WAL mode, and every handle waits up to 5 s on a
// lock another connection holds, from the open on, so a second process
// switching the file to WAL at startup waits instead of failing busy. node:sqlite
// enforces foreign keys by default. node:sqlite has no fileMustExist, so a file
// opened rather than created is checked before the open would create it.
export function openSqlite(options: OpenSqliteOptions): SqliteHandle {
	if (options.mode !== "create" && !existsSync(options.filename)) {
		throw new Error(`SQLite database ${options.filename} does not exist`);
	}
	const sqlite = new DatabaseSync(options.filename, {
		readOnly: options.mode === "readonly",
		timeout: 5000,
	});
	sqlite.limits.likePatternLength = CLOUDFLARE_LIKE_PATTERN_LENGTH;
	if (options.mode !== "readonly") sqlite.exec("PRAGMA journal_mode = WAL");
	sqlite.exec(`PRAGMA synchronous = ${options.synchronous ?? "NORMAL"}`);

	const db = drizzle({ client: sqlite, logger: options.logger });
	const handle: SqliteHandle = {
		db,
		sqlite: { prepare: (source) => statement(sqlite.prepare(source)) },
		exec: (sql) => {
			sqlite.exec(sql);
		},
		immediate: (work) =>
			db.transaction(() => ({ value: work() }), { behavior: "immediate" })
				.value,
		close: () => {
			sqlite.close();
		},
	};
	drivers.set(handle, sqlite);
	return handle;
}

/**
 * Let a mail database read the search index of another file, for a statement
 * that joins the two. It is read-only, because a transaction on the mail
 * database would lock a writable one with it. The view goes before a table of the
 * same name, which a mail file that once held the index still has.
 */
export function attachSearchIndex(mail: SqliteHandle, filename: string): void {
	mail.sqlite
		.prepare("ATTACH ? AS search")
		.run(`${pathToFileURL(filename).href}?mode=ro`);
	mail.exec(
		"CREATE TEMP VIEW thread_message_fts AS SELECT rowid, *, thread_message_fts FROM search.thread_message_fts",
	);
}

export function openMemorySqlite(logger?: Logger): SqliteHandle {
	return openSqlite({
		filename: ":memory:",
		mode: "create",
		synchronous: "OFF",
		...(logger && { logger }),
	});
}

export function migrateSqlite(
	handle: SqliteHandle,
	config: MigrationConfig,
): void {
	const sqlite = drivers.get(handle);
	if (!sqlite) throw new Error("migrateSqlite takes a handle from openSqlite");
	migrate(drizzle({ client: sqlite }), config);
}
