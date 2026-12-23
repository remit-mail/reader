import assert from "node:assert/strict";
import { after, describe, mock, test } from "node:test";
import { type SQL, sql } from "drizzle-orm";
import { openD1TestStore } from "../test-d1.js";
import { AddressRepo } from "./i4-address.js";

const OTHER_MAILS = 500;
// More accounts than would fit the 100 parameters D1 takes, one for each folder.
const foldersNamed = (role: string) => [
	role,
	...Array.from({ length: 40 }, (_, account) => `${role}-${account}`),
];
const ROLES = {
	junkMailboxIds: foldersNamed("junk"),
	trashMailboxIds: foldersNamed("trash"),
};

describe("the rows a move out of Junk reads for its senders", async () => {
	const { store, close } = await openD1TestStore("mail");
	after(close);

	const repo = new AddressRepo(store.db);

	const mail = (messageId: SQL, mailboxId: SQL, addressId: SQL, rows: SQL) => [
		sql`insert into message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date, envelope_id, root_body_part_id, created_at, updated_at)
			select ${messageId}, ${mailboxId}, value, value, 1, 1, 'envelope', 'body', 1, 1 from ${rows}`,
		sql`insert into envelope_address (envelope_address_id, message_id, address_id, normalized_email, address_role, address_order, created_at, updated_at)
			select ${messageId}, ${messageId}, ${addressId}, 'sender@example.com', 'from', 0, 1, 1 from ${rows}`,
	];

	// The shared schema, and so a Cloudflare tenant, has no index that leads from
	// an address to its mail. The moved mail is stored last, behind all the rest.
	for (const statement of [
		sql`drop index envelope_address_by_address_id`,
		...mail(
			sql`'other-' || value`,
			sql`case value % 2 when 0 then 'junk' else 'archive' end`,
			sql`'other'`,
			sql`(with recursive n(value) as (select 1 union all select value + 1 from n where value < ${OTHER_MAILS}) select value from n)`,
		),
		...mail(
			sql`'moved'`,
			sql`'inbox'`,
			sql`'sender'`,
			sql`(select 1 as value)`,
		),
	]) {
		await store.db.run(statement);
	}

	for (const [sender, flags] of [
		["a known sender", {}],
		[
			"a withheld sender",
			{ junkOnly: { value: true, setAt: 1, setBy: "test" } },
		],
	] as const) {
		test(`${sender}: only the moved mail and its own addresses`, async () => {
			await store.db.run(sql`delete from address`);
			await repo.createAddress({
				addressId: "sender",
				accountConfigId: "config",
				localPart: "sender",
				domain: "example.com",
				normalizedEmail: "sender@example.com",
				normalizedCompound: "sender@example.com",
				flags,
			});
			const run = mock.method(store.db, "run");
			await repo.reconcileJunkOnlyForMessage("moved", ROLES);
			run.mock.restore();
			const results = (await Promise.all(
				run.mock.calls.map(({ result }) => result),
			)) as { meta: { rows_read: number } }[];
			const rowsRead = results.reduce(
				(total, { meta }) => total + meta.rows_read,
				0,
			);
			// The ids of the folders count as rows too, so the limit is the other mail.
			assert.ok(
				rowsRead > 0 && rowsRead < OTHER_MAILS / 2,
				`read ${rowsRead} rows`,
			);
			const { flags: stored } = await repo.getAddress("config", "sender");
			assert.equal(stored?.junkOnly, undefined);
		});
	}
});
