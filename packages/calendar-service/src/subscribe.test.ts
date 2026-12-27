import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CalendarCollectionItem } from "@remit/data-ports";
import { CalendarSource } from "@remit/domain-enums";
import { ical } from "./fixtures.js";
import { parseCalendar } from "./parse.js";
import {
	type CalendarFeedFetcher,
	fetchCalendarFeed,
	readSubscriptionUrl,
	refreshCalendarSubscription,
	splitCalendarFeed,
	writeCalendarFeed,
} from "./subscribe.js";
import { TestCalendarStore } from "./test-store.js";
import { listCalendarInstances } from "./window.js";

const ACCOUNT_CONFIG_ID = "account-config-1";
const SECRET_URL =
	"https://calendar.example/calendar/ical/harbour%40example.com/private-5f1c0ffee/basic.ics";
const GOOGLE_FEED = readFileSync(
	new URL("./feeds/google-secret-address.ics", import.meta.url),
	"utf8",
);
const WINDOW = {
	from: "2026-10-01T00:00:00Z",
	to: "2026-11-16T00:00:00Z",
};

const answering =
	(body: string, init: ResponseInit = {}): CalendarFeedFetcher =>
	async () =>
		new Response(body, init);

const subscribed = async (): Promise<{
	store: TestCalendarStore;
	collection: CalendarCollectionItem;
}> => {
	const store = await TestCalendarStore.open(ACCOUNT_CONFIG_ID);
	const collection = await store.repos.calendarCollection.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		urlSegment: "harbour-rota",
		displayName: "Harbour rota",
		source: CalendarSource.Subscribed,
		subscriptionUrl: SECRET_URL,
		subscriptionEnabled: true,
	});
	return { store, collection };
};

/** The subscription as a refresh finds it before it fetches. */
const asStored = (
	store: TestCalendarStore,
	collection: CalendarCollectionItem,
): Promise<CalendarCollectionItem> =>
	store.repos.calendarCollection.get(ACCOUNT_CONFIG_ID, collection.calendarId);

const drawn = async (
	store: TestCalendarStore,
	collection: CalendarCollectionItem,
) => {
	const current = await store.repos.calendarCollection.get(
		ACCOUNT_CONFIG_ID,
		collection.calendarId,
	);
	const instances = await listCalendarInstances(
		store.repos,
		[current],
		WINDOW,
		new Set(),
	);
	return instances.map((instance) => ({
		summary: instance.summary,
		startAt: instance.startAt,
		allDay: instance.allDay,
		status: instance.status,
	}));
};

const writeFeed = async (
	store: TestCalendarStore,
	collection: CalendarCollectionItem,
	feed: string,
	now: number,
) => {
	const split = await splitCalendarFeed(feed);
	assert.ok(split.ok);
	return writeCalendarFeed(
		store,
		await asStored(store, collection),
		split.value,
		now,
	);
};

describe("readSubscriptionUrl", () => {
	it("reads webcal as the same address over https", () => {
		const url = readSubscriptionUrl(
			"  webcal://calendar.example/feeds/rota.ics ",
		);
		assert.deepEqual(url, {
			ok: true,
			value: "https://calendar.example/feeds/rota.ics",
		});
	});

	it("keeps http and https as given", () => {
		assert.deepEqual(readSubscriptionUrl("http://127.0.0.1:8080/a.ics"), {
			ok: true,
			value: "http://127.0.0.1:8080/a.ics",
		});
		assert.deepEqual(readSubscriptionUrl(SECRET_URL), {
			ok: true,
			value: SECRET_URL,
		});
	});

	it("refuses what is not a web address", () => {
		for (const raw of [
			"",
			"calendar.example/rota.ics",
			"ftp://calendar.example/rota.ics",
			"file:///etc/passwd",
			"https://user:secret@calendar.example/rota.ics",
		]) {
			const url = readSubscriptionUrl(raw);
			assert.equal(url.ok, false, raw);
			if (!url.ok) assert.equal(url.error.code, "InvalidSubscriptionUrl");
		}
	});
});

