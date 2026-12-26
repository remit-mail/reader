// A `sqlite3 [-bail] [-cmd <command>] <database> <sql>...` stand-in backed by node:sqlite, so the snapshot
// primitive and the schema read can be exercised against a real WAL database on
// a box that has no sqlite3 CLI. It is the same engine, reached a different way
// — VACUUM INTO here is SQLite's own, not a simulation of it.
//
// A SELECT prints its rows the way the CLI's list mode does (values only, one
// row per line, columns joined by `|`), so a `SELECT count(*)` returns a number
// on stdout. Everything else — VACUUM INTO, ALTER, INSERT — runs through exec,
// and `.system` runs its command in a shell.
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { positionals } = parseArgs({
	args: process.argv
		.slice(2)
		.map((arg) => arg.replace(/^-(bail|cmd)$/, "--$1")),
	options: { bail: { type: "boolean" }, cmd: { type: "string" } },
	allowPositionals: true,
});
const [database, ...statements] = positionals;
const db = new DatabaseSync(database);
try {
	for (const sql of statements) {
		if (sql.startsWith(".system ")) {
			spawnSync("sh", ["-c", sql.slice(8)], { stdio: "inherit" });
		} else if (/^\s*(select|pragma)/i.test(sql)) {
			for (const row of db.prepare(sql).all()) {
				console.log(Object.values(row).join("|"));
			}
		} else {
			db.exec(sql);
		}
	}
} finally {
	db.close();
}
