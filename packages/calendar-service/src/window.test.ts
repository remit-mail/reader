import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
	CalendarCollectionItem,
	CalendarEventIndexItem,
	CalendarObjectItem,
} from "@remit/data-ports";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	CalendarColor,
	CalendarComponentSet,
	CalendarSource,
} from "@remit/domain-enums";
import { computeEtag } from "./etag.js";
import { expandCalendar } from "./expand.js";
import { AMSTERDAM_VTIMEZONE, ical, singleEvent } from "./fixtures.js";
import { parseCalendar } from "./parse.js";
import { projectCalendar } from "./project.js";
import { waitingInvitationName } from "./waiting-invitation.js";
import {
	type CalendarWindowRepositories,
	listBusyEvents,
	listCalendarInstances,
	listObjectInstances,
	mergeBusySpans,
} from "./window.js";

const collection = (
	overrides: Partial<CalendarCollectionItem> = {},
): CalendarCollectionItem => ({
	calendarId: "cal-1",
	accountConfigId: "acc-1",
	urlSegment: "default",
	displayName: "Calendar",
	color: CalendarColor.Cal1,
	componentSet: CalendarComponentSet.VeventOnly,
	source: CalendarSource.Default,
	timezone: "",
	syncSequence: 1,
	subscriptionUrl: "",
	subscriptionEnabled: false,
	subscriptionCheckedAt: 0,
	subscriptionFetchedAt: 0,
	subscriptionError: "",
	accountId: "",
	remoteCalendarId: "",
	remoteAddress: "",
	syncCursor: "",
	readOnly: false,
	watchedUntil: 0,
	createdAt: 0,
	updatedAt: 0,
	...overrides,
});

interface StoredResource {
	object: CalendarObjectItem;
	rows: CalendarEventIndexItem[];
}

/**
 * A resource as the write path would have stored it — the projected columns and
 * the occurrence rows both computed from the bytes, so a read test can never
 * pass against a row the writer would not have produced.
 */
const store = async (
	calendar: CalendarCollectionItem,
	resourceName: string,
	icalData: string,
): Promise<StoredResource> => {
	const parsed = await parseCalendar(icalData);
	assert.ok(parsed.ok, `expected a parse, got ${JSON.stringify(parsed)}`);
	const projection = projectCalendar(parsed.value, calendar.timezone);
	assert.ok(projection.ok);
	const expansion = expandCalendar(parsed.value, calendar.timezone);
	const calendarObjectId = deriveCalendarObjectId(
		calendar.calendarId,
		resourceName,
	);

	return {
		object: {
			...projection.value,
			calendarObjectId,
			calendarId: calendar.calendarId,
			resourceName,
			icalData,
			etag: computeEtag(icalData),
			syncSequence: 1,
			expandedThrough: expansion.expandedThrough,
			createdAt: 0,
			updatedAt: 0,
		},
		rows: expansion.occurrences.map((occurrence) => ({
			...occurrence,
			calendarId: calendar.calendarId,
			calendarObjectId,
			createdAt: 0,
			updatedAt: 0,
		})),
	};
};

const repositories = (
	resources: StoredResource[],
): CalendarWindowRepositories => ({
	calendarObject: {
		find: async (calendarId, calendarObjectId) =>
			resources
				.map((resource) => resource.object)
				.find(
					(object) =>
						object.calendarId === calendarId &&
						object.calendarObjectId === calendarObjectId,
				) ?? null,
		listNamesByUid: async (calendarIds, icalUids) =>
			resources
				.map((resource) => resource.object)
				.filter(
					({ calendarId, icalUid }) =>
						calendarIds.includes(calendarId) && icalUids.includes(icalUid),
				),
		listIncompleteExpansions: async (calendarId, instant) =>
			resources
				.map((resource) => resource.object)
				.filter(
					(object) =>
						object.calendarId === calendarId &&
						object.expandedThrough !== "" &&
						object.expandedThrough < instant,
				),
	},
	calendarEventIndex: {
		listByStartRange: async (calendarId, startAt, endAt) =>
			resources
				.flatMap((resource) => resource.rows)
				.filter(
					(row) =>
						row.calendarId === calendarId &&
						row.startAt >= startAt &&
						row.startAt < endAt,
				)
				.sort((left, right) => left.startAt.localeCompare(right.startAt)),
	},
});