describe("fetchCalendarFeed", () => {
	it("answers the feed's text", async () => {
		const fetched = await fetchCalendarFeed(
			SECRET_URL,
			answering(GOOGLE_FEED, { status: 200 }),
		);
		assert.deepEqual(fetched, { ok: true, value: GOOGLE_FEED });
	});

	it("names the status of a refusal and never the address", async () => {
		const fetched = await fetchCalendarFeed(
			SECRET_URL,
			answering("gone", { status: 404 }),
		);
		assert.deepEqual(fetched, {
			ok: false,
			reason: "the feed answered HTTP 404",
			details: { reason: "http_status", httpStatus: "404" },
		});
	});

	it("names why an address could not be reached, without the address", async () => {
		const fetched = await fetchCalendarFeed(SECRET_URL, async (url) => {
			throw new TypeError("fetch failed", {
				cause: Object.assign(new Error(`connect ECONNREFUSED ${url}`), {
					code: "ECONNREFUSED",
				}),
			});
		});
		assert.deepEqual(fetched, {
			ok: false,
			reason: "the feed could not be reached (ECONNREFUSED)",
			details: { reason: "unreachable" },
		});
	});

	it("says so when the feed does not answer in time", async () => {
		const fetched = await fetchCalendarFeed(SECRET_URL, async () => {
			throw new DOMException("timed out", "TimeoutError");
		});
		assert.deepEqual(fetched, {
			ok: false,
			reason: "the feed did not answer within 30 seconds",
			details: { reason: "timeout" },
		});
	});

	it("stops reading a chunked feed once it passes the cap", async () => {
		let pulled = 0;
		let cancelled = false;
		const chunk = new Uint8Array(1024 * 1024).fill(0x41);
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});

		const fetched = await fetchCalendarFeed(SECRET_URL, async () => {
			const response = new Response(endless, { status: 200 });
			assert.equal(response.headers.get("content-length"), null);
			return response;
		});

		assert.deepEqual(fetched, {
			ok: false,
			reason: "the feed is larger than 10 MB",
			details: { maxMegabytes: "10" },
		});
		assert.equal(cancelled, true);
		assert.ok(pulled <= 12, `read ${pulled} MB of a feed capped at 10`);
	});

	it("takes the largest feed the host says", async () => {
		const refused = {
			ok: false,
			reason: "the feed is larger than 0.5 MB",
			details: { maxMegabytes: "0.5" },
		};
		const read = (length: number, headers?: HeadersInit) =>
			fetchCalendarFeed(
				SECRET_URL,
				answering("x".repeat(length), { status: 200, headers }),
				512 * 1024,
			);

		assert.equal((await read(512 * 1024)).ok, true);
		assert.deepEqual(await read(512 * 1024 + 1), refused);
		assert.deepEqual(await read(1, { "content-length": "600000" }), refused);
	});

	it("refuses a feed larger than it will store", async () => {
		const fetched = await fetchCalendarFeed(
			SECRET_URL,
			answering("x", {
				status: 200,
				headers: { "content-length": String(64 * 1024 * 1024) },
			}),
		);
		assert.deepEqual(fetched, {
			ok: false,
			reason: "the feed is larger than 10 MB",
			details: { maxMegabytes: "10" },
		});
	});
});

