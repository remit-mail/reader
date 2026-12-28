/**
 * A look at the database of the deployment.
 *
 * For what no public surface can show: what is still stored after its owner is
 * gone, and the copy that an import keeps of its file. It writes one thing, a
 * subscription that was made before its address was refused.
 */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databaseDir } from "./env.js";

const DATABASES = ["app", "mail", "search"];

const open = (file: string, readOnly = true): DatabaseSync => {
	if (!databaseDir) throw new Error("E2E_DATABASE_DIR is not set");
	return new DatabaseSync(join(databaseDir, `${file}.db`), {
		readOnly,
		timeout: 5_000,
	});
};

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

/**
 * Every table with a row that holds one of these ids, with the number of rows.
 * It searches every column of every table, so it knows none of them.
 */
export const rowsHolding = (ids: string[]): Record<string, number> => {
	const found: Record<string, number> = {};
	for (const file of DATABASES) {
		const database = open(file);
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

/** The copy that an import keeps of its file, with the folders it still waits for. */
export const storedImport = (
	importId: string,
): { document: Record<string, unknown>; unresolvedRefs: unknown[] } => {
	const database = open("app");
	try {
		const row = database
			.prepare(
				"SELECT document, unresolved_refs FROM config_import WHERE import_id = ?",
			)
			.get(importId);
		if (!row) throw new Error(`no stored import ${importId}`);
		return {
			document: JSON.parse(String(row.document)),
			unresolvedRefs: JSON.parse(String(row.unresolved_refs)),
		};
	} finally {
		database.close();
	}
};

/** Makes a calendar one that somebody subscribed to earlier, with the events it has. */
export const subscribeEarlier = (
	calendarId: string,
	subscriptionUrl: string,
): void => {
	const database = open("app", false);
	try {
		const { changes } = database
			.prepare(
				"UPDATE calendar_collection SET source = 'Subscribed', subscription_url = ?, subscription_enabled = 1 WHERE calendar_id = ?",
			)
			.run(subscriptionUrl, calendarId);
		if (changes !== 1) throw new Error(`no stored calendar ${calendarId}`);
	} finally {
		database.close();
	}
};
