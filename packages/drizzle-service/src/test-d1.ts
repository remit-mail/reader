import { AsyncLocalStorage } from "node:async_hooks";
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

/** Holds a statement until it settles, and refuses it when it rejects. */
export type StatementGate = (query: string) => Promise<void>;

type Statement = ReturnType<
	Awaited<ReturnType<Miniflare["getD1Database"]>>["prepare"]
>;

const SENDS = new Set<string | symbol>(["all", "first", "raw", "run"]);

const passing = (
	gate: StatementGate,
	query: string,
	statement: Statement,
): Statement =>
	new Proxy(statement, {
		get: (target, property) => {
			if (property === "bind") {
				return (...params: unknown[]) =>
					passing(gate, query, target.bind(...params));
			}
			const value = Reflect.get(target, property);
			if (!SENDS.has(property)) return value;
			return async (...args: unknown[]) => {
				await gate(query);
				return value.apply(target, args);
			};
		},
	});

/** One in-process D1 database migrated with the committed sets, written through `db.batch()`. */
export const openD1TestStore = async (
	...sets: MigrationSet[]
): Promise<{
	store: SqliteStore<Record<string, unknown>>;
	/** The query plan D1 makes for each statement, one line per step. */
	queryPlan: (statements: string[]) => Promise<string[]>;
	/** What `run` returns, and the rows D1 reads for the selects it issues. */
	rowsRead: <T>(run: () => Promise<T>) => Promise<{ result: T; rows: number }>;
	/** What `run` returns while each statement passes `gate` on its way to D1. */
	gated: <T>(gate: StatementGate, run: () => Promise<T>) => Promise<T>;
	close: () => Promise<void>;
}> => {
	const miniflare = new Miniflare({
		cf: false,
		enableDevRegistry: false,
		workers: [
			{
				config: {
					name: "d1",
					compatibilityDate: "2000-01-01",
					manifest: {
						mainModule: "index.mjs",
						modules: {
							"index.mjs": { type: "esm", contents: "export default {};" },
						},
					},
					env: { DB: { type: "d1", id: sets.join("-") } },
				},
			},
		],
	});
	const d1 = await miniflare.getD1Database("DB");
	const statements = sets
		.flatMap(migrationStatements)
		.filter((statement) => statement.trim() !== "");
	await d1.batch(statements.map((statement) => d1.prepare(statement)));
	let issued: { query: string; params: unknown[] }[] = [];
	const gates = new AsyncLocalStorage<StatementGate>();
	const binding: typeof d1 = new Proxy(d1, {
		get: (target, property) => {
			const gate = gates.getStore();
			if (property !== "prepare" || !gate) return Reflect.get(target, property);
			return (query: string) => passing(gate, query, target.prepare(query));
		},
	});
	const db = drizzle(binding, {
		logger: {
			logQuery: (query, params) => {
				statementLog.logQuery(query, params);
				issued.push({ query, params });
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
		gated: (gate, run) => gates.run(gate, run),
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
