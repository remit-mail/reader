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

describe("the rows a move reads for the addresses of its mail", async () => {
	const { store, close } = await openD1TestStore("mail");
	after(close);

	const repo = new AddressRepo(store.db);

	const mail = (messageId: SQL, mailboxId: SQL, rows: SQL) => [
		sql`insert into message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date, envelope_id, root_body_part_id, created_at, updated_at)
			select ${messageId}, ${mailboxId}, value, value, 1, 1, 'envelope', 'body', 1, 1 from ${rows}`,
	];
	const names = (messageId: SQL, addressId: SQL, role: SQL, rows: SQL) =>
		sql`insert into envelope_address (envelope_address_id, message_id, address_id, normalized_email, address_role, address_order, created_at, updated_at)
			select ${messageId} || ${role}, ${messageId}, ${addressId}, 'someone@example.com', ${role}, 0, 1, 1 from ${rows}`;

	const others = sql`(with recursive n(value) as (select 1 union all select value + 1 from n where value < ${OTHER_MAILS}) select value from n)`;
	const one = sql`(select 1 as value)`;
	// The person is on every mail, and only the last of those mails are in Junk.
	for (const statement of [
		...mail(
			sql`'mail-' || value`,
			sql`case when value > ${OTHER_MAILS - 5} then 'junk' else 'archive' end`,
			others,
		),
		names(sql`'mail-' || value`, sql`'other'`, sql`'from'`, others),
		names(sql`'mail-' || value`, sql`'person'`, sql`'to'`, others),
		...mail(sql`'moved'`, sql`'inbox'`, one),
		names(sql`'moved'`, sql`'sender'`, sql`'from'`, one),
		names(sql`'moved'`, sql`'person'`, sql`'to'`, one),
	]) {
		await store.db.run(statement);
	}

	const withheld = { junkOnly: { value: true, setAt: 1, setBy: "test" } };
	for (const [sender, folder, flags, isWithheld] of [
		["a known sender", "inbox", {}, false],
		["a withheld sender", "inbox", withheld, false],
		["a known sender", "junk", {}, true],
		["a withheld sender", "junk", withheld, true],
		["a known sender", "trash", {}, false],
		["a withheld sender", "trash", withheld, true],
	] as const) {
		test(`${sender}, a move to ${folder}: never all mail of an address`, async () => {
			await store.db.run(sql`delete from address`);
			await store.db.run(
				sql`update message set mailbox_id = ${folder} where message_id = 'moved'`,
			);
			for (const [addressId, stored] of [
				["sender", flags],
				["person", {}],
			] as const) {
				await repo.createAddress({
					addressId,
					accountConfigId: "config",
					localPart: addressId,
					domain: "example.com",
					normalizedEmail: `${addressId}@example.com`,
					normalizedCompound: `${addressId}@example.com`,
					flags: stored,
				});
			}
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
				rowsRead > 0 && rowsRead < OTHER_MAILS,
				`read ${rowsRead} rows`,
			);
			const isMarked = async (addressId: string) =>
				(await repo.getAddress("config", addressId)).flags?.junkOnly?.value ===
				true;
			assert.equal(await isMarked("sender"), isWithheld);
			assert.equal(await isMarked("person"), false);
		});
	}
});
