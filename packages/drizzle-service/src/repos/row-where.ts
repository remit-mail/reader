import { getTableColumns, type SQL, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

/**
 * One row for `insert(table).select()`, there only while `condition` holds. The
 * condition is part of the insert, so nothing can change between the two. The
 * values stand in the column order drizzle names them in, and a missing one
 * takes the column's default, as it does with `values()`.
 */
export const rowWhere = (
	table: SQLiteTable,
	row: object,
	condition: SQL,
): SQL => {
	const values = Object.entries(getTableColumns(table)).map(([key, column]) =>
		sql.param(Reflect.get(row, key) ?? column.default ?? null, column),
	);
	return sql`select ${sql.join(values, sql`, `)} where ${condition}`;
};