describe("splitCalendarFeed", () => {
	it("cuts a feed into one resource per UID, each one the write path accepts", async () => {
		const split = await splitCalendarFeed(GOOGLE_FEED);
		assert.ok(split.ok);
		assert.equal(split.value.unreadable, 0);
		assert.deepEqual(
			split.value.resources.map((resource) => resource.uid),
			[
				"pilot-standup@google.com",
				"quay-offsite@google.com",
				"tide-review@google.com",
			],
		);

		for (const resource of split.value.resources) {
			assert.match(resource.resourceName, /^[0-9a-f]{40}\.ics$/);
			const parsed = await parseCalendar(resource.icalData);
			assert.ok(parsed.ok, resource.uid);
			assert.equal(parsed.value.uid, resource.uid);
		}
	});

	it("keeps a series with its overrides and only the zones it names", async () => {
		const split = await splitCalendarFeed(GOOGLE_FEED);
		assert.ok(split.ok);
		const standup = split.value.resources[0];
		assert.ok(standup);

		const parsed = await parseCalendar(standup.icalData);
		assert.ok(parsed.ok);
		assert.equal(parsed.value.overrides.length, 2);
		assert.deepEqual(
			parsed.value.component
				.getAllSubcomponents("vtimezone")
				.map((zone) => zone.getFirstPropertyValue("tzid")),
			["Europe/Amsterdam"],
		);
		assert.equal(parsed.value.component.hasProperty("method"), false);
		assert.equal(
			parsed.value.component.getFirstPropertyValue("x-wr-calname"),
			"Harbour rota",
		);

		const offsite = split.value.resources[1];
		assert.ok(offsite);
		assert.doesNotMatch(offsite.icalData, /BEGIN:VTIMEZONE/);
	});

	it("names the same resource on every read of the same feed", async () => {
		const first = await splitCalendarFeed(GOOGLE_FEED);
		const second = await splitCalendarFeed(GOOGLE_FEED);
		assert.ok(first.ok && second.ok);
		assert.deepEqual(first.value.resources, second.value.resources);
	});

	it("keeps an event together with what the feed says about it further on", async () => {
		const split = await splitCalendarFeed(
			ical(
				"BEGIN:VCALENDAR",
				"BEGIN:VEVENT",
				"UID:rounds@example.com",
				"DTSTART;TZID=Harbour:20261005T090000",
				"RRULE:FREQ=WEEKLY;COUNT=3",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:other@example.com",
				"DTSTART:20261008T140000Z",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:rounds@example.com",
				"RECURRENCE-ID;TZID=Harbour:20261012T090000",
				"DTSTART;TZID=Harbour:20261012T110000",
				"END:VEVENT",
				"BEGIN:VTIMEZONE",
				"TZID:Harbour",
				"BEGIN:STANDARD",
				"DTSTART:19700101T000000",
				"TZOFFSETFROM:+0200",
				"TZOFFSETTO:+0200",
				"END:STANDARD",
				"END:VTIMEZONE",
				"VERSION:2.0",
				"END:VCALENDAR",
			),
		);
		assert.ok(split.ok);
		assert.equal(split.value.resources.length, 2);
		assert.equal(
			split.value.resources[0]?.icalData,
			[
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VTIMEZONE",
				"TZID:Harbour",
				"BEGIN:STANDARD",
				"DTSTART:19700101T000000",
				"TZOFFSETFROM:+0200",
				"TZOFFSETTO:+0200",
				"END:STANDARD",
				"END:VTIMEZONE",
				"BEGIN:VEVENT",
				"UID:rounds@example.com",
				"DTSTART;TZID=Harbour:20261005T090000",
				"RRULE:FREQ=WEEKLY;COUNT=3",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:rounds@example.com",
				"RECURRENCE-ID;TZID=Harbour:20261012T090000",
				"DTSTART;TZID=Harbour:20261012T110000",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n"),
		);
	});

	it("counts an event with no UID instead of storing it", async () => {
		const split = await splitCalendarFeed(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//Example//Feed//EN",
				"BEGIN:VEVENT",
				"DTSTART:20261008T140000Z",
				"SUMMARY:Nobody's event",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);
		assert.ok(split.ok);
		assert.equal(split.value.resources.length, 0);
		assert.equal(split.value.unreadable, 1);
	});

	it("refuses bytes that are not a calendar", async () => {
		const split = await splitCalendarFeed(
			"<!doctype html><title>Sign in</title>",
		);
		assert.equal(split.ok, false);
	});
});

describe("writeCalendarFeed", () => {
	it("keeps recurrence, a moved and a cancelled instance, all-day and zoned times", async () => {
		const { store, collection } = await subscribed();

		const write = await writeFeed(store, collection, GOOGLE_FEED, 5_000);

		assert.deepEqual(write, {
			paused: false,
			overtaken: false,
			written: 3,
			unchanged: 0,
			removed: 0,
			skipped: 0,
		});
		assert.deepEqual(await drawn(store, collection), [
			{
				summary: "Pilot standup",
				startAt: "2026-10-05T07:00:00Z",
				allDay: false,
				status: "Confirmed",
			},
			{
				summary: "Quay offsite",
				startAt: "2026-10-07T00:00:00Z",
				allDay: true,
				status: "Confirmed",
			},
			{
				summary: "Tide table review",
				startAt: "2026-10-08T14:00:00Z",
				allDay: false,
				status: "Confirmed",
			},
			{
				summary: "Pilot standup (moved)",
				startAt: "2026-10-12T08:00:00Z",
				allDay: false,
				status: "Confirmed",
			},
			{
				summary: "Pilot standup",
				startAt: "2026-10-26T08:00:00Z",
				allDay: false,
				status: "Confirmed",
			},
			{
				summary: "Pilot standup",
				startAt: "2026-11-02T08:00:00Z",
				allDay: false,
				status: "Cancelled",
			},
			{
				summary: "Pilot standup",
				startAt: "2026-11-09T08:00:00Z",
				allDay: false,
				status: "Confirmed",
			},
		]);

		const stored = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(stored.subscriptionCheckedAt, 5_000);
		assert.equal(stored.subscriptionFetchedAt, 5_000);
		assert.equal(stored.subscriptionError, "");
	});

	it("leaves unchanged events alone and removes what the feed dropped", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 5_000);
		const sequenceBefore = (
			await store.repos.calendarCollection.get(
				ACCOUNT_CONFIG_ID,
				collection.calendarId,
			)
		).syncSequence;

		const dropped = GOOGLE_FEED.replace(
			/BEGIN:VEVENT\r\nDTSTART:20261008T140000Z[\s\S]*?END:VEVENT\r\n/,
			"",
		);
		const write = await writeFeed(store, collection, dropped, 9_000);

		assert.deepEqual(write, {
			paused: false,
			overtaken: false,
			written: 0,
			unchanged: 2,
			removed: 1,
			skipped: 0,
		});
		const summaries = (await drawn(store, collection)).map(
			(instance) => instance.summary,
		);
		assert.equal(summaries.includes("Tide table review"), false);
		assert.equal(summaries.length, 6);
		const after = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(after.syncSequence, sequenceBefore + 1);
	});

	it("writes nothing when a second fetch differs only in its export stamps", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 5_000);
		const before = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);

		const restamped = GOOGLE_FEED.replaceAll(
			"DTSTAMP:20260925T120000Z",
			"DTSTAMP:20260926T081500Z",
		);
		const write = await writeFeed(store, collection, restamped, 9_000);

		assert.deepEqual(write, {
			paused: false,
			overtaken: false,
			written: 0,
			unchanged: 3,
			removed: 0,
			skipped: 0,
		});
		const after = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(after.syncSequence, before.syncSequence);
		assert.equal(after.subscriptionFetchedAt, 9_000);
	});

	it("writes nothing for a subscription paused while its feed was read", async () => {
		const { store, collection } = await subscribed();
		await store.repos.calendarCollection.update(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
			{ subscriptionEnabled: false },
		);

		const write = await writeFeed(store, collection, GOOGLE_FEED, 5_000);

		assert.deepEqual(write, {
			paused: true,
			overtaken: false,
			written: 0,
			unchanged: 0,
			removed: 0,
			skipped: 0,
		});
		assert.deepEqual(await drawn(store, collection), []);
		const stored = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(stored.subscriptionFetchedAt, 0);
	});

	it("records the events it could not store and keeps the rest", async () => {
		const { store, collection } = await subscribed();

		const write = await writeFeed(
			store,
			collection,
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//Example//Feed//EN",
				"BEGIN:VEVENT",
				"UID:kept@example.com",
				"DTSTART:20261008T140000Z",
				"DTEND:20261008T150000Z",
				"SUMMARY:Kept",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:backwards@example.com",
				"DTSTART:20261008T140000Z",
				"DTEND:20261008T130000Z",
				"SUMMARY:Backwards",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"DTSTART:20261009T140000Z",
				"SUMMARY:No UID",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:unreadable@example.com",
				"DTSTART:20261010T140000Z",
				"DURATION:an hour or so",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:second@example.com",
				"DTSTART:20261010T140000Z",
				"RRULE:FREQ=DAILY;BYMONTHDAY=-31",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:third@example.com",
				"DTSTART:20261010T140000Z",
				"RRULE:FREQ=DAILY;INTERVAL=1000000000000",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:nested@example.com",
				"DTSTART:20261010T140000Z",
				...Array(5_000).fill("BEGIN:X-PART"),
				...Array(5_000).fill("END:X-PART"),
				"END:VEVENT",
				"END:VCALENDAR",
			),
			7_000,
		);

		assert.equal(write.written, 1);
		assert.equal(write.skipped, 6);
		const stored = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(
			stored.subscriptionError,
			"6 events in the feed could not be stored",
		);
		assert.deepEqual(
			(await drawn(store, collection)).map((instance) => instance.summary),
			["Kept"],
		);
	});

	it("keeps every stored event of a feed whose new ones ask for too much work", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 1_000);
		const before = await drawn(store, collection);
		await writeFeed(
			store,
			collection,
			GOOGLE_FEED.replace(
				"END:VCALENDAR",
				ical(
					...Array.from({ length: 100 }, (_, index) => [
						"BEGIN:VEVENT",
						`UID:${index}@example.com`,
						"DTSTART:20261010T140000Z",
						"RRULE:FREQ=DAILY;INTERVAL=1000000000000",
						"END:VEVENT",
					]).flat(),
					"END:VCALENDAR",
				),
			),
			2_000,
		);

		assert.notEqual(before.length, 0);
		assert.deepEqual(await drawn(store, collection), before);
		const stored = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(stored.subscriptionCheckedAt, 2_000);
		assert.equal(
			stored.subscriptionError,
			"the events in the feed take too long to work out",
		);
	});

	it("fails on a fault of its own and keeps every event", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 1_000);
		const before = await drawn(store, collection);
		const calendars = store.repos.calendarCollection;
		const { findByUrlSegment } = calendars;
		const current = await asStored(store, collection);
		calendars.findByUrlSegment = async () => ({
			...current,
			get timezone(): string {
				throw new Error("a fault of ours");
			},
		});

		await assert.rejects(
			writeFeed(
				store,
				collection,
				GOOGLE_FEED.replaceAll("SUMMARY:", "SUMMARY:Changed "),
				2_000,
			),
			/a fault of ours/,
		);

		calendars.findByUrlSegment = findByUrlSegment;
		assert.notEqual(before.length, 0);
		assert.deepEqual(await drawn(store, collection), before);
	});

	it("keeps the stored version of an event it can no longer read", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 1_000);

		const write = await writeFeed(
			store,
			collection,
			GOOGLE_FEED.replace(
				"DTSTART:20261008T140000Z",
				"DTSTART:20261308T140000Z",
			),
			2_000,
		);

		assert.equal(write.removed, 0);
		assert.equal(write.skipped, 1);
		assert.equal((await drawn(store, collection)).length, 7);
	});

	it("goes on at the next look when the events take too much work", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 1_000);
		// Each takes nearly all the work one event may, and a refresh has work for
		// about sixty of those.
		const costly = ical(
			"BEGIN:VCALENDAR",
			...Array.from({ length: 80 }, (_, index) => [
				"BEGIN:VEVENT",
				`UID:${index}@example.com`,
				"DTSTART:20261010T140000Z",
				`SUMMARY:${"long ".repeat(1_000)}`,
				"RRULE:FREQ=HOURLY;COUNT=190",
				"END:VEVENT",
			]).flat(),
			"END:VCALENDAR",
		);

		const first = await writeFeed(store, collection, costly, 2_000);

		assert.ok(first.written > 0 && first.written < 80, `${first.written}`);
		// What the feed no longer has is removed all the same.
		assert.equal(first.removed, 3);
		assert.equal((await store.objects()).size, first.written);
		const halfway = await asStored(store, collection);
		assert.equal(
			halfway.subscriptionError,
			"the events in the feed take too long to work out",
		);
		assert.equal(halfway.subscriptionFetchedAt, 1_000);

		const second = await writeFeed(store, collection, costly, 3_000);
		assert.equal(second.unchanged, first.written);
		assert.equal((await store.objects()).size, 80);
		assert.equal((await asStored(store, collection)).subscriptionError, "");
	});
});

