/**
 * A read-only look at the database of the deployment.
 *
 * For what no public surface can show: what is still stored after its owner is
 * gone. It searches every column of every table, so it knows none of them.
 */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databaseDir } from "./env.js";

const DATABASES = ["app", "mail", "search"];

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const namesFrom = (
	database: DatabaseSync,
	query: string,
	...parameters: string[]
): string[] =>
	database
		.prepare(query)
		.all(...parameters)
		.map(({ name }) => String(name));

/** Every table with a row that holds one of these ids, with the number of rows. */
export const rowsHolding = (ids: string[]): Record<string, number> => {
	if (!databaseDir) throw new Error("E2E_DATABASE_DIR is not set");
	const found: Record<string, number> = {};
	for (const file of DATABASES) {
		const database = new DatabaseSync(join(databaseDir, `${file}.db`), {
			readOnly: true,
		});
		try {
			for (const table of namesFrom(
				database,
				// Without the inner tables of the search index: the index itself is read.
				"SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual')",
			)) {
				const holdsId = namesFrom(
					database,
					"SELECT name FROM pragma_table_info(?)",
					table,
				)
					.map((column) => `instr(searched.${quoted(column)}, ids.value) > 0`)
					.join(" OR ");
				const row = database
					.prepare(
						`SELECT count(*) AS count FROM ${quoted(table)} AS searched WHERE EXISTS (SELECT 1 FROM json_each(?) AS ids WHERE ${holdsId})`,
					)
					.get(JSON.stringify(ids));
				if (Number(row?.count) > 0)
					found[`${file}.${table}`] = Number(row?.count);
			}
		} finally {
			database.close();
		}
	}
	return found;
};
