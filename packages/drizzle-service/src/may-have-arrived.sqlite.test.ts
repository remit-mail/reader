import assert from "node:assert/strict";
import { test } from "node:test";
import { openMemorySqlite } from "./sqlite.js";
import {
	applyMigration,
	applyMigrationSet,
} from "./test-shipped-sqlite-schema.js";

const COLUMN = "20261226165547_outbox_may_have_arrived_at";

test("every mail from before the column may have arrived, except a draft that was never sent", () => {
	const { sqlite, exec, close } = openMemorySqlite();
	applyMigrationSet({ exec }, "mail");
	exec("ALTER TABLE outbox_message DROP COLUMN may_have_arrived_at");
	const insert = sqlite.prepare(
		`INSERT INTO outbox_message (
			outbox_message_id, account_id, account_config_id, from_address,
			to_addresses, cc_addresses, bcc_addresses, "references",
			message_id_value, status, last_error, created_at, updated_at
		) VALUES (?, 'acc', 'cfg', 'me@example.com', '["you@example.com"]',
			'[]', '[]', '[]', 'mid@example.com', ?, ?, 1, 2)`,
	);
	insert.run("untouched", "draft", null);
	insert.run("edited", "draft", "The mail server refused it.");
	const others = ["queued", "sending", "sent", "unfiled", "failed", "blocked"];
	for (const status of others) insert.run(status, status, null);

	applyMigration({ exec }, "mail", COLUMN);

	const rows = sqlite
		.prepare(
			"SELECT outbox_message_id AS id, may_have_arrived_at AS since FROM outbox_message",
		)
		.all() as { id: string; since: number | null }[];
	close();
	assert.deepEqual(
		Object.fromEntries(rows.map(({ id, since }) => [id, since])),
		{
			untouched: null,
			edited: 1,
			...Object.fromEntries(others.map((status) => [status, 1])),
		},
	);
});
