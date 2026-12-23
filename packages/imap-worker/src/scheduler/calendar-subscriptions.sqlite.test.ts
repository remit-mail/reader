import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalendarFeedFetcher } from "@remit/calendar-service";
import type { CalendarCollectionItem } from "@remit/data-ports";
import { CalendarSource } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import { openStore } from "../test-helpers/test-world.js";
import {
	buildCalendarSubscriptionRefresh,
	refreshDueCalendarSubscriptions,
} from "./calendar-subscriptions.js";

const INTERVAL_MS = 15 * 60 * 1000;
const NOW = 1_800_000_000_000;

const FEED = `${[
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"PRODID:-//Example//Published Calendar//EN",
	"BEGIN:VEVENT",
	"UID:ferry@calendar.example",
	"DTSTAMP:20260901T000000Z",
	"DTSTART:20260908T070000Z",
	"DTEND:20260908T080000Z",
	"SUMMARY:Ferry crossing",
	"END:VEVENT",
	"END:VCALENDAR",
].join("\r\n")}\r\n`;

const logged = (): { log: Logger; lines: string[] } => {
	const lines: string[] = [];
	const capture = (...args: unknown[]) => {
		lines.push(JSON.stringify(args));
	};
	const log = {
		info: capture,
		warn: capture,
		error: capture,
		debug: capture,
		fatal: capture,
		trace: capture,
		child: () => log,
	} as unknown as Logger;
	return { log, lines };
};

type Client = Awaited<ReturnType<typeof openStore>>["client"];

const subscription = async (
	client: Client,
	urlSegment: string,
	checkedAt: number,
): Promise<CalendarCollectionItem> => {
	const created = await client.calendarCollection.create({
		accountConfigId: "account-config-1",
		urlSegment,
		displayName: urlSegment,
		source: CalendarSource.Subscribed,
		subscriptionUrl: `https://calendar.example/${urlSegment}/private-feedfacecafe.ics`,
		subscriptionEnabled: true,
	});
	return client.calendarCollection.update(
		created.accountConfigId,
		created.calendarId,
		{ subscriptionCheckedAt: checkedAt },
	);
};

const recording =
	(asked: string[], answer: (url: string) => Response): CalendarFeedFetcher =>
	async (url) => {
		asked.push(url);
		return answer(url);
	};

describe("refreshDueCalendarSubscriptions", () => {
	it("fetches the subscriptions that are due and skips the rest", async (t) => {
		const { client, close } = await openStore();
		t.after(close);
		const due = await subscription(client, "due", NOW - INTERVAL_MS);
		await subscription(client, "fresh", NOW - 60_000);
		const paused = await subscription(client, "paused", 0);
		await client.calendarCollection.update(
			paused.accountConfigId,
			paused.calendarId,
			{ subscriptionEnabled: false },
		);
		const asked: string[] = [];

		const tally = await refreshDueCalendarSubscriptions(
			{
				calendarCollection: client.calendarCollection,
				calendarStore: client.calendarStore,
				log: logged().log,
				fetcher: recording(asked, () => new Response(FEED, { status: 200 })),
			},
			NOW,
			INTERVAL_MS,
		);

		assert.deepEqual(asked, [due.subscriptionUrl]);
		assert.deepEqual(tally, { refreshed: 1, failed: 0, notDue: 1 });
		const objects = await client.calendarObject.listByCalendar(due.calendarId);
		assert.deepEqual(
			objects.map((object) => object.summary),
			["Ferry crossing"],
		);
	});

	it("leaves out a feed larger than the host takes", async (t) => {
		const { client, close } = await openStore();
		t.after(close);
		const large = await subscription(client, "large", 0);
		const refresh = buildCalendarSubscriptionRefresh(client, logged().log, {
			fetcher: recording([], () => new Response(FEED.padEnd(150_000))),
			maxFeedBytes: 0.1 * 1024 * 1024,
		});

		const tally = await refresh(NOW, INTERVAL_MS);

		assert.equal(tally.failed, 1);
		assert.deepEqual(
			await client.calendarObject.listByCalendar(large.calendarId),
			[],
		);
	});

	it("counts a feed that fails, keeps refreshing the others, and never logs an address", async (t) => {
		const { client, close } = await openStore();
		t.after(close);
		const broken = await subscription(client, "broken", 0);
		const working = await subscription(client, "working", 0);
		const { log, lines } = logged();

		const tally = await refreshDueCalendarSubscriptions(
			{
				calendarCollection: client.calendarCollection,
				calendarStore: client.calendarStore,
				log,
				fetcher: recording([], (url) =>
					url === broken.subscriptionUrl
						? new Response("gone", { status: 410 })
						: new Response(FEED, { status: 200 }),
				),
			},
			NOW,
			INTERVAL_MS,
		);

		assert.deepEqual(tally, { refreshed: 1, failed: 1, notDue: 0 });
		const stored = await client.calendarCollection.get(
			broken.accountConfigId,
			broken.calendarId,
		);
		assert.equal(stored.subscriptionError, "the feed answered HTTP 410");
		assert.equal(stored.subscriptionCheckedAt, NOW);
		const refreshed = await client.calendarCollection.get(
			working.accountConfigId,
			working.calendarId,
		);
		assert.equal(refreshed.subscriptionFetchedAt, NOW);
		assert.ok(lines.some((line) => line.includes(broken.calendarId)));
		assert.equal(
			lines.some((line) => line.includes("private-feedfacecafe")),
			false,
		);
	});

	for (const [answer, response] of [
		["events", () => new Response(FEED)],
		["an error", () => new Response("gone", { status: 410 })],
	] as const) {
		it(`writes nothing when a feed answers ${answer} after its subscription was replaced or removed`, async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: NOW });
			const { client, close } = await openStore();
			t.after(close);
			const { calendarCollection, calendarObject, calendarStore } = client;
			const replaced = await subscription(client, "replaced", 0);
			const removed = await subscription(client, "removed", 0);
			const { accountConfigId } = replaced;

			await refreshDueCalendarSubscriptions(
				{
					calendarCollection,
					calendarStore,
					log: logged().log,
					fetcher: async (url) => {
						const { calendarId, urlSegment } =
							url === replaced.subscriptionUrl ? replaced : removed;
						await calendarCollection.delete(accountConfigId, calendarId);
						if (urlSegment === "replaced") {
							await calendarCollection.create({
								accountConfigId,
								urlSegment,
								displayName: "Another feed",
								source: CalendarSource.Subscribed,
								subscriptionUrl: "https://calendar.example/another.ics",
								subscriptionEnabled: true,
							});
						}
						return response();
					},
				},
				NOW,
				INTERVAL_MS,
			);

			const [left, ...others] =
				await calendarCollection.listByAccountConfig(accountConfigId);
			assert.deepEqual(others, []);
			assert.equal(left?.displayName, "Another feed");
			assert.equal(left?.subscriptionCheckedAt, 0);
			assert.equal(left?.subscriptionError, "");
			for (const { calendarId } of [replaced, removed]) {
				assert.deepEqual(await calendarObject.listByCalendar(calendarId), []);
			}
		});
	}
});
