import { calendarStoreConformance } from "@remit/data-ports/conformance";
import { ConnectionState } from "@remit/domain-enums";
import type { RepositoryDb } from "../db.js";
import { randomId } from "../id.js";
import { accountTable } from "../schema/i4-account-config.js";
import { composeSqliteRepositories } from "../sqlite-repositories.js";
import { savedAccountConfig } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import { messageObjectsInMemory } from "./message-objects.js";

export const calendarStoreSuite = (open: OpenTestStores): void => {
	let db: RepositoryDb;
	let close: () => Promise<void>;

	calendarStoreConformance({
		createStore: async () => {
			const opened = await open();
			db = opened.stores.app.db;
			close = opened.close;
			return composeSqliteRepositories(opened.stores, messageObjectsInMemory())
				.calendarStore;
		},
		saveAccount: async ({ deletedAt = null, ...account }) => {
			await savedAccountConfig(db, account.accountConfigId);
			const row = { ...account, deletedAt, updatedAt: Date.now() };
			await db
				.insert(accountTable)
				.values({
					...row,
					username: "person@example.com",
					email: "person@example.com",
					imapHost: "imap.example.com",
					imapPort: 993,
					imapTls: true,
					imapStartTls: false,
					isActive: true,
					connectionState: ConnectionState.Authenticated,
					createdAt: Date.now(),
				})
				.onConflictDoUpdate({ target: accountTable.accountId, set: row });
		},
		teardown: () => close(),
		makeId: () => randomId(),
	});
};
