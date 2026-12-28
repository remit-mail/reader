import assert from "node:assert/strict";
import { test } from "node:test";
import { readAgedMailAgain } from "./read-aged-mail-again.js";
import { openMemorySqlite } from "./sqlite.js";
import {
	applyMigration,
	applyMigrationSet,
} from "./test-shipped-sqlite-schema.js";

const DAY = 24 * 60 * 60 * 1000;

const appWith = (rows: [name: string, value: object, updatedAt: number][]) => {
	const app = openMemorySqlite();
	applyMigrationSet(app, "app");
	const insert = app.sqlite.prepare(
		"INSERT INTO account_setting VALUES (?1, 'config', ?1, ?2, 7, ?3)",
	);
	for (const [name, value, updatedAt] of rows) {
		insert.run(name, JSON.stringify(value), updatedAt);
	}
	return app;
};

const months = (value: number) => ({ kind: "Number", value });

test("a number of months becomes the day it meant when it was chosen", () => {
	const cases = [
		["2026-12-28T00:00:00Z", 12, "2025-12-28"],
		["2026-12-28T23:59:59Z", 12, "2025-12-28"],
		// A day that the month doesn't have becomes its last day.
		["2026-05-31T12:00:00Z", 3, "2026-02-28"],
		["2028-02-29T12:00:00Z", 12, "2027-02-28"],
		["2026-01-31T12:00:00Z", 2, "2025-11-30"],
		["2026-03-01T12:00:00Z", 600, "1976-03-01"],
	] as const;
	const other = [
		["AccountSyncMonths#all", months(0), 5],
		["ClassificationDailyLimit", months(12), 6],
	] as [string, object, number][];
	const app = appWith([
		...cases.map(
			([at, count], index) =>
				[`AccountSyncMonths#${index}`, months(count), Date.parse(at)] as [
					string,
					object,
					number,
				],
		),
		...other,
	]);
	const rows = () =>
		(
			app.sqlite
				.prepare(
					"SELECT name, value, created_at AS createdAt, updated_at AS updatedAt FROM account_setting ORDER BY rowid",
				)
				.all() as { value: string }[]
		).map((row) => ({ ...row, value: JSON.parse(row.value) }));

	applyMigration(app, "app", "20261228073328_sync_from_a_date");

	const day = (value: string) => ({ kind: "String", value });
	assert.deepEqual(rows(), [
		...cases.map(([at, , date], index) => ({
			name: `AccountSyncMonths#${index}`,
			value: day(`${date}T00:00:00+14:00`),
			createdAt: 7,
			updatedAt: Date.parse(at),
		})),
		{
			name: "AccountSyncMonths#all",
			value: day(""),
			createdAt: 7,
			updatedAt: 5,
		},
		{
			name: "ClassificationDailyLimit",
			value: months(12),
			createdAt: 7,
			updatedAt: 6,
		},
	]);
	app.close();
});

test("only accounts that can have lost mail to time read their folders again", () => {
	const now = Date.parse("2026-12-30T00:00:00Z");
	const app = appWith([
		["AccountSyncMonths#aged", months(12), now - DAY - 1],
		["AccountSyncMonths#yesterday", months(12), now - DAY],
		["AccountSyncMonths#all", months(0), now - 3 * DAY],
	]);
	const mail = openMemorySqlite();
	applyMigrationSet(mail, "mail");
	const columns = mail.sqlite
		.prepare(
			"SELECT name FROM pragma_table_info('mailbox') WHERE \"notnull\" = 1 AND dflt_value IS NULL",
		)
		.all() as { name: string }[];
	const add = (mailboxId: string, accountId: string, highest: number) => {
		const values: Record<string, string | number> = {
			mailbox_id: mailboxId,
			account_id: accountId,
			full_path: mailboxId,
			uid_next: 9,
			highest_modseq: "40",
			last_sync_uid: Math.min(highest, 2),
			high_water_mark_uid: highest,
		};
		mail.sqlite
			.prepare(
				`INSERT INTO mailbox (${columns.map(({ name }) => name)}) VALUES (${columns.map(() => "?")})`,
			)
			.run(...columns.map(({ name }) => values[name] ?? 0));
	};
	add("read", "aged", 8);
	add("never read", "aged", 0);
	add("yesterday", "yesterday", 8);
	add("all", "all", 8);

	readAgedMailAgain({ app, mail }, now);
	readAgedMailAgain({ app: openMemorySqlite(), mail: openMemorySqlite() }, now);

	assert.deepEqual(
		mail.sqlite
			.prepare(
				"SELECT mailbox_id AS id, uid_next AS next, highest_modseq AS modseq, last_sync_uid AS lowest, high_water_mark_uid AS highest FROM mailbox ORDER BY rowid",
			)
			.all(),
		[
			{ id: "read", next: 1, modseq: "0", lowest: 9, highest: 8 },
			{ id: "never read", next: 1, modseq: "0", lowest: 0, highest: 0 },
			{ id: "yesterday", next: 9, modseq: "40", lowest: 2, highest: 8 },
			{ id: "all", next: 9, modseq: "40", lowest: 2, highest: 8 },
		],
	);
	app.close();
	mail.close();
});
