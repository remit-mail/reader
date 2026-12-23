import assert from "node:assert/strict";
import { test } from "node:test";
import { openMemorySqlite } from "./sqlite.js";
import {
	applyMigration,
	applyMigrationSet,
} from "./test-shipped-sqlite-schema.js";

const HOUR = 60 * 60 * 1000;
const REPAIR = "20261223180956_outbox_queued_without_job";

test("no mail waits on queued on purpose: nothing holds a time to send it at", () => {
	const { sqlite, exec, close } = openMemorySqlite();
	applyMigrationSet({ exec }, "mail");
	const times = sqlite
		.prepare(
			`SELECT m.name || '.' || c.name AS name
			FROM sqlite_master m, pragma_table_info(m.name) c
			WHERE m.name LIKE 'outbox%' AND m.type = 'table'
				AND c.name LIKE '%\\_at' ESCAPE '\\' ORDER BY 1`,
		)
		.all() as { name: string }[];
	close();
	assert.deepEqual(
		times.map(({ name }) => name),
		[
			"outbox_attachment.created_at",
			"outbox_attachment.reservation_expires_at",
			"outbox_attachment.updated_at",
			"outbox_message.created_at",
			"outbox_message.sent_at",
			"outbox_message.updated_at",
			"outbox_scheduling_part.created_at",
			"outbox_scheduling_part.updated_at",
		],
	);
});

test("a mail that was stuck on queued may have been sent, and one that is waiting stays", () => {
	const { sqlite, exec, close } = openMemorySqlite();
	applyMigrationSet({ exec }, "mail");
	const now = Date.now();
	const insert = sqlite.prepare(
		`INSERT INTO outbox_message (
			outbox_message_id, account_id, account_config_id, from_address,
			to_addresses, cc_addresses, bcc_addresses, "references",
			message_id_value, status, sent_at, created_at, updated_at
		) VALUES (?, 'acc', 'cfg', 'me@example.com', '["you@example.com"]',
			'[]', '[]', '[]', 'mid@example.com', ?, ?, ?, ?)`,
	);
	for (const [id, status, writtenAt] of [
		["stuck", "queued", now - 2 * HOUR],
		["waiting", "queued", now - HOUR / 2],
		["draft", "draft", now - 2 * HOUR],
		["sending", "sending", now - 2 * HOUR],
	] as const) {
		insert.run(id, status, writtenAt, writtenAt, writtenAt);
	}

	applyMigration({ exec }, "mail", REPAIR);

	const rows = sqlite
		.prepare(
			"SELECT outbox_message_id AS id, status, last_error AS lastError, sent_at AS sentAt, updated_at AS updatedAt FROM outbox_message",
		)
		.all() as {
		id: string;
		status: string;
		lastError: string | null;
		sentAt: number | null;
		updatedAt: number;
	}[];
	close();
	assert.deepEqual(
		Object.fromEntries(rows.map(({ id, status }) => [id, status])),
		{ stuck: "unfiled", waiting: "queued", draft: "draft", sending: "sending" },
	);
	const stuck = rows.find(({ id }) => id === "stuck");
	assert.match(String(stuck?.lastError), /may already have been delivered/);
	assert.equal(stuck?.sentAt, null);
	// A job that does turn up was ordered on an older write of the row.
	assert.ok(Number(stuck?.updatedAt) > now - 2 * HOUR);
});
