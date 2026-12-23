import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
	prepareCalendarObject,
	provisionDefaultCalendar,
	putCalendarObject,
} from "@remit/calendar-service";
import type {
	CalendarCommitReport,
	CalendarRepositories,
	CalendarWrite,
	ICalendarStore,
} from "@remit/data-ports";
import type { RepositoryDb } from "../db.js";
import {
	calendarEventIndexTable,
	calendarObjectTable,
	calendarTable,
} from "../schema.js";
import { composeSqliteRepositories } from "../sqlite-repositories.js";
import { failedWith } from "../test-error.js";
import type { OpenTestStores } from "../test-stores.js";
import { messageObjectsInMemory } from "./message-objects.js";

const ACCOUNT_CONFIG_ID = "account-config-1";

const RESOURCE = [
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"BEGIN:VEVENT",
	"UID:atomic@example.com",
	"DTSTART:20260826T090000Z",
	"DTEND:20260826T100000Z",
	"SUMMARY:Quarterly review",
	"RRULE:FREQ=WEEKLY;COUNT=3",
	"END:VEVENT",
	"END:VCALENDAR",
	"",
].join("\r\n");

/**
 * Appends a write that fails to every commit: a resource put into a collection
 * that does not exist, which the store refuses at its last statement. Every
 * statement of the real write set has run by then, so a failure there is the
 * case that proves the boundary.
 */
class FailingLastWriteStore implements ICalendarStore {
	constructor(private inner: ICalendarStore) {}

	get repos(): CalendarRepositories {
		return this.inner.repos;
	}

	async commit(
		writes: readonly CalendarWrite[],
	): Promise<CalendarCommitReport> {
		const orphan = await prepareCalendarObject(
			{ timezone: "" },
			{
				accountConfigId: ACCOUNT_CONFIG_ID,
				calendarId: "no-such-calendar",
				resourceName: "orphan.ics",
				icalData: RESOURCE,
			},
		);
		assert.ok(orphan.ok);
		return this.inner.commit([...writes, orphan.value]);
	}
}