const event = (uid: string, ...lines: string[]): string =>
	ical(
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		...lines,
		"END:VEVENT",
		"END:VCALENDAR",
	);

describe("listCalendarInstances", () => {
	it("returns the occurrences that start in the window and nothing after it", async () => {
		const calendar = collection();
		const weekly = await store(
			calendar,
			"weekly.ics",
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:weekly@example.com",
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"SUMMARY:Stand-up",
				"RRULE:FREQ=WEEKLY;COUNT=5",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const instances = await listCalendarInstances(
			repositories([weekly]),
			[calendar],
			{ from: "2026-09-14T00:00:00Z", to: "2026-09-28T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.startAt),
			["2026-09-14T09:00:00Z", "2026-09-21T09:00:00Z"],
		);
		assert.equal(instances[0]?.summary, "Stand-up");
		assert.equal(instances[0]?.etag, weekly.object.etag);
		assert.equal(instances[0]?.hasRecurrence, true);
	});

	it("keeps an occurrence that began before the window and runs into it", async () => {
		const calendar = collection();
		const overnight = await store(
			calendar,
			"overnight.ics",
			singleEvent(
				"DTSTART:20260913T230000Z",
				"DTEND:20260914T010000Z",
				"SUMMARY:Deploy window",
			),
		);

		const instances = await listCalendarInstances(
			repositories([overnight]),
			[calendar],
			{ from: "2026-09-14T00:00:00Z", to: "2026-09-15T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.summary),
			["Deploy window"],
		);
	});

	it("leaves out an event that ended before the window opened", async () => {
		const calendar = collection();
		const earlier = await store(
			calendar,
			"earlier.ics",
			singleEvent("DTSTART:20260913T090000Z", "DTEND:20260913T100000Z"),
		);

		const instances = await listCalendarInstances(
			repositories([earlier]),
			[calendar],
			{ from: "2026-09-14T00:00:00Z", to: "2026-09-15T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(instances, []);
	});

	it("expands a series live when the stored index stops before the window", async () => {
		const calendar = collection();
		// Open-ended and old: the horizon anchors at the series' own start, so the
		// index runs out two years in and today is nowhere in it.
		const openEnded = await store(
			calendar,
			"open.ics",
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:open@example.com",
				"DTSTART:20200907T090000Z",
				"DTEND:20200907T100000Z",
				"SUMMARY:Weekly one-to-one",
				"RRULE:FREQ=WEEKLY",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.notEqual(
			openEnded.object.expandedThrough,
			"",
			"the fixture only tests anything if the index really is incomplete",
		);
		assert.equal(
			openEnded.rows.some((row) => row.startAt >= "2026-09-14T00:00:00Z"),
			false,
			"and the index really does stop before the window",
		);

		const instances = await listCalendarInstances(
			repositories([openEnded]),
			[calendar],
			{ from: "2026-09-14T00:00:00Z", to: "2026-09-28T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.startAt),
			["2026-09-14T09:00:00Z", "2026-09-21T09:00:00Z"],
		);
		assert.equal(instances[0]?.summary, "Weekly one-to-one");
	});

	it("expands a series whose index is empty because its first occurrence is past the horizon", async () => {
		const calendar = collection();
		// The rule's own first instance is excluded, so the first occurrence is in
		// 2029 and the horizon closed in 2027. The index holds no row at all, and
		// the only thing that can serve the event is the live expansion.
		const distant = await store(
			calendar,
			"distant.ics",
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:distant@example.com",
				"DTSTART:20250301T090000Z",
				"DTEND:20250301T100000Z",
				"SUMMARY:Leap day review",
				"RRULE:FREQ=YEARLY;INTERVAL=4",
				"EXDATE:20250301T090000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.deepEqual(distant.rows, [], "the index really is empty");
		assert.deepEqual(
			await repositories([distant]).calendarObject.listIncompleteExpansions(
				calendar.calendarId,
				"2029-04-01T00:00:00Z",
			),
			[distant.object],
			"and the resource is still offered to the live expansion",
		);

		const instances = await listCalendarInstances(
			repositories([distant]),
			[calendar],
			{ from: "2029-03-01T00:00:00Z", to: "2029-04-01T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.startAt),
			["2029-03-01T09:00:00Z"],
		);
		assert.equal(instances[0]?.summary, "Leap day review");
	});

	it("serves a live-expanded series from one source, never twice", async () => {
		const calendar = collection();
		const openEnded = await store(
			calendar,
			"open.ics",
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:open@example.com",
				"DTSTART:20200907T090000Z",
				"DTEND:20200907T100000Z",
				"RRULE:FREQ=WEEKLY",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		// A window the index does cover, for a resource still marked incomplete.
		const instances = await listCalendarInstances(
			repositories([openEnded]),
			[calendar],
			{ from: "2020-09-14T00:00:00Z", to: "2020-09-28T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.startAt),
			["2020-09-14T09:00:00Z", "2020-09-21T09:00:00Z"],
		);
	});

	it("keeps a series at its local hour across a DST transition", async () => {
		const calendar = collection({ timezone: "Europe/Amsterdam" });
		const amsterdam = await store(
			calendar,
			"amsterdam.ics",
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				...AMSTERDAM_VTIMEZONE,
				"BEGIN:VEVENT",
				"UID:amsterdam@example.com",
				"DTSTART;TZID=Europe/Amsterdam:20261015T090000",
				"DTEND;TZID=Europe/Amsterdam:20261015T100000",
				"SUMMARY:Stand-up",
				"RRULE:FREQ=WEEKLY;COUNT=4",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const instances = await listCalendarInstances(
			repositories([amsterdam]),
			[calendar],
			{ from: "2026-10-01T00:00:00Z", to: "2026-11-30T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.start),
			[
				"2026-10-15T09:00:00+02:00",
				"2026-10-22T09:00:00+02:00",
				"2026-10-29T09:00:00+01:00",
				"2026-11-05T09:00:00+01:00",
			],
		);
		assert.deepEqual(
			instances.map((instance) => instance.startAt),
			[
				"2026-10-15T07:00:00Z",
				"2026-10-22T07:00:00Z",
				"2026-10-29T08:00:00Z",
				"2026-11-05T08:00:00Z",
			],
		);
	});

	it("still shows old series that never end", async () => {
		const calendar = collection();
		const resources = [
			await store(
				calendar,
				"daily.ics",
				event(
					"daily@example.com",
					"DTSTART:20050301T090000Z",
					"RRULE:FREQ=DAILY",
				),
			),
			await store(
				calendar,
				"birthday.ics",
				event(
					"birthday@example.com",
					"DTSTART;VALUE=DATE:19200302",
					"RRULE:FREQ=YEARLY",
				),
			),
		];

		const instances = await listCalendarInstances(
			repositories(resources),
			[calendar],
			{ from: "2027-03-02T00:00:00Z", to: "2027-03-03T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.icalUid),
			["birthday@example.com", "daily@example.com"],
		);
	});

	it("leaves out a stored event it can no longer read, and only that one", async () => {
		const calendar = collection();
		const kept = await store(
			calendar,
			"kept.ics",
			event("kept@example.com", "DTSTART:20260302T090000Z"),
		);
		const refused = async (
			resourceName: string,
			expandedThrough: string,
		): Promise<StoredResource> => {
			const { object, rows } = await store(
				calendar,
				resourceName,
				event("refused@example.com", "DTSTART:20260302T100000Z"),
			);
			return {
				object: {
					...object,
					expandedThrough,
					icalData: event("refused@example.com", "DTSTART:harbour"),
				},
				rows,
			};
		};

		const instances = await listCalendarInstances(
			repositories([
				await refused("indexed.ics", ""),
				await refused("live.ics", "2026-01-01T00:00:00Z"),
				kept,
			]),
			[calendar],
			{ from: "2026-03-02T00:00:00Z", to: "2026-03-03T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.icalUid),
			["kept@example.com"],
		);
	});
});

describe("an event that a connected calendar holds too", () => {
	const own = collection({ calendarId: "cal-own" });
	const feed = collection({
		calendarId: "cal-feed",
		source: CalendarSource.Subscribed,
		subscriptionEnabled: true,
	});
	const connected = collection({
		calendarId: "cal-connected",
		source: CalendarSource.Connected,
		subscriptionEnabled: true,
	});
	const NOON = ["DTSTART:20260914T090000Z", "DTEND:20260914T100000Z"];
	const WEEKLY = [...NOON, "RRULE:FREQ=WEEKLY;COUNT=2"];
	const WINDOW = { from: "2026-09-14T00:00:00Z", to: "2026-09-30T00:00:00Z" };

	const drawn = async (
		calendars: CalendarCollectionItem[],
		...events: [CalendarCollectionItem, string, string[]][]
	): Promise<string[]> => {
		const resources = await Promise.all(
			events.map(([calendar, name, lines]) =>
				store(calendar, name, event("one@example.com", ...lines)),
			),
		);
		const instances = await listCalendarInstances(
			repositories(resources),
			calendars,
			WINDOW,
			new Set(),
		);
		return instances.map(
			({ calendarId, start }) => `${calendarId} ${start.slice(8, 10)}`,
		);
	};

	it("is drawn once, from the connected calendar", async () => {
		const events: Parameters<typeof drawn>[1][] = [
			[own, "one.ics", NOON],
			[feed, "one.ics", NOON],
			[connected, waitingInvitationName("one@example.com"), NOON],
		];
		const all = [own, feed, connected];
		assert.deepEqual(await drawn(all, ...events), ["cal-connected 14"]);
		assert.deepEqual(await drawn(all, ...events, [connected, "id", NOON]), [
			"cal-connected 14",
		]);
	});

	it("is drawn from the others when the connected calendar isn't shown or is off", async () => {
		const events: Parameters<typeof drawn>[1][] = [
			[feed, "one.ics", NOON],
			[connected, "id", NOON],
		];
		assert.deepEqual(await drawn([feed], ...events), ["cal-feed 14"]);
		const off = { ...connected, subscriptionEnabled: false };
		assert.ok((await drawn([feed, off], ...events)).includes("cal-feed 14"));
	});

	it("keeps a series of which the connected calendar has one date", async () => {
		const instances = await drawn(
			[feed, connected],
			[feed, "one.ics", WEEKLY],
			[connected, "id", NOON],
		);
		assert.ok(instances.includes("cal-feed 21"));
	});
});

describe("a window whose events cost more than one read may", () => {
	const window = { from: "2026-03-02T00:00:00Z", to: "2026-03-03T00:00:00Z" };

	const crowded = async () => {
		const own = collection();
		const feed = collection({
			calendarId: "feed",
			source: CalendarSource.Subscribed,
		});
		const large = await store(
			feed,
			"large.ics",
			event(
				"large@example.com",
				"DTSTART:20260302T100000Z",
				"DTEND:20260302T110000Z",
				`DESCRIPTION:${",".repeat(850_000)}`,
			),
		);
		const resources = Array.from({ length: 15 }, (_, index) => {
			const calendarObjectId = `large-${index}`;
			return {
				object: { ...large.object, calendarObjectId },
				rows: large.rows.map((row) => ({ ...row, calendarObjectId })),
			};
		});
		resources.push(
			await store(
				own,
				"own.ics",
				event(
					"own@example.com",
					"DTSTART:20260302T120000Z",
					"DTEND:20260302T130000Z",
				),
			),
		);
		return { resources, calendars: [feed, own] };
	};

	it("shares one budget and shows the reader's own calendars first", async () => {
		const { resources, calendars } = await crowded();

		const shown = (
			await listCalendarInstances(
				repositories(resources),
				calendars,
				window,
				new Set(),
			)
		).map((instance) => instance.icalUid);

		assert.ok(shown.includes("own@example.com"));
		assert.ok(shown.length > 1 && shown.length < resources.length);
	});
});

describe("listObjectInstances", () => {
	const ownRows = (resource: StoredResource) => ({
		calendarEventIndex: {
			listForObject: async () => resource.rows,
		},
	});

	it("reads one resource's own rows where its index reaches the window", async () => {
		const calendar = collection();
		const weekly = await store(
			calendar,
			"weekly.ics",
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:weekly@example.com",
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"SUMMARY:Stand-up",
				"RRULE:FREQ=WEEKLY;COUNT=4",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const instances = await listObjectInstances(
			ownRows(weekly),
			calendar,
			weekly.object,
			{ from: "2026-09-10T00:00:00Z", to: "2026-09-25T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.startAt),
			["2026-09-14T09:00:00Z", "2026-09-21T09:00:00Z"],
		);
	});

	it("expands the resource live where its index stops before the window", async () => {
		const calendar = collection();
		const openEnded = await store(
			calendar,
			"open.ics",
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:open@example.com",
				"DTSTART:20200907T090000Z",
				"DTEND:20200907T100000Z",
				"SUMMARY:Weekly one-to-one",
				"RRULE:FREQ=WEEKLY",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const instances = await listObjectInstances(
			ownRows(openEnded),
			calendar,
			openEnded.object,
			{ from: "2026-09-14T00:00:00Z", to: "2026-09-28T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.startAt),
			["2026-09-14T09:00:00Z", "2026-09-21T09:00:00Z"],
		);
	});
});

describe("mergeBusySpans", () => {
	it("collapses overlapping and touching spans", () => {
		assert.deepEqual(
			mergeBusySpans([
				{ startMs: 30, endMs: 40 },
				{ startMs: 0, endMs: 10 },
				{ startMs: 5, endMs: 20 },
				{ startMs: 40, endMs: 50 },
			]),
			[
				{ startMs: 0, endMs: 20 },
				{ startMs: 30, endMs: 50 },
			],
		);
	});

	it("keeps a span that a longer one already covers out of the result", () => {
		assert.deepEqual(
			mergeBusySpans([
				{ startMs: 0, endMs: 100 },
				{ startMs: 20, endMs: 30 },
			]),
			[{ startMs: 0, endMs: 100 }],
		);
	});
});

describe("listBusyEvents", () => {
	it("merges overlapping events across calendars into one stretch", async () => {
		const work = collection({ calendarId: "cal-work", urlSegment: "work" });
		const home = collection({ calendarId: "cal-home", urlSegment: "home" });
		const standup = await store(
			work,
			"standup.ics",
			singleEvent("DTSTART:20260914T090000Z", "DTEND:20260914T100000Z"),
		);
		const review = await store(
			home,
			"review.ics",
			singleEvent("DTSTART:20260914T093000Z", "DTEND:20260914T110000Z"),
		);

		const spans = mergeBusySpans(
			await listBusyEvents(
				repositories([standup, review]),
				[work, home],
				{ from: "2026-09-14T00:00:00Z", to: "2026-09-15T00:00:00Z" },
				new Set(),
			),
		);

		assert.deepEqual(spans, [
			{
				startMs: Date.parse("2026-09-14T09:00:00Z"),
				endMs: Date.parse("2026-09-14T11:00:00Z"),
			},
		]);
	});

	it("leaves out a transparent event and a cancelled one", async () => {
		const calendar = collection();
		const transparent = await store(
			calendar,
			"transparent.ics",
			singleEvent(
				"DTSTART:20260914T090000Z",
				"DTEND:20260914T100000Z",
				"TRANSP:TRANSPARENT",
			),
		);
		const cancelled = await store(
			calendar,
			"cancelled.ics",
			singleEvent(
				"DTSTART:20260914T110000Z",
				"DTEND:20260914T120000Z",
				"STATUS:CANCELLED",
			),
		);
		const busy = await store(
			calendar,
			"busy.ics",
			singleEvent("DTSTART:20260914T140000Z", "DTEND:20260914T150000Z"),
		);

		const events = await listBusyEvents(
			repositories([transparent, cancelled, busy]),
			[calendar],
			{ from: "2026-09-14T00:00:00Z", to: "2026-09-15T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(events, [
			{
				icalUid: "fixture@example.com",
				startMs: Date.parse("2026-09-14T14:00:00Z"),
				endMs: Date.parse("2026-09-14T15:00:00Z"),
			},
		]);
	});

	it("counts an event it can no longer read from its stored rows", async () => {
		const calendar = collection();
		const unreadable = async (
			start: string,
			end: string,
			...lines: string[]
		): Promise<StoredResource> => {
			const { object, rows } = await store(
				calendar,
				`${start}.ics`,
				event(start, `DTSTART:${start}`, `DTEND:${end}`, ...lines),
			);
			return {
				object: { ...object, icalData: event(start, "DTSTART:harbour") },
				rows,
			};
		};

		const events = await listBusyEvents(
			repositories([
				await unreadable("20260301T090000Z", "20260301T100000Z"),
				await unreadable("20260302T090000Z", "20260302T100000Z"),
				await unreadable(
					"20260302T110000Z",
					"20260302T120000Z",
					"TRANSP:TRANSPARENT",
				),
			]),
			[calendar],
			{ from: "2026-03-02T00:00:00Z", to: "2026-03-03T00:00:00Z" },
			new Set(),
		);

		assert.deepEqual(events, [
			{
				icalUid: "20260302T090000Z",
				startMs: Date.parse("2026-03-02T09:00:00Z"),
				endMs: Date.parse("2026-03-02T10:00:00Z"),
			},
		]);
	});

	it("clips a span that runs past the window to the window", async () => {
		const calendar = collection();
		const overnight = await store(
			calendar,
			"overnight.ics",
			singleEvent("DTSTART:20260913T230000Z", "DTEND:20260914T010000Z"),
		);

		const events = await listBusyEvents(
			repositories([overnight]),
			[calendar],
			{
				from: "2026-09-14T00:00:00Z",
				to: "2026-09-15T00:00:00Z",
			},
			new Set(),
		);

		assert.deepEqual(events, [
			{
				icalUid: "fixture@example.com",
				startMs: Date.parse("2026-09-14T00:00:00Z"),
				endMs: Date.parse("2026-09-14T01:00:00Z"),
			},
		]);
	});
});

describe("an occurrence a client edited on its own", () => {
	const withOverride = (...overrideLines: string[]) =>
		ical(
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VEVENT",
			"UID:weekly@example.com",
			"DTSTART:20260907T090000Z",
			"DTEND:20260907T100000Z",
			"SUMMARY:Stand-up",
			"RRULE:FREQ=WEEKLY;COUNT=3",
			"END:VEVENT",
			"BEGIN:VEVENT",
			"UID:weekly@example.com",
			"RECURRENCE-ID:20260914T090000Z",
			"DTSTART:20260914T090000Z",
			"DTEND:20260914T100000Z",
			...overrideLines,
			"END:VEVENT",
			"END:VCALENDAR",
		);

	const window = { from: "2026-09-01T00:00:00Z", to: "2026-09-30T00:00:00Z" };

	it("shows the override's summary, not the one the series carries", async () => {
		const calendar = collection();
		const stored = await store(
			calendar,
			"weekly.ics",
			withOverride("SUMMARY:Stand-up (with the client team)"),
		);

		const instances = await listCalendarInstances(
			repositories([stored]),
			[calendar],
			window,
			new Set(),
		);

		assert.deepEqual(
			instances.map((instance) => instance.summary),
			["Stand-up", "Stand-up (with the client team)", "Stand-up"],
		);
	});

	it("stops counting one cancelled occurrence as busy time", async () => {
		const calendar = collection();
		const stored = await store(
			calendar,
			"weekly.ics",
			withOverride("SUMMARY:Stand-up", "STATUS:CANCELLED"),
		);

		const events = await listBusyEvents(
			repositories([stored]),
			[calendar],
			window,
			new Set(),
		);

		assert.deepEqual(
			events.map(({ startMs }) => new Date(startMs).toISOString()),
			["2026-09-07T09:00:00.000Z", "2026-09-21T09:00:00.000Z"],
		);
	});

	it("stops counting one occurrence marked transparent as busy time", async () => {
		const calendar = collection();
		const stored = await store(
			calendar,
			"weekly.ics",
			withOverride("SUMMARY:Stand-up", "TRANSP:TRANSPARENT"),
		);

		const events = await listBusyEvents(
			repositories([stored]),
			[calendar],
			window,
			new Set(),
		);

		assert.equal(events.length, 2);
	});
});
