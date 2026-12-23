import { drizzle } from "drizzle-orm/d1";
import { Miniflare } from "miniflare";
import { asyncBatch } from "./batch.js";
import type { SqliteLimits } from "./bound-parameters.js";
import { syncStore } from "./databases.js";
import type { SqliteStore } from "./db.js";
import { explainQueryPlan, statementLog } from "./test-query-plan.js";
import {
	type MigrationSet,
	migrationStatements,
} from "./test-shipped-sqlite-schema.js";
import { createShippedSqliteDb } from "./test-sqlite.js";
import type { OpenTestStores } from "./test-stores.js";

const CLOUDFLARE_LIMITS: SqliteLimits = {
	maxBoundParameters: 100,
	searchMatchesPerRead: 8000,
	searchDocumentsPerWrite: 300,
};

/** One in-process D1 database migrated with the committed sets, written through `db.batch()`. */
export const openD1TestStore = async (
	...sets: MigrationSet[]
): Promise<{
	store: SqliteStore<Record<string, unknown>>;
	/** The query plan D1 makes for each statement, one line per step. */
	queryPlan: (statements: string[]) => Promise<string[]>;
	/** What `run` returns, and the rows D1 reads for the selects it issues. */
	rowsRead: <T>(run: () => Promise<T>) => Promise<{ result: T; rows: number }>;
	/** The statements `run` sends, by round: those of one round did not wait for an answer in between. */
	rounds: (run: () => Promise<unknown>) => Promise<string[][]>;
	close: () => Promise<void>;
}> => {
	const miniflare = new Miniflare({
		modules: true,
		script: "export default {};",
		cf: false,
		d1Databases: { DB: sets.join("-") },
	});
	const d1 = await miniflare.getD1Database("DB");
	const statements = sets
		.flatMap(migrationStatements)
		.filter((statement) => statement.trim() !== "");
	await d1.batch(statements.map((statement) => d1.prepare(statement)));
	let issued: { query: string; params: unknown[] }[] = [];
	let rounds: string[][] = [];
	let round: string[] | undefined;
	// An answer of D1 takes a turn of the event loop, so statements of one turn
	// are sent side by side.
	const joinRound = (query: string): void => {
		if (!round) {
			round = [];
			rounds.push(round);
			setImmediate(() => {
				round = undefined;
			});
		}
		round.push(query);
	};
	const db = drizzle(d1, {
		logger: {
			logQuery: (query, params) => {
				statementLog.logQuery(query, params);
				issued.push({ query, params });
				joinRound(query);
			},
		},
	});
	return {
		store: { db, batch: asyncBatch(db), ...CLOUDFLARE_LIMITS },
		queryPlan: async (queries) => {
			const plans: { results: { detail: string }[] }[] = await d1.batch(
				queries.map((statement) => {
					const { source, parameters } = explainQueryPlan(statement);
					return d1.prepare(source).bind(...parameters);
				}),
			);
			return plans.flatMap(({ results }) => results.map((row) => row.detail));
		},
		rowsRead: async (run) => {
			issued = [];
			const result = await run();
			const selects = issued.filter(({ query }) => /^\s*select/i.test(query));
			const results: { meta: { rows_read: number } }[] = await Promise.all(
				selects.map(({ query, params }) =>
					d1
						.prepare(query)
						.bind(...params)
						.all(),
				),
			);
			return {
				result,
				rows: results.reduce((total, { meta }) => total + meta.rows_read, 0),
			};
		},
		rounds: async (run) => {
			rounds = [];
			await run();
			return rounds;
		},
		close: () => miniflare.dispose(),
	};
};

/**
 * The stores a Cloudflare deployment runs the app repositories on: the app
 * database on an in-process D1, migrated with the committed app set, written
 * through `db.batch()`. The mail and search sets stay on a synchronous handle,
 * as they do in the tenant mail Durable Object.
 */
export const openD1TestStores: OpenTestStores = async () => {
	const app = await openD1TestStore("app");
	const shipped = createShippedSqliteDb();
	const local = syncStore(shipped.db, CLOUDFLARE_LIMITS, shipped.immediate);
	return {
		stores: { app: app.store, mail: local, search: local },
		close: async () => {
			shipped.close();
			await app.close();
		},
	};
};
