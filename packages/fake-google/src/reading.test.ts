import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NOON, type Page, PERSON, signedIn, WEEKLY } from "./test-helpers.js";
import type { CalendarEntry } from "./types.js";

const EVENTS = "/calendars/primary/events";
const HOME = { account: PERSON };
const idsOf = ({ items }: Page) => items.map(({ id }) => id);

describe("the list of calendars", () => {
	it("lists what the person has, a page at a time", async () => {
		const { google, api } = await signedIn();
		await google.addCalendar(PERSON, {
			id: "team@group.calendar.example",
			summary: "Team",
			accessRole: "reader",
		});
		await google.addCalendar(PERSON, {
			id: "hidden@example.com",
			hidden: true,
		});
		type List = { items: CalendarEntry[]; nextPageToken?: string };
		const list = "/users/me/calendarList?maxResults=1";
		const first = await api<List>("GET", list);
		const second = await api<List>(
			"GET",
			`${list}&pageToken=${first.body.nextPageToken}`,
		);
		assert.deepEqual(
			[...first.body.items, ...second.body.items].map(
				({ id, accessRole, selected }) => [id, accessRole, selected],
			),
			[
				[PERSON, "owner", true],
				["team@group.calendar.example", "reader", undefined],
			],
		);
		assert.equal(second.body.nextPageToken, undefined);
		const own = await api("GET", "/users/me/calendarList/primary");
		assert.deepEqual(own.body, first.body.items[0]);

		const team = `/calendars/${encodeURIComponent("team@group.calendar.example")}/events`;
		assert.equal((await api("POST", team, NOON)).status, 403);
		await google.removeCalendar(PERSON, "team@group.calendar.example");
		assert.equal((await api("GET", team)).status, 404);
	});
});

describe("the list of changes", () => {
	it("gives the cursor on the last page only, and misses nothing made meanwhile", async () => {
		const { google, api } = await signedIn();
		for (const id of ["one", "two", "three"]) {
			await google.addEvent(HOME, { id, ...NOON });
		}
		const query = `${EVENTS}?maxResults=2`;
		const first = await api<Page>("GET", query);
		assert.deepEqual(idsOf(first.body), ["one", "two"]);
		assert.equal(first.body.nextSyncToken, undefined);

		await google.changeEvent(HOME, "one", { summary: "Changed meanwhile" });
		const last = await api<Page>(
			"GET",
			`${query}&pageToken=${first.body.nextPageToken}`,
		);
		assert.deepEqual(idsOf(last.body), ["three"]);
		assert.equal(last.body.nextPageToken, undefined);

		const cursor = `${query}&syncToken=${last.body.nextSyncToken}`;
		const changes = await api<Page>("GET", cursor);
		assert.deepEqual(idsOf(changes.body), ["one"]);
		const none = await api<Page>(
			"GET",
			`${query}&syncToken=${changes.body.nextSyncToken}`,
		);
		assert.deepEqual(none.body.items, []);
		assert.ok(none.body.nextSyncToken);
	});

	it("pages through changes with the same cursor", async () => {
		const { google, api } = await signedIn();
		const start = await api<Page>("GET", `${EVENTS}?maxResults=1`);
		await google.addEvent(HOME, { id: "one", ...NOON });
		await google.addEvent(HOME, { id: "two", ...NOON });
		const cursor = `${EVENTS}?maxResults=1&syncToken=${start.body.nextSyncToken}`;
		const first = await api<Page>("GET", cursor);
		const page = `pageToken=${first.body.nextPageToken}`;
		const second = await api<Page>("GET", `${cursor}&${page}`);
		assert.deepEqual(
			[idsOf(first.body), idsOf(second.body)],
			[["one"], ["two"]],
		);
		const without = await api("GET", `${EVENTS}?maxResults=1&${page}`);
		assert.equal(without.status, 400);
	});

	it("says of a deleted event only that it is gone, and only to a cursor", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: "gone", summary: "Secret", ...NOON });
		const { body } = await api<Page>("GET", EVENTS);
		await google.deleteEvent(HOME, "gone");

		assert.deepEqual((await api<Page>("GET", EVENTS)).body.items, []);
		const changes = await api<Page>(
			"GET",
			`${EVENTS}?syncToken=${body.nextSyncToken}`,
		);
		const [event] = changes.body.items;
		assert.deepEqual([event?.id, event?.status], ["gone", "cancelled"]);
		assert.equal(event?.summary, undefined);
		assert.equal((await api("GET", `${EVENTS}/gone`)).body.summary, "Secret");
	});

	it("answers 410 to a cursor that a test expired", async () => {
		const { google, api } = await signedIn();
		const { body } = await api<Page>("GET", EVENTS);
		await google.expireCursors(HOME);
		const old = await api<Page>(
			"GET",
			`${EVENTS}?syncToken=${body.nextSyncToken}`,
		);
		assert.equal(old.status, 410);
		assert.match(JSON.stringify(old.body), /fullSyncRequired/);
		assert.equal((await api("GET", EVENTS)).status, 200);
	});

	it("refuses a cursor with other parameters than it was made with", async () => {
		const { api } = await signedIn();
		const { body } = await api<Page>("GET", EVENTS);
		const cursor = `syncToken=${body.nextSyncToken}`;
		for (const query of [
			`${cursor}&maxResults=10`,
			`${cursor}&timeMin=2026-01-01T00:00:00Z`,
			`${cursor}&showDeleted=false`,
			"syncToken=nonsense",
		]) {
			assert.equal((await api("GET", `${EVENTS}?${query}`)).status, 400, query);
		}
	});

	it("says it doesn't cover a parameter, rather than ignore it", async () => {
		const { api } = await signedIn();
		assert.equal((await api("GET", `${EVENTS}?q=lunch`)).status, 501);
		assert.equal((await api("GET", "/colors")).status, 501);
	});
});

