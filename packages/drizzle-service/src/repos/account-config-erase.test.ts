import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq, getTableColumns } from "drizzle-orm";
import {
	getTableConfig,
	type SQLiteColumn,
	SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { type SqliteStores, syncStores } from "../databases.js";
import type { Db } from "../db.js";
import * as appTables from "../schema-sets/app.js";
import * as mailTables from "../schema-sets/mail.js";
import type { SqliteHandle } from "../sqlite.js";
import { createTestDb } from "../test-db.js";
import { sharedDatabases } from "../test-sqlite.js";
import {
	eraseAccountConfigAppRows,
	runDrizzleAccountConfigErase,
} from "./account-config-erase.js";

const log = { info: () => {} };

const ERASED = "cfg-erased";
const KEPT = "cfg-kept";
const DELETED_AT = 1_700_000_000_000;

const ownerIdsOf = (tenant: string): Record<string, string> => ({
	account_config_id: tenant,
	account_id: `${tenant}-account`,
	mailbox_id: `${tenant}-mailbox`,
	message_id: `${tenant}-message`,
	calendar_id: `${tenant}-calendar`,
});

interface Owned {
	readonly name: string;
	readonly table: SQLiteTable;
	readonly ownerColumn: SQLiteColumn;
}

const owned: Owned[] = Object.entries({ ...appTables, ...mailTables }).flatMap(
	([name, table]) => {
		if (!(table instanceof SQLiteTable)) return [];
		const ownerKeys = Object.keys(ownerIdsOf(ERASED));
		const ownerColumn = ownerKeys
			.map((key) =>
				getTableConfig(table).columns.find((column) => column.name === key),
			)
			.find((column) => column !== undefined);
		return ownerColumn === undefined ? [] : [{ name, table, ownerColumn }];
	},
);

const fillerOf = (column: SQLiteColumn, tenant: string): unknown => {
	const [type, constraint] = column.dataType.split(" ");
	if (type === "number") return 1;
	if (type === "boolean") return false;
	if (constraint === "json") return {};
	if (constraint === "buffer") return Buffer.from(tenant);
	return `${tenant}-${column.name}`;
};

const rowOf = (table: SQLiteTable, tenant: string): Record<string, unknown> => {
	const ownerIds = ownerIdsOf(tenant);
	return Object.fromEntries(
		Object.entries(getTableColumns(table)).flatMap(([key, column]) => {
			const ownerId = ownerIds[column.name];
			if (ownerId !== undefined) return [[key, ownerId]];
			if (column.notNull && !column.hasDefault)
				return [[key, fillerOf(column, tenant)]];
			return [];
		}),
	);
};

const countOf = async (
	db: Db,
	{ table, ownerColumn }: Owned,
	tenant: string,
): Promise<number> => {
	const ownerId = ownerIdsOf(tenant)[ownerColumn.name] ?? "";
	return (await db.select().from(table).where(eq(ownerColumn, ownerId))).length;
};

describe("runDrizzleAccountConfigErase", () => {
	let db: Db;
	let immediate: SqliteHandle["immediate"];
	let close: () => Promise<void>;
	let stores: SqliteStores;

	before(async () => {
		({ db, immediate, close } = await createTestDb());
		for (const tenant of [ERASED, KEPT]) {
			for (const { table } of owned) {
				await db.insert(table).values(rowOf(table, tenant) as never);
			}
		}
		stores = syncStores(sharedDatabases({ db, immediate }), NODE_SQLITE_LIMITS);
		await db
			.update(appTables.accountConfigs)
			.set({ deletedAt: DELETED_AT })
			.where(eq(appTables.accountConfigs.accountConfigId, ERASED));
		await runDrizzleAccountConfigErase(
			stores,
			{ accountConfigId: ERASED, deletedAt: DELETED_AT },
			log,
		);
	});

	after(async () => {
		await close();
	});

	test("leaves no row of the erased account config in any table it owns", async () => {
		for (const entry of owned) {
			const expected = entry.table === appTables.accountConfigs ? 1 : 0;
			assert.equal(
				await countOf(db, entry, ERASED),
				expected,
				`${entry.name} keeps rows of the erased account config`,
			);
		}
	});

	const erasedRow = (table: SQLiteTable, ids: Record<string, string>) =>
		db.insert(table).values({ ...rowOf(table, ERASED), ...ids } as never);

	const mailOf = (messageId: string) =>
		db
			.select()
			.from(mailTables.messageRecords)
			.where(eq(mailTables.messageRecords.messageId, messageId));

	/** Another process gets its turn right before each write to the mail database. */
	const eraseBeside = (turn: (write: number) => PromiseLike<unknown>) => {
		let writes = 0;
		return runDrizzleAccountConfigErase(
			{
				...stores,
				mail: {
					...stores.mail,
					batch: async (items) => {
						writes += 1;
						await turn(writes);
						return stores.mail.batch(items);
					},
				},
			},
			{ accountConfigId: ERASED, deletedAt: DELETED_AT },
			log,
		);
	};

	test("keeps a mail that a folder leads to again when it is deleted", async () => {
		const messageId = `${ERASED}-late`;
		const mailboxId = `${KEPT}-late`;
		await erasedRow(mailTables.messageRecords, { messageId, mailboxId });
		await erasedRow(mailTables.threadMessages, { messageId, mailboxId });

		await eraseBeside(async (write) => {
			if (write !== 2) return;
			await erasedRow(mailTables.mailboxes, {
				mailboxId,
				accountId: mailboxId,
			});
		});

		assert.equal((await mailOf(messageId)).length, 1);
	});

	test("takes a mail along that a job puts back in a folder that is gone", async () => {
		const messageId = `${ERASED}-back`;
		const mailboxId = `${ERASED}-back`;
		await erasedRow(appTables.accounts, {});
		await erasedRow(mailTables.mailboxes, { mailboxId });
		await erasedRow(mailTables.messageRecords, { messageId, mailboxId });
		await erasedRow(mailTables.threadMessages, { messageId, mailboxId });

		await eraseBeside(async (write) => {
			if (write !== 1) return;
			await db
				.update(mailTables.messageRecords)
				.set({ mailboxId: "gone" })
				.where(eq(mailTables.messageRecords.messageId, messageId));
		});

		assert.deepEqual(await mailOf(messageId), []);
	});

	test("keeps every row when the mark is of another removal, or gone", async () => {
		for (const deletedAt of [DELETED_AT + 1, null]) {
			await db
				.update(appTables.accountConfigs)
				.set({ deletedAt })
				.where(eq(appTables.accountConfigs.accountConfigId, KEPT));
			const removal = { accountConfigId: KEPT, deletedAt: DELETED_AT };
			await runDrizzleAccountConfigErase(stores, removal, log);
			await eraseAccountConfigAppRows(stores.app, removal, [`${KEPT}-account`]);
			for (const entry of owned) {
				assert.equal(await countOf(db, entry, KEPT), 1, entry.name);
			}
		}
	});

	test("keeps every row of another account config", async () => {
		for (const entry of owned) {
			assert.equal(
				await countOf(db, entry, KEPT),
				1,
				`${entry.name} lost rows of another account config`,
			);
		}
	});
});
