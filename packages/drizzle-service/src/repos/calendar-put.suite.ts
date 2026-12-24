import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
	prepareCalendarObject,
	provisionDefaultCalendar,
	putCalendarObject,
	refreshCalendarSubscription,
} from "@remit/calendar-service";
import type {
	CalendarCollectionItem,
	CalendarCommitReport,
	CalendarRepositories,
	CalendarWrite,
	ICalendarStore,
} from "@remit/data-ports";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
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

/** A feed that is stored in three parts. */
const feedOf = (summary: string, uidPrefix = ""): string =>
	[
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		...Array.from({ length: 40 }, (_, index) => [
			"BEGIN:VEVENT",
			`UID:${uidPrefix}${index}@example.com`,
			"DTSTART:20261010T140000Z",
			`SUMMARY:${summary}`,
			`DESCRIPTION:${"text ".repeat(12_000)}`,
			"END:VEVENT",
		]).flat(),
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
				CalendarOvertakenError,
			);
			await assert.rejects(
				commitAsReadAt({ syncSequence: 1 }),
				CalendarOvertakenError,
			);
			await assert.rejects(
				commitAsReadAt({ subscriptionFetchedAt: 1 }),
				CalendarOvertakenError,
			);
			assert.equal(await stored(), 0);

			await commitAsReadAt({});
			assert.equal(await stored(), 1);
			await assert.rejects(commitAsReadAt({}), CalendarOvertakenError);

			await store.repos.calendarCollection.update(accountConfigId, calendarId, {
				subscriptionEnabled: false,
			});
			await assert.rejects(
				commitAsReadAt({ syncSequence: 1 }),
				CalendarOvertakenError,
			);

			await store.repos.calendarCollection.delete(accountConfigId, calendarId);
			await assert.rejects(
				commitAsReadAt({ syncSequence: 1 }),
				CalendarOvertakenError,
			);
		});

		describe("a subscribed feed in parts", () => {
			const subscribe = (urlSegment: string) =>
				store.repos.calendarCollection.create({
					accountConfigId: ACCOUNT_CONFIG_ID,
					urlSegment,
					displayName: urlSegment,
					source: "Subscribed",
					subscriptionUrl: "https://calendar.example/feed.ics",
					subscriptionEnabled: true,
				});
			const asStored = ({ calendarId }: CalendarCollectionItem) =>
				store.repos.calendarCollection.get(ACCOUNT_CONFIG_ID, calendarId);
			const refresh = async (
				calendar: CalendarCollectionItem,
				feed: string,
				now: number,
				into: ICalendarStore = store,
			) =>
				refreshCalendarSubscription(
					into,
					await asStored(calendar),
					now,
					async () => new Response(feed),
				);
			const beforeCommit = (
				nth: number,
				run: () => Promise<unknown>,
			): ICalendarStore => {
				let commits = 0;
				return {
					repos: store.repos,
					commit: async (writes) => {
						commits += 1;
						if (commits === nth) await run();
						return store.commit(writes);
					},
				};
			};
			const summariesOf = async ({ calendarId }: CalendarCollectionItem) => {
				const counts: Record<string, number> = {};
				const events =
					await store.repos.calendarObject.listByCalendar(calendarId);
				for (const { summary } of events) {
					counts[summary] = (counts[summary] ?? 0) + 1;
				}
				return counts;
			};
			const readTimes = async (calendar: CalendarCollectionItem) => {
				const { subscriptionCheckedAt, subscriptionFetchedAt } =
					await asStored(calendar);
				return { subscriptionCheckedAt, subscriptionFetchedAt };
			};
			const readAt = (at: number) => ({
				subscriptionCheckedAt: at,
				subscriptionFetchedAt: at,
			});

			test("loses nothing when it stops halfway, and the next look finishes", async () => {
				const calendar = await subscribe("halfway");
				await refresh(calendar, feedOf("Old"), 1_000);
				// The provider gave every event a new UID.
				const renamed = feedOf("New", "new-");
				const stopping = beforeCommit(3, async () => {
					throw new Error("the host stopped");
				});

				await assert.rejects(
					refresh(calendar, renamed, 2_000, stopping),
					/the host stopped/,
				);

				const halfway = await summariesOf(calendar);
				assert.equal(halfway.Old, 40);
				assert.ok(halfway.New > 0 && halfway.New < 40, `${halfway.New}`);
				assert.deepEqual(await readTimes(calendar), readAt(1_000));

				await refresh(calendar, renamed, 3_000);
				assert.deepEqual(await summariesOf(calendar), { New: 40 });
				assert.deepEqual(await readTimes(calendar), readAt(3_000));
			});

			test("never puts events that were read earlier over later ones", async () => {
				const calendar = await subscribe("late-answer");

				await assert.rejects(
					refreshCalendarSubscription(store, calendar, 1_000, async () => {
						await refresh(calendar, feedOf("Late"), 2_000);
						return new Response(feedOf("Early"));
					}),
					/stored by another read/,
				);

				assert.deepEqual(await summariesOf(calendar), { Late: 40 });
				assert.deepEqual(await readTimes(calendar), readAt(2_000));
			});

			test("stops when another refresh takes over between two parts", async () => {
				const calendar = await subscribe("taken-over");
				const overtaken = beforeCommit(2, () =>
					refresh(calendar, feedOf("Late"), 2_000),
				);

				await assert.rejects(
					refresh(calendar, feedOf("Early"), 1_000, overtaken),
					CalendarOvertakenError,
				);

				assert.deepEqual(await summariesOf(calendar), { Late: 40 });
				assert.deepEqual(await readTimes(calendar), readAt(2_000));
			});

			test("fails a later refresh that meets an earlier one, so it is asked again", async () => {
				const calendar = await subscribe("met-halfway");
				let halfway = calendar;
				const earlier = beforeCommit(2, async () => {
					halfway = await asStored(calendar);
				});
				await refresh(calendar, feedOf("Early"), 1_000, earlier);
				assert.notEqual(halfway.syncSequence, 0);

				await assert.rejects(
					refreshCalendarSubscription(
						store,
						halfway,
						2_000,
						async () => new Response(feedOf("Late")),
					),
					/stored by another read/,
				);
				assert.deepEqual(await readTimes(calendar), readAt(1_000));

				await refresh(calendar, feedOf("Late"), 2_000);
				assert.deepEqual(await summariesOf(calendar), { Late: 40 });
				assert.deepEqual(await readTimes(calendar), readAt(2_000));
			});

			test("counts as checked when another refresh stored the same events", async () => {
				const calendar = await subscribe("same-events");
				await refresh(calendar, feedOf("Same"), 1_000);

				await refreshCalendarSubscription(
					store,
					calendar,
					2_000,
					async () => new Response(feedOf("Same")),
				);

				assert.deepEqual(await readTimes(calendar), readAt(2_000));
			});

			test("reads a feed that is stored whole only once", async () => {
				const calendar = await subscribe("read-once");
				await refresh(calendar, feedOf("Same"), 1_000);

				const again = await refresh(calendar, feedOf("Same"), 2_000);
				assert.ok(again.ok);
				assert.equal(again.value.unchanged, 0);
				assert.deepEqual(await readTimes(calendar), readAt(2_000));

				await refresh(calendar, feedOf("Later"), 3_000);
				assert.deepEqual(await summariesOf(calendar), { Later: 40 });
			});

			test("goes back to the first feed when another one was stored halfway", async () => {
				const calendar = await subscribe("halfway-and-back");
				await refresh(calendar, feedOf("First"), 1_000);
				const stopping = beforeCommit(2, async () => {
					throw new Error("the process stopped");
				});
				await assert.rejects(
					refresh(calendar, feedOf("Second"), 2_000, stopping),
				);
				const halfway = await summariesOf(calendar);
				assert.ok(halfway.First && halfway.Second);

				await refresh(calendar, feedOf("First"), 3_000);
				assert.deepEqual(await summariesOf(calendar), { First: 40 });
			});

			test("puts no error on a calendar that was stored since", async () => {
				const calendar = await subscribe("no-error");

				await assert.rejects(
					refreshCalendarSubscription(store, calendar, 1_000, async () => {
						await refresh(calendar, feedOf("Late"), 2_000);
						return new Response("unavailable", { status: 503 });
					}),
					/stored by another read/,
				);

				assert.equal((await asStored(calendar)).subscriptionError, "");
				assert.deepEqual(await readTimes(calendar), readAt(2_000));
			});
		});
	});
};
