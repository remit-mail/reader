import assert from "node:assert/strict";
import type { Logger } from "drizzle-orm/logger";
import type { SqliteConnection } from "./sqlite.js";

let captured: string[] | null = null;

/** The drizzle logger a test handle carries so `statementsIssuedDuring` sees its statements. */
export const statementLog: Logger = {
	logQuery: (query) => {
		captured?.push(query);
	},
};

export const statementsIssuedDuring = async (
	run: () => Promise<unknown>,
): Promise<string[]> => {
	const issued: string[] = [];
	captured = issued;
	try {
		await run();
	} finally {
		captured = null;
	}
	return issued;
};

export const selectsIssuedDuring = async (
	run: () => Promise<unknown>,
): Promise<string[]> => {
	const issued = await statementsIssuedDuring(run);
	const selects = issued.filter((source) => /^\s*select/i.test(source));
	assert.ok(selects.length > 0, "the repo issued a select");
	return selects;
};

/** The statement that explains `source`, with a null for each of its parameters. */
export const explainQueryPlan = (
	source: string,
): { source: string; parameters: null[] } => ({
	source: `EXPLAIN QUERY PLAN ${source}`,
	parameters: new Array((source.match(/\?/g) ?? []).length).fill(null),
});

export const queryPlan = (
	sqlite: SqliteConnection,
	statements: string[],
): string[] =>
	statements.flatMap((statement) => {
		const { source, parameters } = explainQueryPlan(statement);
		return (
			sqlite.prepare(source).all(...parameters) as Array<{ detail: string }>
		).map((row) => row.detail);
	});

export const assertPlanSearches = (plan: string[], index: string): void => {
	const accesses = plan.filter((detail) => /^(SCAN|SEARCH) /.test(detail));
	assert.ok(
		accesses.length > 0,
		`no table access in plan: ${plan.join(" | ")}`,
	);
	for (const detail of accesses) {
		assert.match(
			detail,
			new RegExp(`^SEARCH \\S+ USING (COVERING )?INDEX ${index} `),
			`expected every table access to search ${index}: ${plan.join(" | ")}`,
		);
	}
};
