import assert from "node:assert/strict";
import { test } from "node:test";
import { openMemorySqlite } from "./sqlite.js";
import {
	applyMigrationSet,
	migrationStatements,
} from "./test-shipped-sqlite-schema.js";

const HOUR = 60 * 60 * 1000;

test("a mail that was stuck on queued comes back as failed, and one with a job stays", () => {
	const { sqlite, exec, close } = openMemorySqlite();
	applyMigrationSet({ exec }, "mail");
	const repair = migrationStatements("mail").find((statement) =>
		statement.includes("`status` = 'queued'"),
	);
	assert.ok(repair);
	const now = Date.now();
	const insert = sqlite.prepare(
		`INSERT INTO outbox_message (
			outbox_message_id, account_id, account_config_id, from_address,
			to_addresses, cc_addresses, bcc_addresses, "references",
			message_id_value, status, created_at, updated_at
		) VALUES (?, 'acc', 'cfg', 'me@example.com', '["you@example.com"]',
			'[]', '[]', '[]', 'mid@example.com', ?, ?, ?)`,
	);
	for (const [id, status, writtenAt] of [
		["stuck", "queued", now - 2 * HOUR],
		["waiting", "queued", now - HOUR / 2],
		["draft", "draft", now - 2 * HOUR],
		["sending", "sending", now - 2 * HOUR],
	] as const) {
		insert.run(id, status, writtenAt, writtenAt);
	}

	exec(repair);

	const rows = sqlite
		.prepare(
			"SELECT outbox_message_id AS id, status, last_error AS lastError, updated_at AS updatedAt FROM outbox_message",
		)
		.all() as {
		id: string;
		status: string;
		lastError: string | null;
		updatedAt: number;
	}[];
	close();
	assert.deepEqual(
		Object.fromEntries(rows.map(({ id, status }) => [id, status])),
		{ stuck: "failed", waiting: "queued", draft: "draft", sending: "sending" },
	);
	const stuck = rows.find(({ id }) => id === "stuck");
	assert.match(String(stuck?.lastError), /was not sent/);
	// A job that does turn up was ordered on an older write of the row.
	assert.ok(Number(stuck?.updatedAt) > now - 2 * HOUR);
});
