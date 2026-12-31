import { openSqlite } from "@remit/drizzle-service/sqlite";
import { logger } from "@remit/logger";
import { installNodeLogger } from "@remit/logger-lambda/node";
import { NODE_SQLITE_LIMITS } from "../../drizzle-service/src/bound-parameters.js";
import {
	attachMail,
	sqliteDatabasePathsFromEnv,
	syncStore,
} from "../../drizzle-service/src/databases.js";
import { SearchIndex } from "../../drizzle-service/src/search/thread-message-search.js";
import { applyMigrationSets } from "./migration-sets.js";

// The drizzle-service modules above are reached by module path or the `sqlite`
// subpath rather than through the package entry point: this entrypoint is
// bundled by esbuild, and the native driver behind the opener stays external
// (see npm-scripts/docker-bundle.mjs).

installNodeLogger();

/**
 * One-shot migrator for the VPS/self-host compose stack (RFC 035 D8). Runs
 * as the `migrate` service before any app container starts
 * (`condition: service_completed_successfully`) — one migrator, ordered
 * first, instead of N app containers racing to migrate on boot.
 *
 * SQLite is the only backend this stack deploys, so `DATA_BACKEND` is checked
 * rather than dispatched on: it applies each database's migration set — app,
 * tenant mail and tenant search (#1420) — against the file each is configured
 * on, and rebuilds the search index when that is behind.
 *
 * When a column's meaning changes, rows written under the old meaning are stale
 * rather than convertible, and the remedy is `remit purge` followed by a re-sync:
 * the mail is on the server.
 */

/**
 * `--rebuild-search` runs the full migration and then rebuilds the search index
 * from the mail database, the recovery for an index that has drifted. Anything
 * else is refused rather than ignored: a mistyped flag must not silently run the
 * full migration.
 */
type Mode = "migrate" | "rebuild-search";

// A schema change applied to someone's database is an audit-grade signal, and
// this one-shot's output is the only record that it ran and what it did — it
// must not sit below the default threshold. One wrapper so the exception is one
// decision rather than one per step.
const logStep = (fields: Record<string, unknown>, msg: string): void => {
	// biome-ignore lint/plugin/no-logger-info: a migration step is an audit-grade signal
	logger.info(fields, msg);
};

const parseMode = (argv: readonly string[]): Mode => {
	if (argv.length === 0) return "migrate";
	if (argv.length === 1 && argv[0] === "--rebuild-search") {
		return "rebuild-search";
	}
	throw new Error(
		`unrecognised argument: ${argv.join(" ")} — the only option is --rebuild-search`,
	);
};

const runSqlite = async (mode: Mode): Promise<void> => {
	const paths = sqliteDatabasePathsFromEnv();
	// The opener sets WAL and busy_timeout, the cross-process write coordination
	// RFC 036 D3 requires, so a concurrent app boot never trips on a fresh
	// database file.
	const open = (filename: string) =>
		openSqlite({ filename, mode: "create", synchronous: "FULL" });
	const app = open(paths.app);
	const mail = open(paths.mail);
	const search = open(paths.search);
	try {
		applyMigrationSets({ app, mail, search }, ".", (database) =>
			logStep({ database }, "applying schema migrations (sqlite)"),
		);
		attachMail(search, paths);

		// The search index is written after each mail write and never with it,
		// so it only needs building here when it cannot have followed: a count
		// that disagrees with the mail database's (a new or deleted search
		// database, a write that died between the two), or an operator asking
		// for it.
		const index = new SearchIndex(
			mail.db,
			syncStore(search.db, NODE_SQLITE_LIMITS, search.immediate),
		);
		if (mode === "rebuild-search" || (await index.needsRebuild())) {
			logStep({}, "rebuilding the search index from the mail database");
			const indexed = await index.rebuild();
			logStep({ indexed }, "search index rebuilt");
		}
	} finally {
		app.close();
		mail.close();
		search.close();
	}
};

// The stack this migrator belongs to is SQLite (deploy/vps/docker-compose.sqlite.yml
// pins `DATA_BACKEND: sqlite`), and it is the only backend the migration sets in
// the image cover. Any other value is a misconfiguration, refused here before a
// connection is opened rather than part-way through applying migrations.
const run = async (): Promise<void> => {
	const mode = parseMode(process.argv.slice(2));
	const backend = process.env.DATA_BACKEND;
	if (backend !== "sqlite") {
		throw new Error(
			`DATA_BACKEND=${backend ?? "(unset)"} is not supported: this stack runs ` +
				"SQLite. Set DATA_BACKEND=sqlite — see deploy/vps/docker-compose.sqlite.yml.",
		);
	}
	await runSqlite(mode);
	logStep({ mode }, "migrate done");
};

run()
	.then(() => process.exit(0))
	.catch((error: unknown) => {
		logger.error({ error }, "migrate failed");
		process.exit(1);
	});
