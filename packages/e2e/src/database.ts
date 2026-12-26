/**
 * A read-only look at the database of the deployment, for what no public surface
 * can show.
 */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databaseDir } from "./env.js";

/** The copy that an import keeps of its file, with the folders it still waits for. */
export const storedImport = (
	importId: string,
): { document: Record<string, unknown>; unresolvedRefs: unknown[] } => {
	if (!databaseDir) throw new Error("E2E_DATABASE_DIR is not set");
	const database = new DatabaseSync(join(databaseDir, "app.db"), {
		readOnly: true,
	});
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