describe("a hidden invitation", () => {
	const invitation = {
		id: "invited",
		iCalUID: "abc@mail.example",
		organizer: { email: "host@example.org" },
		attendees: [{ email: PERSON }],
		...NOON,
	};

	it("shows only when asked for, until the person answers", async () => {
		const { google, api } = await signedIn();
		const { body } = await api<Page>("GET", EVENTS);
		await google.addEvent(HOME, invitation, { hidden: true });
		const cursor = `${EVENTS}?syncToken=${body.nextSyncToken}`;

		assert.deepEqual((await api<Page>("GET", EVENTS)).body.items, []);
		assert.deepEqual((await api<Page>("GET", cursor)).body.items, []);
		const byUid = `${EVENTS}?iCalUID=${encodeURIComponent("abc@mail.example")}`;
		assert.deepEqual((await api<Page>("GET", byUid)).body.items, []);
		const found = await api<Page>("GET", `${byUid}&showHiddenInvitations=true`);
		assert.deepEqual(idsOf(found.body), ["invited"]);
		assert.equal(found.body.items[0]?.attendees?.[0]?.self, true);

		await api("PATCH", `${EVENTS}/invited`, {
			attendees: [{ email: PERSON, responseStatus: "accepted" }],
		});
		assert.deepEqual(idsOf((await api<Page>("GET", cursor)).body), ["invited"]);
	});
});

