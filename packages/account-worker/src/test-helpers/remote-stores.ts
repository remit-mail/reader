import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
	asyncBatch,
	type SqliteLimits,
	type SqliteStore,
	type SqliteStores,
} from "@remit/drizzle-service";
import { nodeSQLiteCodecs } from "drizzle-orm/node-sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";

/** What reader-cloudflare gives a job that reaches the mail database over calls. */
const MAIL_PORT_LIMITS: SqliteLimits = {
	maxBoundParameters: 100,
	searchMatchesPerRead: 8000,
	searchDocumentsPerWrite: 10,
};

interface Statement {
	sql: string;
	params: SQLInputValue[];
	method: "all" | "get" | "run";
	rowMode?: "array" | "object" | undefined;
}

interface PendingUnit {
	statements: Statement[];
	resolve: (results: unknown[]) => void;
	reject: (error: unknown) => void;
}

const turns = async (count: number): Promise<void> => {
	for (let left = count; left > 0; left -= 1) await new Promise(setImmediate);
};

const MAIL_TURNS = 20;
const UNEVEN_TURNS = [7, 61, 19, 43, 3, 83, 29, 53, 11, 71, 37];

export interface RemoteStores {
	stores: SqliteStores;
	/** How many calls went to the mail database. */
	mailCalls: () => number;
	/** Waits as long as the app database takes, which differs each time. */
	unevenWait: () => Promise<void>;
	/** From now on nothing is asked or answered after `steps` more, as in a job that is cut off. */
	stopAfter: (steps: number) => Promise<void>;
	/** Counts a step that a job takes outside the databases. */
	step: () => Promise<void>;
	close: () => void;
}

/**
 * The databases of `filename` as a Cloudflare job reaches them: what is asked of
 * the mail database in one turn of the event loop goes in one call, and the app
 * database answers each query on its own, after an uneven wait.
 */
export const openRemoteStores = (filename: string): RemoteStores => {
	const sqlite = new DatabaseSync(filename, { timeout: 5000 });
	let calls = 0;
	let waits = 0;
	let left = Number.POSITIVE_INFINITY;
	let stopped = () => {};

	const step = async (): Promise<void> => {
		left -= 1;
		if (left >= 0) return;
		stopped();
		await new Promise(() => {});
	};
	const unevenWait = (): Promise<void> => {
		waits += 1;
		return turns(UNEVEN_TURNS[waits % UNEVEN_TURNS.length] ?? 1);
	};

	const execute = ({ sql, params, method, rowMode }: Statement): unknown => {
		const prepared = sqlite.prepare(sql);
		prepared.setReturnArrays(rowMode !== "object");
		return prepared[method](...params);
	};
	const executeUnit = (statements: Statement[]): unknown[] => {
		sqlite.exec("BEGIN IMMEDIATE");
		try {
			const results = statements.map(execute);
			sqlite.exec("COMMIT");
			return results;
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw error;
		}
	};

	let open: PendingUnit[] | undefined;
	const sendUnits = async (units: PendingUnit[]): Promise<void> => {
		await step();
		calls += 1;
		const answers = await Promise.allSettled(
			units.map(async ({ statements }) => executeUnit(statements)),
		);
		await turns(MAIL_TURNS);
		for (const [index, { resolve, reject }] of units.entries()) {
			const answer = answers[index];
			if (answer?.status === "fulfilled") resolve(answer.value);
			else reject(answer?.reason);
		}
	};
	const mailCall = (statements: Statement[]): Promise<unknown[]> =>
		new Promise((resolve, reject) => {
			if (open === undefined) {
				const units: PendingUnit[] = [];
				open = units;
				setImmediate(() => {
					open = undefined;
					void sendUnits(units);
				});
			}
			open.push({ statements, resolve, reject });
		});
	const appCall = async (statements: Statement[]): Promise<unknown[]> => {
		await step();
		const results = executeUnit(statements);
		await unevenWait();
		return results;
	};

	const storeOver = (
		call: (statements: Statement[]) => Promise<unknown[]>,
	): SqliteStore<Record<string, unknown>> => {
		const one =
			(method: Statement["method"]) =>
			async (
				sql: string,
				params: SQLInputValue[],
				rowMode?: Statement["rowMode"],
			): Promise<never> =>
				(await call([{ sql, params, method, rowMode }]))[0] as never;
		const db = drizzle(
			{
				all: one("all"),
				get: one("get"),
				run: one("run"),
				batch: call,
			},
			{ codecs: nodeSQLiteCodecs },
		);
		return { ...MAIL_PORT_LIMITS, db, batch: asyncBatch(db) };
	};
	const mail = storeOver(mailCall);
	return {
		stores: { app: storeOver(appCall), mail, search: mail },
		mailCalls: () => calls,
		unevenWait,
		stopAfter: (steps) => {
			left = steps;
			return new Promise((resolve) => {
				stopped = resolve;
			});
		},
		step,
		close: () => sqlite.close(),
	};
};
