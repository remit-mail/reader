import { join } from "node:path";
import {
	migrateSqlite,
	type SqliteHandle,
} from "@remit/drizzle-service/sqlite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { SqliteDatabasePaths } from "../../drizzle-service/src/databases.js";

/**
 * The committed migration sets of each database (#1420), as the migrate
 * one-shot applies them. The app database takes two: its own and the MCP
 * authorization server's. `migrationsFolder` is relative to the directory the migrations
 * are staged in: the image's working directory, or deploy/vps in this tree.
 *
 * The wrapper's schema-version read (deploy/vps/remit) counts the same tables in
 * the same database files, and a test holds the two to each other.
 */
export const MIGRATION_SETS = [
	{
		database: "app",
		migrationsFolder: "migrations-sqlite/app",
		migrationsTable: "__drizzle_migrations_app",
	},
	{
		database: "app",
		migrationsFolder: "migrations-sqlite/mcp",
		migrationsTable: "__drizzle_migrations_mcp",
	},
	{
		database: "mail",
		migrationsFolder: "migrations-sqlite/mail",
		migrationsTable: "__drizzle_migrations_mail",
	},
	{
		database: "search",
		migrationsFolder: "migrations-sqlite/search",
		migrationsTable: "__drizzle_migrations_search",
	},
] as const satisfies ReadonlyArray<{
	database: keyof SqliteDatabasePaths;
	migrationsFolder: string;
	migrationsTable: string;
}>;

export type MigrationDatabases = Record<
	keyof SqliteDatabasePaths,
	SqliteHandle
>;

/** The app migration that empties the mailboxes removed before it. */
const EMPTY_REMOVED_MAILBOXES = "20261223100000_empty_removed_mailboxes";

const hasTable = ({ sqlite }: SqliteHandle, table: string): boolean =>
	sqlite
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(table) !== undefined;

/**
 * The part of {@link EMPTY_REMOVED_MAILBOXES} that SQL on one database can't do:
 * a folder's settings carry only the folder's id, and the mail database knows
 * which folders are left. It runs just before that migration and so only once,
 * and again if the migration itself did not commit.
 */
const dropSettingsOfGoneFolders = (
	{ app, mail }: MigrationDatabases,
	root: string,
): void => {
	const [set] = MIGRATION_SETS;
	if (!hasTable(app, set.migrationsTable) || !hasTable(mail, "mailbox")) return;
	const migration = readMigrationFiles({
		migrationsFolder: join(root, set.migrationsFolder),
	}).find(({ name }) => name === EMPTY_REMOVED_MAILBOXES);
	if (!migration) throw new Error(`no migration ${EMPTY_REMOVED_MAILBOXES}`);
	const applied = app.sqlite
		.prepare(`SELECT 1 FROM "${set.migrationsTable}" WHERE hash = ?`)
		.get(migration.hash);
	if (applied !== undefined) return;
	const folders = mail.sqlite.prepare("SELECT mailbox_id AS id FROM mailbox");
	app.sqlite
		.prepare(
			`DELETE FROM account_setting WHERE name LIKE 'Mailbox%#%'
				AND substr(name, instr(name, '#') + 1) NOT IN (SELECT value->>'id' FROM json_each(?))`,
		)
		.run(JSON.stringify(folders.all()));
};

/** Apply each database's committed migrations, forward only. */
export const applyMigrationSets = (
	databases: MigrationDatabases,
	root: string,
	log: (database: string) => void,
): void => {
	dropSettingsOfGoneFolders(databases, root);
	for (const set of MIGRATION_SETS) {
		log(set.database);
		migrateSqlite(databases[set.database], {
			migrationsFolder: join(root, set.migrationsFolder),
			migrationsTable: set.migrationsTable,
		});
	}
};