export const calendarPutSuite = (open: OpenTestStores): void => {
	describe("the calendar write path against sqlite", () => {
		let db: RepositoryDb;
		let close: () => Promise<void>;
		let store: ICalendarStore;
		let calendarId: string;

		before(async () => {
			const opened = await open();
			db = opened.stores.app.db;
			close = opened.close;
			store = composeSqliteRepositories(
				opened.stores,
				messageObjectsInMemory(),
			).calendarStore;
			const collection = await provisionDefaultCalendar(
				store,
				ACCOUNT_CONFIG_ID,
			);
			calendarId = collection.calendarId;
		});

		after(() => close());

		const objects = () => db.select().from(calendarObjectTable);
		const occurrences = () => db.select().from(calendarEventIndexTable);

		test("writes the object, its occurrences and the sequence bump together", async () => {
			const result = await putCalendarObject(store, {
				accountConfigId: ACCOUNT_CONFIG_ID,
				calendarId,
				resourceName: "review.ics",
				icalData: RESOURCE,
			});

			assert.ok(result.ok);
			assert.equal(result.value.icalData, RESOURCE);
			assert.equal(
				(await objects())[0]?.icalData,
				RESOURCE,
				"the stored row holds the input bytes, CRLF and all",
			);
			assert.equal(result.value.syncSequence, 1);
			assert.equal((await objects()).length, 1);
			assert.equal(
				(await occurrences()).filter(
					(row) => row.calendarObjectId === result.value.calendarObjectId,
				).length,
				3,
			);
		});

		test("a failing write in the batch leaves no object behind", async () => {
			const before = await objects();

			await assert.rejects(
				putCalendarObject(new FailingLastWriteStore(store), {
					accountConfigId: ACCOUNT_CONFIG_ID,
					calendarId,
					resourceName: "doomed.ics",
					icalData: RESOURCE,
				}),
				failedWith(/NOT NULL constraint failed/),
			);

			const after = await objects();
			assert.equal(after.length, before.length);
			assert.equal(
				after.some((row) => row.resourceName === "doomed.ics"),
				false,
			);
		});

		test("a failing write in the batch leaves the collection's sequence where it was", async () => {
			const [before] = await db.select().from(calendarTable);

			await assert.rejects(
				putCalendarObject(new FailingLastWriteStore(store), {
					accountConfigId: ACCOUNT_CONFIG_ID,
					calendarId,
					resourceName: "doomed-again.ics",
					icalData: RESOURCE,
				}),
				failedWith(/NOT NULL constraint failed/),
			);

			const [after] = await db.select().from(calendarTable);
			assert.equal(after?.syncSequence, before?.syncSequence);
		});

		test("a refused resource writes nothing at all", async () => {
			const before = await objects();
			const [collectionBefore] = await db.select().from(calendarTable);

			const result = await putCalendarObject(store, {
				accountConfigId: ACCOUNT_CONFIG_ID,
				calendarId,
				resourceName: "backwards.ics",
				icalData: [
					"BEGIN:VCALENDAR",
					"VERSION:2.0",
					"BEGIN:VEVENT",
					"UID:backwards@example.com",
					"DTSTART:20260826T100000Z",
					"DTEND:20260826T090000Z",
					"END:VEVENT",
					"END:VCALENDAR",
					"",
				].join("\r\n"),
			});

			assert.ok(!result.ok);
			assert.equal(result.error.code, "BackwardsEnd");
			assert.equal((await objects()).length, before.length);
			const [collectionAfter] = await db.select().from(calendarTable);
			assert.equal(
				collectionAfter?.syncSequence,
				collectionBefore?.syncSequence,
			);
		});

		test("rewriting a resource replaces its occurrences rather than adding to them", async () => {
			const first = await putCalendarObject(store, {
				accountConfigId: ACCOUNT_CONFIG_ID,
				calendarId,
				resourceName: "shrinking.ics",
				icalData: RESOURCE,
			});
			assert.ok(first.ok);

			const second = await putCalendarObject(store, {
				accountConfigId: ACCOUNT_CONFIG_ID,
				calendarId,
				resourceName: "shrinking.ics",
				icalData: RESOURCE.replace("COUNT=3", "COUNT=1"),
			});
			assert.ok(second.ok);

			assert.equal(second.value.calendarObjectId, first.value.calendarObjectId);
			assert.equal(
				(await occurrences()).filter(
					(row) => row.calendarObjectId === second.value.calendarObjectId,
				).length,
				1,
			);
		});

		test("commits a feed only for the subscription that was read", async () => {
			const subscription = await store.repos.calendarCollection.create({
				accountConfigId: ACCOUNT_CONFIG_ID,
				urlSegment: "subscribed",
				displayName: "Subscribed",
				source: "Subscribed",
				subscriptionUrl: "https://calendar.example/feed.ics",
				subscriptionEnabled: true,
			});
			const { accountConfigId, calendarId } = subscription;
			const put = await prepareCalendarObject(subscription, {
				accountConfigId,
				calendarId,
				resourceName: "feed.ics",
				icalData: RESOURCE,
			});
			assert.ok(put.ok);
			const read = {
				createdAt: subscription.createdAt,
				syncSequence: 0,
				subscriptionFetchedAt: 0,
			};
			const commitAsReadAt = (asRead: Partial<typeof read>) =>
				store.commit([
					{
						kind: "RequireSubscription",
						accountConfigId,
						calendarId,
						...read,
						...asRead,
					},
					put.value,
				]);
			const stored = async () =>
				(await store.repos.calendarObject.listByCalendar(calendarId)).length;

			await assert.rejects(
				commitAsReadAt({ createdAt: subscription.createdAt - 1 }),
			);
			await assert.rejects(commitAsReadAt({ syncSequence: 1 }));
			await assert.rejects(commitAsReadAt({ subscriptionFetchedAt: 1 }));
			assert.equal(await stored(), 0);

			await commitAsReadAt({});
			assert.equal(await stored(), 1);
			await assert.rejects(commitAsReadAt({}), "it was stored since");

			await store.repos.calendarCollection.update(accountConfigId, calendarId, {
				subscriptionEnabled: false,
			});
			await assert.rejects(commitAsReadAt({ syncSequence: 1 }));
		});
	});
};