describe("refreshCalendarSubscription", () => {
	it("records a failed fetch on the collection and keeps every event", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 5_000);

		const refreshed = await refreshCalendarSubscription(
			store,
			await asStored(store, collection),
			9_000,
			answering("unavailable", { status: 503 }),
		);

		assert.deepEqual(refreshed, {
			ok: false,
			reason: "the feed answered HTTP 503",
			details: { reason: "http_status", httpStatus: "503" },
		});
		const stored = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(stored.subscriptionCheckedAt, 9_000);
		assert.equal(stored.subscriptionFetchedAt, 5_000);
		assert.equal(stored.subscriptionError, "the feed answered HTTP 503");
		assert.equal(stored.subscriptionError.includes(SECRET_URL), false);
		assert.equal((await drawn(store, collection)).length, 7);
	});

	it("keeps every event when the download ends halfway", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 5_000);
		const events = [...GOOGLE_FEED.matchAll(/END:VEVENT\r\n/g)];

		for (const { index } of [...events, { index: 1_000 }]) {
			const refreshed = await refreshCalendarSubscription(
				store,
				await asStored(store, collection),
				9_000,
				answering(GOOGLE_FEED.slice(0, index + "END:VEVENT\r\n".length)),
			);

			assert.deepEqual(refreshed, {
				ok: false,
				reason: "the feed is not a calendar",
				details: { reason: "not_a_calendar" },
			});
		}
		assert.equal((await drawn(store, collection)).length, 7);
		const stored = await asStored(store, collection);
		assert.equal(stored.subscriptionFetchedAt, 5_000);
	});

	it("says on the calendar that its feed holds two calendars, and keeps its events", async () => {
		const { store, collection } = await subscribed();
		await writeFeed(store, collection, GOOGLE_FEED, 5_000);

		const refreshed = await refreshCalendarSubscription(
			store,
			await asStored(store, collection),
			9_000,
			answering(GOOGLE_FEED + GOOGLE_FEED),
		);

		assert.deepEqual(refreshed, {
			ok: false,
			reason: "the feed holds more than one calendar",
			details: { reason: "several_calendars" },
		});
		const stored = await asStored(store, collection);
		assert.equal(
			stored.subscriptionError,
			"the feed holds more than one calendar",
		);
		assert.equal((await drawn(store, collection)).length, 7);
	});

	it("states that a page is not a calendar and repeats none of it", async () => {
		const { store, collection } = await subscribed();

		const refreshed = await refreshCalendarSubscription(
			store,
			collection,
			9_000,
			answering(`BEGIN:VCALENDAR\r\nMoved ${SECRET_URL.replace(":", "")}`),
		);

		assert.deepEqual(refreshed, {
			ok: false,
			reason: "the feed is not a calendar",
			details: { reason: "not_a_calendar" },
		});
	});

	it("fetches the collection's own address and clears an earlier failure", async () => {
		const { store, collection } = await subscribed();
		await refreshCalendarSubscription(
			store,
			collection,
			3_000,
			answering("", { status: 500 }),
		);
		const asked: string[] = [];

		const refreshed = await refreshCalendarSubscription(
			store,
			collection,
			6_000,
			async (url) => {
				asked.push(url);
				return new Response(GOOGLE_FEED, { status: 200 });
			},
		);

		assert.deepEqual(asked, [SECRET_URL]);
		assert.ok(refreshed.ok);
		const stored = await store.repos.calendarCollection.get(
			ACCOUNT_CONFIG_ID,
			collection.calendarId,
		);
		assert.equal(stored.subscriptionError, "");
		assert.equal(stored.subscriptionFetchedAt, 6_000);
	});
});

