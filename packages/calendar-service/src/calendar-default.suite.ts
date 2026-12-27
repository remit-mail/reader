import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ICalendarStore } from "@remit/data-ports";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
} from "@remit/drizzle-service";
import { savedAccountConfig } from "@remit/drizzle-service/test-sqlite";
import { provisionDefaultCalendar } from "./put.js";
import type { OpenTestStores } from "./test-store.js";

const ACCOUNT_CONFIG_ID = "account-config-default";

export const calendarDefaultSuite = (open: OpenTestStores): void => {
	describe("provisioning the default calendar", () => {
		let close: () => Promise<void>;
		let store: ICalendarStore;

		before(async () => {
			const opened = await open();
			close = opened.close;
			await savedAccountConfig(opened.stores.app.db, ACCOUNT_CONFIG_ID);
			store = composeSqliteRepositories(
				opened.stores,
				messageObjectsInMemory(),
			).calendarStore;
		});

		after(() => close());

		test("leaves one calendar behind when several first reads arrive together", async () => {
			const provisioned = await Promise.all(
				Array.from({ length: 8 }, () =>
					provisionDefaultCalendar(store, ACCOUNT_CONFIG_ID),
				),
			);

			const ids = new Set(
				provisioned.map((collection) => collection.calendarId),
			);
			assert.equal(ids.size, 1, "every caller was handed the same calendar");

			const rows =
				await store.repos.calendarCollection.listByAccountConfig(
					ACCOUNT_CONFIG_ID,
				);
			assert.equal(rows.length, 1);
			assert.equal(rows[0]?.urlSegment, "default");
			assert.equal(
				rows[0]?.syncSequence,
				0,
				"a losing provision did not reset a collection the winner may already have written to",
			);
		});

		test("a later provision returns the stored collection rather than resetting it", async () => {
			const repo = store.repos.calendarCollection;
			const [before] = await repo.listByAccountConfig(ACCOUNT_CONFIG_ID);
			assert.ok(before);
			await repo.bumpSyncSequence(ACCOUNT_CONFIG_ID, before.calendarId);

			const again = await provisionDefaultCalendar(
				store,
				ACCOUNT_CONFIG_ID,
				"A different name",
			);

			assert.equal(again.calendarId, before.calendarId);
			assert.equal(again.displayName, before.displayName);
			assert.equal(again.syncSequence, 1);
		});
	});
};
