import { getTableColumns, type Table } from "drizzle-orm";

export interface SqliteLimits {
	/** The most parameters the host's SQLite binds in one statement: 32766 on node:sqlite, 100 on D1 and Durable Object storage. */
	maxBoundParameters: number;
	/** The most matches one read of the search index returns; their ids travel to the mail database in one parameter, about 30 bytes each. */
	searchMatchesPerRead: number;
	/** How many documents one write to the search index replaces, all in one batch. */
	searchDocumentsPerWrite: number;
}

export const NODE_SQLITE_LIMITS: SqliteLimits = {
	maxBoundParameters: 32766,
	searchMatchesPerRead: 8000,
	searchDocumentsPerWrite: 300,
};

export const chunk = <T>(items: readonly T[], size: number): T[][] => {
	const chunks: T[][] = [];
	for (let start = 0; start < items.length; start += size) {
		chunks.push(items.slice(start, start + size));
	}
	return chunks;
};

export const rowsPerStatement = (
	maxBoundParameters: number,
	parametersPerRow: number,
	reservedParameters = 0,
): number => {
	const rows = Math.floor(
		(maxBoundParameters - reservedParameters) / parametersPerRow,
	);
	if (rows < 1) {
		throw new RangeError(
			`a row of ${parametersPerRow} bound parameters does not fit a statement limit of ${maxBoundParameters}`,
		);
	}
	return rows;
};

export const chunkRows = <T>(
	table: Table,
	rows: readonly T[],
	maxBoundParameters: number,
	reservedParameters = 0,
): T[][] =>
	chunk(
		rows,
		rowsPerStatement(
			maxBoundParameters,
			Object.keys(getTableColumns(table)).length,
			reservedParameters,
		),
	);