describe("a repeating event", () => {
	it("lists the series and the dates that differ, and counts the rest on request", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: "series", ...WEEKLY });
		const dates = await api<Page>("GET", `${EVENTS}/series/instances`);
		assert.deepEqual(
			dates.body.items.map(({ id, start }) => [id, start?.dateTime]),
			[
				["series_20260323T080000Z", "2026-03-23T08:00:00Z"],
				["series_20260330T070000Z", "2026-03-30T07:00:00Z"],
				["series_20260406T070000Z", "2026-04-06T07:00:00Z"],
				["series_20260413T070000Z", "2026-04-13T07:00:00Z"],
			],
		);
		const one = await api<Page>(
			"GET",
			`${EVENTS}/series/instances?originalStart=${encodeURIComponent("2026-03-30T09:00:00+02:00")}`,
		);
		const [date] = one.body.items;
		assert.equal(date?.id, "series_20260330T070000Z");
		assert.equal(date?.recurringEventId, "series");
		assert.equal(date?.recurrence, undefined);
		assert.equal((await api("GET", `${EVENTS}/${date?.id}`)).body.id, date?.id);
		assert.equal(
			(await api("GET", `${EVENTS}/series_20260331T070000Z`)).status,
			404,
		);

		await api("PATCH", `${EVENTS}/${date?.id}`, { summary: "Special" });
		await api("DELETE", `${EVENTS}/series_20260406T070000Z`);
		const { items } = (await api<Page>("GET", EVENTS)).body;
		assert.deepEqual(
			items.map(({ id, summary, status }) => [id, summary, status]),
			[
				["series", "Weekly", "confirmed"],
				["series_20260330T070000Z", "Special", "confirmed"],
				["series_20260406T070000Z", undefined, "cancelled"],
			],
		);
		assert.equal(items[2]?.originalStartTime?.dateTime, "2026-04-06T07:00:00Z");
		const left = await api<Page>(
			"GET",
			`${EVENTS}/series/instances?maxResults=2&pageToken=2`,
		);
		assert.deepEqual(idsOf(left.body), ["series_20260413T070000Z"]);
	});

	it("changes a date along with its series, and drops it when the series moves away", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: "series", ...WEEKLY });
		await api("PATCH", `${EVENTS}/series_20260330T070000Z`, {
			summary: "Special",
		});
		await api("DELETE", `${EVENTS}/series_20260406T070000Z`);
		const before = await api<Page>("GET", EVENTS);

		await api("PATCH", `${EVENTS}/series`, { location: "Upstairs" });
		const changes = await api<Page>(
			"GET",
			`${EVENTS}?syncToken=${before.body.nextSyncToken}`,
		);
		assert.deepEqual(
			changes.body.items.map(({ summary, location }) => [summary, location]),
			[
				["Weekly", "Upstairs"],
				["Special", "Upstairs"],
			],
		);

		await api("PATCH", `${EVENTS}/series`, {
			start: { dateTime: "2026-03-24T09:00:00+01:00" },
			end: { dateTime: "2026-03-24T10:00:00+01:00" },
		});
		assert.deepEqual(idsOf((await api<Page>("GET", EVENTS)).body), ["series"]);
	});

	it("takes the dates along when the series is deleted", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: "series", ...WEEKLY });
		await api("PATCH", `${EVENTS}/series_20260330T070000Z`, {
			summary: "Special",
		});
		const { body } = await api<Page>("GET", EVENTS);
		await api("DELETE", `${EVENTS}/series`);
		assert.deepEqual((await api<Page>("GET", EVENTS)).body.items, []);
		const changes = await api<Page>(
			"GET",
			`${EVENTS}?syncToken=${body.nextSyncToken}`,
		);
		assert.deepEqual(
			changes.body.items.map(({ status }) => status),
			["cancelled", "cancelled"],
		);
	});

	it("counts days, extra dates and left-out dates", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, {
			id: "days",
			start: { date: "2026-06-01" },
			end: { date: "2026-06-02" },
			recurrence: [
				"RRULE:FREQ=DAILY;UNTIL=20260607;INTERVAL=3",
				"RDATE;VALUE=DATE:20260602",
				"EXDATE;VALUE=DATE:20260604",
			],
		});
		const days = await api<Page>("GET", `${EVENTS}/days/instances`);
		assert.deepEqual(idsOf(days.body), [
			"days_20260601",
			"days_20260602",
			"days_20260607",
		]);

		await google.addEvent(HOME, {
			id: "hours",
			...WEEKLY,
			recurrence: [
				"RRULE:FREQ=WEEKLY;UNTIL=20260406T070000Z",
				"EXDATE;TZID=Europe/London:20260330T080000",
			],
		});
		const hours = await api<Page>("GET", `${EVENTS}/hours/instances`);
		assert.deepEqual(idsOf(hours.body), [
			"hours_20260323T080000Z",
			"hours_20260406T070000Z",
		]);
	});

	it("holds one date of somebody else's series without the series", async () => {
		const { google, api } = await signedIn();
		const originalStartTime = { dateTime: "2026-03-02T12:00:00Z" };
		await google.addEvent(HOME, {
			recurringEventId: "theirs",
			originalStartTime,
			organizer: { email: "host@example.org" },
			attendees: [{ email: PERSON }],
			...NOON,
		});
		const { items } = (await api<Page>("GET", EVENTS)).body;
		assert.deepEqual(
			items.map((event) => [event.id, event.recurringEventId]),
			[["theirs_20260302T120000Z", "theirs"]],
		);
		const answered = await api("PATCH", `${EVENTS}/theirs_20260302T120000Z`, {
			attendees: [{ email: PERSON, responseStatus: "accepted" }],
		});
		assert.deepEqual(answered.body.originalStartTime, originalStartTime);
		assert.equal((await api("GET", `${EVENTS}/theirs`)).status, 404);
	});
});
