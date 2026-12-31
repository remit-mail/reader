import { pathToFileURL } from "node:url";
import { syncBatch, type TransactionRunner } from "./batch.js";
import type { SqliteLimits } from "./bound-parameters.js";
import type { Db, SqliteStore } from "./db.js";
import type { OpenSqliteOptions, SqliteHandle } from "./sqlite.js";

// The three databases an instance runs on (#1420), each on the file its
// SQLITE_*_DB_PATH names; a self-host points all three at one remit.db. The app
// database holds what lives in the client: accounts, config, rules, settings
// and auth. The tenant mail database holds what lives on the IMAP server, plus
// the local rows that refer to it. The tenant search database holds the
// full-text index, rebuilt from the mail database, so it never commits together
// with it.
export interface SqliteDatabases {
	app: Db;
	mail: Db;
	search: Db;
	transactions: SqliteTransactions;
}

export interface SqliteTransactions {
	app: TransactionRunner;
	mail: TransactionRunner;
	search: TransactionRunner;
}

export interface SqliteStores {
	app: SqliteStore<Record<string, unknown>>;
	mail: SqliteStore<Record<string, unknown>>;
	search: SqliteStore<Record<string, unknown>>;
}

export const syncStore = (
	db: Db,
	limits: SqliteLimits,
	run: TransactionRunner,
): SqliteStore<Record<string, unknown>> => ({
	...limits,
	db,
	batch: syncBatch(run),
});

export const syncStores = (
	{ app, mail, search, transactions }: SqliteDatabases,
	limits: SqliteLimits,
): SqliteStores => ({
	app: syncStore(app, limits, transactions.app),
	mail: syncStore(mail, limits, transactions.mail),
	search: syncStore(search, limits, transactions.search),
});

export interface SqliteDatabasePaths {
	app: string;
	mail: string;
	search: string;
}

export const SQLITE_DATABASE_ENV = {
	app: "SQLITE_APP_DB_PATH",
	mail: "SQLITE_MAIL_DB_PATH",
	search: "SQLITE_SEARCH_DB_PATH",
} as const satisfies Record<keyof SqliteDatabasePaths, string>;

/**
 * Whether this process is configured for the SQLite composition. The app path
 * is the precondition every composition root checks before importing it.
 */
export const hasSqliteDatabaseEnv = (
	env: NodeJS.ProcessEnv = process.env,
): boolean => Boolean(env[SQLITE_DATABASE_ENV.app]);

export const sqliteDatabasePathsFromEnv = (
	env: NodeJS.ProcessEnv = process.env,
): SqliteDatabasePaths => {
	const read = (name: string): string => {
		const value = env[name];
		if (!value) throw new Error(`${name} is required`);
		return value;
	};
	return {
		app: read(SQLITE_DATABASE_ENV.app),
		mail: read(SQLITE_DATABASE_ENV.mail),
		search: read(SQLITE_DATABASE_ENV.search),
	};
};

/**
 * Lets the handle of an index with a file of its own read the mail, and never
 * write it. SQLite looks a table up in the handle's own file before an attached
 * one, and that file can be a former remit.db that still has the mail of then,
 * so a temporary view, which comes before both, leads to the attached mail.
 */
export const attachMail = (
	search: Pick<SqliteHandle, "sqlite" | "exec">,
	paths: Pick<SqliteDatabasePaths, "mail" | "search">,
): void => {
	if (paths.search === paths.mail) return;
	search.sqlite
		.prepare("ATTACH ? AS mail")
		.run(`${pathToFileURL(paths.mail)}?mode=ro`);
	const old = search.sqlite
		.prepare(
			`SELECT name FROM mail.sqlite_schema WHERE type = 'table'
				AND name IN (SELECT name FROM main.sqlite_schema)
				AND name NOT LIKE 'thread_message_fts%' AND name NOT LIKE 'sqlite_%'`,
		)
		.all() as { name: string }[];
	for (const { name } of old) {
		search.exec(`CREATE TEMP VIEW "${name}" AS SELECT * FROM mail."${name}"`);
	}
};

export const openSqliteDatabases = async (
	paths: SqliteDatabasePaths,
	mailOptions: Pick<OpenSqliteOptions, "synchronous"> = {},
): Promise<SqliteDatabases & { close: () => Promise<void> }> => {
	const { openSqlite } = await import("./sqlite.js");
	const open = (filename: string) => openSqlite({ filename, mode: "create" });
	const app = open(paths.app);
	const mail = openSqlite({
		filename: paths.mail,
		mode: "create",
		...mailOptions,
	});
	const search = open(paths.search);
	attachMail(search, paths);
	return {
		app: app.db,
		mail: mail.db,
		search: search.db,
		transactions: {
			app: app.immediate,
			mail: mail.immediate,
			search: search.immediate,
		},
		close: async () => {
			app.close();
			mail.close();
			search.close();
		},
	};
};