describe("refreshCalendarSubscription on a feed it read before", () => {
	/** A full read counts the events that are stored as they are in the feed. */
	const subscribedTo = async (feed: string) => {
		const { store, collection } = await subscribed();
		let now = 1_000;
		const refresh = async (body: string, init?: ResponseInit) => {
			now += 1_000;
			const refreshed = await refreshCalendarSubscription(
				store,
				await asStored(store, collection),
				now,
				answering(body, init),
			);
			return refreshed.ok ? refreshed.value : refreshed.reason;
		};
		await refresh(feed);
		return { store, refresh, stored: () => asStored(store, collection) };
	};
	const SKIPPED = {
		paused: false,
		overtaken: false,
		written: 0,
		unchanged: 0,
		removed: 0,
		skipped: 0,
	};
	/** Each asks for more work than one event may, and a refresh has work for sixty. */
	const refusedEvents = (count: number): string[] =>
		Array.from({ length: count }, (_, index) => [
			"BEGIN:VEVENT",
			`UID:refused-${index}@example.com`,
			"DTSTART:20261010T140000Z",
			`SUMMARY:${"long ".repeat(1_000)}`,
			"RRULE:FREQ=HOURLY;COUNT=300",
			"END:VEVENT",
		]).flat();
	const withEvents = (...lines: string[]): string =>
		GOOGLE_FEED.replace(
			"END:VCALENDAR",
			[...lines, "END:VCALENDAR"].join("\r\n"),
		);
	const REFUSED = withEvents(...refusedEvents(1));

	it("says it was read, and reads nothing again, when only the export stamps differ", async () => {
		const { refresh, stored } = await subscribedTo(GOOGLE_FEED);
		const before = await stored();

		const restamped = GOOGLE_FEED.replace(
			/^DTSTAMP:.*$/gm,
			"DTSTAMP:20270101T000000Z",
		);

		assert.deepEqual(await refresh(restamped), SKIPPED);
		const after = await stored();
		assert.equal(after.syncSequence, before.syncSequence);
		assert.equal(after.subscriptionCheckedAt, 3_000);
		assert.equal(after.subscriptionFetchedAt, 3_000);
		assert.equal(after.subscriptionError, "");
	});

	it("reads a feed in which one line changed", async () => {
		const { store, refresh } = await subscribedTo(GOOGLE_FEED);

		const changed = GOOGLE_FEED.replace(/^SUMMARY:/m, "SUMMARY:Moved: ");

		assert.deepEqual(await refresh(changed), {
			...SKIPPED,
			written: 1,
			unchanged: 2,
		});
		assert.ok(
			[...(await store.objects()).values()].some(({ summary }) =>
				summary.startsWith("Moved: "),
			),
		);
	});

	it("stores only the event that changed when every export stamp differs", async () => {
		const { refresh } = await subscribedTo(GOOGLE_FEED);

		const changed = GOOGLE_FEED.replace(
			/^DTSTAMP:.*$/gm,
			"DTSTAMP:20270101T000000Z",
		).replace("SUMMARY:Quay offsite", "SUMMARY:Quay offsite moved");

		assert.deepEqual(await refresh(changed), {
			...SKIPPED,
			written: 1,
			unchanged: 2,
		});
	});

	it("keeps saying that an event is missing, also after a failed download", async () => {
		const { refresh, stored } = await subscribedTo(REFUSED);
		const missing = "1 event in the feed could not be stored";
		assert.equal((await stored()).subscriptionError, missing);

		assert.deepEqual(await refresh(REFUSED), SKIPPED);
		assert.equal((await stored()).subscriptionError, missing);

		assert.equal(
			await refresh("", { status: 503 }),
			"the feed answered HTTP 503",
		);
		assert.deepEqual(await refresh(REFUSED), SKIPPED);
		assert.equal((await stored()).subscriptionError, missing);
	});

	it("states the limit when the feed grew too large, and still skips the old feed after that", async () => {
		const { store, refresh, stored } = await subscribedTo(GOOGLE_FEED);
		const before = await stored();

		const refused = await refreshCalendarSubscription(
			store,
			before,
			3_000,
			answering(GOOGLE_FEED.padEnd(150_000)),
			0.1 * 1024 * 1024,
		);

		assert.deepEqual(refused, {
			ok: false,
			reason: "the feed is larger than 0.1 MB",
			details: { maxMegabytes: "0.1" },
		});
		const after = await stored();
		assert.equal(after.subscriptionError, "the feed is larger than 0.1 MB");
		assert.equal(after.syncSequence, before.syncSequence);
		assert.deepEqual(await refresh(GOOGLE_FEED), SKIPPED);
		assert.equal((await stored()).subscriptionError, "");
	});

	it("goes on after the refused events when they took all the work, and gets to the end", async () => {
		const feed = ical(
			"BEGIN:VCALENDAR",
			...refusedEvents(70),
			"BEGIN:VEVENT",
			"UID:last@example.com",
			"DTSTART:20261010T140000Z",
			"SUMMARY:Last",
			"END:VEVENT",
			"END:VCALENDAR",
		);
		const { store, refresh, stored } = await subscribedTo(feed);
		assert.equal((await store.objects()).size, 0);
		assert.equal(
			(await stored()).subscriptionError,
			"the events in the feed take too long to work out",
		);

		assert.deepEqual(await refresh(feed), {
			...SKIPPED,
			written: 1,
			skipped: 70,
		});
		assert.equal(
			(await stored()).subscriptionError,
			"70 events in the feed could not be stored",
		);
		assert.deepEqual(await refresh(feed), SKIPPED);
	});

	it("reads the feed in full once when an older version read it", async () => {
		const { store, refresh, stored } = await subscribedTo(GOOGLE_FEED);
		const { accountConfigId, calendarId, syncCursor } = await stored();
		await store.repos.calendarCollection.update(accountConfigId, calendarId, {
			syncCursor: syncCursor.replace(/^\d+/, "0"),
		});

		assert.deepEqual(await refresh(GOOGLE_FEED), { ...SKIPPED, unchanged: 3 });
		assert.deepEqual(await refresh(GOOGLE_FEED), SKIPPED);
	});
});
