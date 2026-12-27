import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RecurrenceScope } from "@remit/domain-enums";
import { buildEventCalendar, type CalendarEventFields } from "./build.js";
import { expandCalendar } from "./expand.js";
import { AMSTERDAM_VTIMEZONE, ical, singleEvent } from "./fixtures.js";
import { parseCalendar } from "./parse.js";
import { saysTheSame } from "./says-the-same.js";
import {
	applyScopedDelete,
	applyScopedUpdate,
	laterPartNameOf,
	type RecurrenceScopeValue,
	withoutLaterParts,
} from "./scope.js";
import { waitingInvitationName } from "./waiting-invitation.js";

const WEEKLY = ical(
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
);

const OPEN_ENDED = ical(
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"BEGIN:VEVENT",
	"UID:open@example.com",
	"DTSTART:20260907T090000Z",
	"DTEND:20260907T100000Z",
	"SUMMARY:Stand-up",
	"RRULE:FREQ=WEEKLY",
	"END:VEVENT",
	"END:VCALENDAR",
);

const AMSTERDAM_WEEKLY = ical(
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
);

const read = async (icalData: string) => {
	const parsed = await parseCalendar(icalData);
	assert.ok(parsed.ok, `expected a parse, got ${JSON.stringify(parsed)}`);
	return parsed.value;
};

const input = (
	scope: (typeof RecurrenceScope)[keyof typeof RecurrenceScope],
	recurrenceId = "",
) => ({ scope, recurrenceId, followingUid: "split@example.com" });

/** The VEVENT blocks of a resource, so an assertion can name one of them. */
const events = (icalData: string): string[][] => {
	const lines = icalData.split("\r\n");
	const blocks: string[][] = [];
	let current: string[] | null = null;
	for (const line of lines) {
		if (line === "BEGIN:VEVENT") {
			current = [];
			continue;
		}
		if (line === "END:VEVENT" && current) {
			blocks.push(current);
			current = null;
			continue;
		}
		current?.push(line);
	}
	return blocks;
};

describe("applyScopedUpdate", () => {
	it("rewrites the master and nothing else under scope=All", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All),
			{ summary: "Stand-up (renamed)" },
		);

		assert.ok(write.ok);
		assert.equal(write.value.kind, "Replace");
		assert.ok(write.value.kind === "Replace");
		const [master, ...rest] = events(write.value.icalData);
		assert.deepEqual(rest, []);
		assert.ok(master?.includes("SUMMARY:Stand-up (renamed)"));
		assert.ok(master?.includes("RRULE:FREQ=WEEKLY;COUNT=5"));
		assert.ok(master?.includes("DTSTART:20260907T090000Z"));
	});

	it("moves the series by what changed on the occurrence a scope=All edit was made from", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-21T09:00:00Z"),
			{ start: "2026-09-21T14:00:00Z", end: "2026-09-21T15:30:00Z" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master, ...rest] = events(write.value.icalData);
		assert.deepEqual(rest, []);
		assert.ok(
			master?.includes("DTSTART:20260907T140000Z"),
			`the series still starts on its first occurrence: ${master?.join(" | ")}`,
		);
		assert.ok(master?.includes("DTEND:20260907T153000Z"));
		assert.ok(master?.includes("RRULE:FREQ=WEEKLY;COUNT=5"));
	});

	it("keeps a zoned series on its own first day when a scope=All edit crosses a clock change", async () => {
		const calendar = await read(AMSTERDAM_WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"Europe/Amsterdam",
			input(RecurrenceScope.All, "2026-10-29T08:00:00Z"),
			{
				start: "2026-10-29T10:00:00+01:00",
				end: "2026-10-29T11:00:00+01:00",
				timeZone: "Europe/Amsterdam",
			},
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master] = events(write.value.icalData);
		assert.ok(
			master?.includes("DTSTART;TZID=Europe/Amsterdam:20261015T100000"),
			`the series moves on its own wall clock: ${master?.join(" | ")}`,
		);
		assert.ok(master?.includes("DTEND;TZID=Europe/Amsterdam:20261015T110000"));
	});

	it("keeps a series on its weekday when a scope=All edit is made from an occurrence moved on its own", async () => {
		const calendar = await read(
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
				"BEGIN:VEVENT",
				"UID:weekly@example.com",
				"RECURRENCE-ID:20260921T090000Z",
				"DTSTART:20260923T090000Z",
				"DTEND:20260923T100000Z",
				"SUMMARY:Stand-up",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-21T09:00:00Z"),
			{ start: "2026-09-23T10:00:00Z", end: "2026-09-23T11:00:00Z" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master, override] = events(write.value.icalData);
		assert.ok(
			master?.includes("DTSTART:20260907T100000Z"),
			`the series stays on Mondays: ${master?.join(" | ")}`,
		);
		assert.ok(master?.includes("DTEND:20260907T110000Z"));
		assert.ok(
			override?.includes("RECURRENCE-ID:20260921T100000Z"),
			`the moved occurrence still replaces its own slot: ${override?.join(" | ")}`,
		);
		assert.ok(override?.includes("DTSTART:20260923T090000Z"));

		const expanded = expandCalendar(await read(write.value.icalData), "");
		assert.deepEqual(
			expanded.occurrences.map((occurrence) => occurrence.startAt),
			[
				"2026-09-07T10:00:00Z",
				"2026-09-14T10:00:00Z",
				"2026-09-23T09:00:00Z",
				"2026-09-28T10:00:00Z",
				"2026-10-05T10:00:00Z",
			],
		);
	});

	it("keeps an excluded occurrence excluded when a scope=All edit moves the series' time", async () => {
		const calendar = await read(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:weekly@example.com",
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"SUMMARY:Stand-up",
				"RRULE:FREQ=WEEKLY;COUNT=5",
				"EXDATE:20260914T090000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-21T09:00:00Z"),
			{ start: "2026-09-21T10:00:00Z", end: "2026-09-21T11:00:00Z" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const expanded = expandCalendar(await read(write.value.icalData), "");
		assert.deepEqual(
			expanded.occurrences.map((occurrence) => occurrence.startAt),
			[
				"2026-09-07T10:00:00Z",
				"2026-09-21T10:00:00Z",
				"2026-09-28T10:00:00Z",
				"2026-10-05T10:00:00Z",
			],
		);
	});

	it("moves only the end when a scope=All edit changes only the end", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-21T09:00:00Z"),
			{ end: "2026-09-21T11:00:00Z" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master] = events(write.value.icalData);
		assert.ok(
			master?.includes("DTSTART:20260907T090000Z"),
			`the start is untouched: ${master?.join(" | ")}`,
		);
		assert.ok(
			master?.includes("DTEND:20260907T110000Z"),
			`the end lands on the series' first day: ${master?.join(" | ")}`,
		);
	});

	it("keeps the series' first day when a scope=All edit changes only the zone", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-21T09:00:00Z"),
			{ timeZone: "Europe/Amsterdam" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master] = events(write.value.icalData);
		assert.ok(
			master?.includes("DTSTART;TZID=Europe/Amsterdam:20260907T110000"),
			`the same instant, read in the new zone: ${master?.join(" | ")}`,
		);
		assert.ok(master?.includes("DTEND;TZID=Europe/Amsterdam:20260907T120000"));
	});

	it("keeps the series' first day when a scope=All edit changes only all-day", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-21T09:00:00Z"),
			{ allDay: true },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master] = events(write.value.icalData);
		assert.ok(
			master?.includes("DTSTART;VALUE=DATE:20260907"),
			`the series still starts on its first day: ${master?.join(" | ")}`,
		);
	});

	it("refuses a scope=All time change made from an occurrence the series does not have", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-22T09:00:00Z"),
			{ start: "2026-09-22T14:00:00Z", end: "2026-09-22T15:00:00Z" },
		);

		assert.equal(write.ok, false);
	});

	it("writes a RECURRENCE-ID override for one occurrence under scope=This", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.This, "2026-09-21T09:00:00Z"),
			{ summary: "Stand-up (this week only)", start: "2026-09-21T10:00:00Z" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master, override] = events(write.value.icalData);
		assert.ok(master?.includes("SUMMARY:Stand-up"));
		assert.ok(
			master?.includes("RRULE:FREQ=WEEKLY;COUNT=5"),
			"the series keeps its own rule",
		);
		assert.ok(override?.includes("RECURRENCE-ID:20260921T090000Z"));
		assert.ok(override?.includes("SUMMARY:Stand-up (this week only)"));
		assert.ok(override?.includes("DTSTART:20260921T100000Z"));
		assert.equal(
			override?.some((line) => line.startsWith("RRULE")),
			false,
			"an override is one occurrence and carries no rule",
		);
	});

	it("edits the override a resource already carries rather than adding a second", async () => {
		const calendar = await read(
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
				"BEGIN:VEVENT",
				"UID:weekly@example.com",
				"RECURRENCE-ID:20260914T090000Z",
				"DTSTART:20260914T110000Z",
				"DTEND:20260914T120000Z",
				"SUMMARY:Stand-up (moved)",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.This, "2026-09-14T09:00:00Z"),
			{ summary: "Stand-up (moved again)" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const blocks = events(write.value.icalData);
		assert.equal(blocks.length, 2);
		assert.ok(blocks[1]?.includes("SUMMARY:Stand-up (moved again)"));
		assert.ok(
			blocks[1]?.includes("DTSTART:20260914T110000Z"),
			"the instance keeps where it was moved to",
		);
	});

	it("splits a counted series into a truncated head and a remainder under scope=Following", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.Following, "2026-09-21T09:00:00Z"),
			{ summary: "Stand-up (new format)" },
		);

		assert.ok(write.ok);
		assert.equal(write.value.kind, "Split");
		assert.ok(write.value.kind === "Split");

		const [head] = events(write.value.icalData);
		assert.ok(
			head?.includes("RRULE:FREQ=WEEKLY;COUNT=2"),
			"the head keeps the two occurrences before the split",
		);
		assert.ok(head?.includes("SUMMARY:Stand-up"));
		assert.ok(head?.includes("DTSTART:20260907T090000Z"));

		const [tail] = events(write.value.following);
		assert.ok(tail?.includes("UID:split@example.com"));
		assert.ok(tail?.includes("DTSTART:20260921T090000Z"));
		assert.ok(tail?.includes("DTEND:20260921T100000Z"));
		assert.ok(tail?.includes("RRULE:FREQ=WEEKLY;COUNT=3"));
		assert.ok(tail?.includes("SUMMARY:Stand-up (new format)"));
	});

	it("ends an open series with UNTIL just before the split", async () => {
		const calendar = await read(OPEN_ENDED);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.Following, "2026-09-21T09:00:00Z"),
			{ summary: "Stand-up (new format)" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Split");
		const [head] = events(write.value.icalData);
		assert.ok(head?.includes("RRULE:FREQ=WEEKLY;UNTIL=20260921T085959Z"));
		const [tail] = events(write.value.following);
		assert.ok(
			tail?.includes("RRULE:FREQ=WEEKLY"),
			"the remainder stays open-ended",
		);
	});

	it("keeps the anchoring zone when the split series is written with a TZID", async () => {
		const calendar = await read(AMSTERDAM_WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"Europe/Amsterdam",
			// The fourth occurrence. The clocks went back on 25 October, so the
			// same 09:00 local is an hour earlier in UTC than the first three.
			input(RecurrenceScope.Following, "2026-11-05T08:00:00Z"),
			{ summary: "Stand-up (new format)" },
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Split");
		const [tail] = events(write.value.following);
		assert.ok(
			tail?.includes("DTSTART;TZID=Europe/Amsterdam:20261105T090000"),
			`the remainder is anchored in the zone, not the offset: ${tail?.join(" | ")}`,
		);
	});

	it("treats a split at the first occurrence as the whole series", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.Following, "2026-09-07T09:00:00Z"),
			{ summary: "Stand-up (renamed)" },
		);

		assert.ok(write.ok);
		assert.equal(write.value.kind, "Replace");
	});

	it("refuses a per-occurrence scope on an event that happens once", async () => {
		const calendar = await read(
			singleEvent("DTSTART:20260907T090000Z", "DTEND:20260907T100000Z"),
		);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.This, "2026-09-07T09:00:00Z"),
			{ summary: "Renamed" },
		);

		assert.ok(!write.ok);
		assert.equal(write.error.code, "NotRecurring");
	});

	it("refuses a scope that names no occurrence", async () => {
		const calendar = await read(WEEKLY);

		const missing = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.This, ""),
			{},
		);
		assert.ok(!missing.ok);
		assert.equal(missing.error.code, "MissingRecurrenceId");

		const unknown = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.This, "2026-09-22T09:00:00Z"),
			{},
		);
		assert.ok(!unknown.ok);
		assert.equal(unknown.error.code, "UnknownOccurrence");
	});
});

describe("applyScopedDelete", () => {
	it("removes the resource under scope=All", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedDelete(
			calendar,
			"",
			input(RecurrenceScope.All),
		);

		assert.ok(write.ok);
		assert.equal(write.value.kind, "Delete");
	});

	it("writes an EXDATE for one occurrence under scope=This", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedDelete(
			calendar,
			"",
			input(RecurrenceScope.This, "2026-09-21T09:00:00Z"),
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		const [master] = events(write.value.icalData);
		assert.ok(master?.includes("EXDATE:20260921T090000Z"));
		assert.ok(
			master?.includes("RRULE:FREQ=WEEKLY;COUNT=5"),
			"the rest of the series stays",
		);
	});

	it("drops the override an EXDATEd occurrence carried", async () => {
		const calendar = await read(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:weekly@example.com",
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;COUNT=5",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:weekly@example.com",
				"RECURRENCE-ID:20260914T090000Z",
				"DTSTART:20260914T110000Z",
				"DTEND:20260914T120000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const write = await applyScopedDelete(
			calendar,
			"",
			input(RecurrenceScope.This, "2026-09-14T09:00:00Z"),
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		assert.equal(events(write.value.icalData).length, 1);
		assert.ok(
			events(write.value.icalData)[0]?.includes("EXDATE:20260914T090000Z"),
		);
	});

	it("truncates the series under scope=Following without removing it", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedDelete(
			calendar,
			"",
			input(RecurrenceScope.Following, "2026-09-21T09:00:00Z"),
		);

		assert.ok(write.ok);
		assert.ok(write.value.kind === "Replace");
		assert.ok(
			events(write.value.icalData)[0]?.includes("RRULE:FREQ=WEEKLY;COUNT=2"),
		);
	});

	it("removes the resource when the split would take the first occurrence", async () => {
		const calendar = await read(WEEKLY);

		const write = await applyScopedDelete(
			calendar,
			"",
			input(RecurrenceScope.Following, "2026-09-07T09:00:00Z"),
		);

		assert.ok(write.ok);
		assert.equal(write.value.kind, "Delete");
	});
});

describe("splitting a series that repeats a fixed number of times", () => {
	const october = (day: number) => `2026-10-${day}T09:00:00Z`;
	const starts = async (icalData: string) =>
		expandCalendar(await read(icalData), "").occurrences.map(
			(occurrence) => occurrence.startAt,
		);
	const twelveFromThe13th = (...lines: string[]) =>
		ical(
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VEVENT",
			"UID:daily@example.com",
			"DTSTART:20261013T090000Z",
			"DTEND:20261013T100000Z",
			"SUMMARY:Stand-up",
			"RRULE:FREQ=DAILY;COUNT=12",
			...lines,
			"END:VEVENT",
			"END:VCALENDAR",
		);
	const from17th = input(RecurrenceScope.Following, october(17));

	for (const removed of [
		[],
		[14],
		[16],
		[13, 14],
		[20],
		[20, 24],
		[14, 20],
		[14, 16, 20, 24],
	]) {
		it(`keeps every date with ${removed.join(", ") || "none"} taken out`, async () => {
			const icalData = twelveFromThe13th(
				...removed.map((day) => `EXDATE:202610${day}T090000Z`),
			);
			const shown = [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24].filter(
				(day) => !removed.includes(day),
			);
			const before = shown.filter((day) => day < 17).map(october);
			const after = shown.filter((day) => day >= 17).map(october);

			const split = await applyScopedUpdate(
				await read(icalData),
				"",
				from17th,
				{ summary: "Renamed" },
			);
			assert.ok(split.ok && split.value.kind === "Split");
			assert.deepEqual(await starts(split.value.icalData), before);
			assert.deepEqual(await starts(split.value.following), after);

			const cut = await applyScopedDelete(await read(icalData), "", from17th);
			assert.ok(cut.ok && cut.value.kind === "Replace");
			assert.deepEqual(await starts(cut.value.icalData), before);
		});
	}

	it("doesn't count a date that was added", async () => {
		const shown = [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24];
		const icalData = twelveFromThe13th("RDATE:20261012T090000Z");

		for (const day of [13, 17]) {
			const split = await applyScopedUpdate(
				await read(icalData),
				"",
				input(RecurrenceScope.Following, october(day)),
				{ summary: "Renamed" },
			);
			assert.ok(split.ok && split.value.kind === "Split");
			assert.deepEqual(
				await starts(split.value.icalData),
				shown.filter((date) => date < day).map(october),
			);
			assert.deepEqual(
				await starts(split.value.following),
				shown.filter((date) => date >= day).map(october),
			);
		}
	});
});

describe("a cut that a rule can't always say", () => {
	const { Following } = RecurrenceScope;
	const shown = async (icalData: string) =>
		expandCalendar(await read(icalData), "").occurrences.map(
			(occurrence) => occurrence.startAt,
		);
	/** What both cuts leave, or why they are refused. */
	const cuts = async (icalData: string, at: string) => {
		const cut = await applyScopedDelete(
			await read(icalData),
			"",
			input(Following, at),
		);
		const split = await applyScopedUpdate(
			await read(icalData),
			"",
			input(Following, at),
			{ summary: "Renamed" },
		);
		return {
			deleted:
				cut.ok && cut.value.kind === "Replace"
					? await shown(cut.value.icalData)
					: cut,
			changed:
				split.ok && split.value.kind === "Split"
					? [
							await shown(split.value.icalData),
							await shown(split.value.following),
						]
					: split.ok || split.error.code,
		};
	};

	describe("with two repeat rules", () => {
		const mondaysAnd = (second: string, ...lines: string[]) =>
			singleEvent(
				"DTSTART;TZID=Europe/Amsterdam:20261005T090000",
				"DTEND;TZID=Europe/Amsterdam:20261005T100000",
				"RRULE:FREQ=WEEKLY;BYDAY=MO",
				`RRULE:${second}`,
				...lines,
			);

		const thursdayOff = "EXDATE;TZID=Europe/Amsterdam:20261008T090000";
		for (const [second, lines, at, left] of [
			["FREQ=WEEKLY;BYDAY=TH", [], 19, ["05", "08", "12", "15"]],
			["FREQ=WEEKLY;BYDAY=TH", [], 22, ["05", "08", "12", "15", "19"]],
			[
				"FREQ=DAILY;COUNT=30",
				[],
				12,
				["05", "06", "07", "08", "09", "10", "11"],
			],
			["FREQ=DAILY;COUNT=3", [], 12, ["05", "06", "07"]],
			["FREQ=MONTHLY;BYMONTHDAY=20", [], 26, ["05", "12", "19", "20"]],
			[
				"FREQ=WEEKLY;BYDAY=TH;UNTIL=20261231T080000Z",
				[thursdayOff],
				22,
				["05", "12", "15", "19"],
			],
		] as const) {
			it(`keeps October ${left.join(", ")} when ${second} is cut on the ${at}th`, async () => {
				const hour = at < 25 ? "07" : "08";
				const { deleted, changed } = await cuts(
					mondaysAnd(second, ...lines),
					`2026-10-${at}T${hour}:00:00Z`,
				);

				assert.deepEqual(
					deleted,
					left.map((day) => `2026-10-${day}T07:00:00Z`),
				);
				assert.equal(changed, "UnsplittableSeries");
			});
		}

		const thursdays = mondaysAnd(
			"FREQ=WEEKLY;BYDAY=TH;UNTIL=20261022T070000Z",
			thursdayOff,
		);
		const edit = async (patch: Parameters<typeof applyScopedUpdate>[3]) =>
			applyScopedUpdate(
				await read(thursdays),
				"",
				input(RecurrenceScope.All, "2026-10-15T07:00:00Z"),
				patch,
			);
		const at = (start: string, end: string, timeZone = "Europe/Amsterdam") => ({
			start: `2026-10-${start}:00+02:00`,
			end: `2026-10-${end}:00+02:00`,
			timeZone,
		});

		for (const [move, patch] of Object.entries({
			"another day": at("16T09:00", "16T10:00"),
			"another hour": at("15T10:00", "15T11:00"),
			"the same hour in another time zone": {
				start: "2026-10-15T09:00:00+01:00",
				end: "2026-10-15T10:00:00+01:00",
				timeZone: "Europe/London",
			},
			"whole days": { allDay: true, start: "2026-10-15", end: "2026-10-16" },
		})) {
			it(`refuses to move the whole series to ${move}`, async () => {
				const write = await edit(patch);

				assert.ok(!write.ok);
				assert.equal(write.error.code, "UnmovableRecurrenceRule");
			});
		}

		it("still takes an edit of the whole series that moves nothing", async () => {
			const write = await edit({
				summary: "Renamed",
				...at("15T09:00", "15T11:00"),
			});

			assert.deepEqual(await shown(replaced(write)), await shown(thursdays));
		});

		it("takes a new title from the first date on, as that is the whole series", async () => {
			const write = await applyScopedUpdate(
				await read(thursdays),
				"",
				input(Following, "2026-10-05T07:00:00Z"),
				{ summary: "Renamed" },
			);

			assert.deepEqual(await shown(replaced(write)), await shown(thursdays));
		});

		it("still moves the whole series with a new repeat", async () => {
			const write = await edit({
				...at("15T10:00", "15T11:00"),
				recurrenceRule: "FREQ=DAILY;COUNT=2",
			});

			assert.deepEqual(await shown(replaced(write)), [
				"2026-10-05T08:00:00Z",
				"2026-10-06T08:00:00Z",
			]);
		});
	});

	describe("with a rule that repeats within the hour the clock skips", () => {
		const from = (start: string, rule: string) => {
			const [zone, time] = start.split(" ");
			return singleEvent(
				`DTSTART;TZID=${zone}:${time}`,
				"DURATION:PT10M",
				`RRULE:${rule}`,
			);
		};

		for (const [start, cutAt] of [
			["Europe/Amsterdam 20260328T233000", "2026-03-29T01:30:00Z"],
			["Europe/Amsterdam 20260328T233000", "2026-03-29T02:30:00Z"],
			["Europe/Amsterdam 20260328T230000", "2026-03-29T01:00:00Z"],
			["America/New_York 20260307T230000", "2026-03-08T07:00:00Z"],
		] as const) {
			for (const rule of ["FREQ=HOURLY", "FREQ=HOURLY;COUNT=12"]) {
				it(`keeps every date of ${rule} from ${start}, cut at ${cutAt}`, async () => {
					const icalData = from(start, rule);
					const dates = await shown(icalData);
					const { deleted, changed } = await cuts(icalData, cutAt);

					const before = dates.filter((date) => date < cutAt);
					assert.deepEqual(deleted, before);
					assert.ok(Array.isArray(changed), `refused: ${changed}`);
					assert.deepEqual(changed[0], before);
					// A series without an end shows more of the rest than it showed whole.
					const after = dates.filter((date) => date >= cutAt);
					assert.deepEqual(changed[1]?.slice(0, after.length), after);
				});
			}
		}

		it("refuses to cut where the dates run out of order", async () => {
			const { deleted, changed } = await cuts(
				from("Europe/Amsterdam 20260328T233000", "FREQ=MINUTELY;INTERVAL=20"),
				"2026-03-29T01:30:00Z",
			);

			assert.ok(!Array.isArray(deleted) && !deleted.ok);
			assert.equal(deleted.error.code, "UnsplittableSeries");
			assert.equal(changed, "UnsplittableSeries");
		});
	});

	it("still cuts a yearly event that brings its own time zone", async () => {
		const birthday = ical(
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			...AMSTERDAM_VTIMEZONE,
			"BEGIN:VEVENT",
			"UID:birthday@example.com",
			"DTSTART;TZID=Europe/Amsterdam:20240105T090000",
			"DTEND;TZID=Europe/Amsterdam:20240105T100000",
			"RRULE:FREQ=YEARLY",
			"END:VEVENT",
			"END:VCALENDAR",
		);
		const { deleted, changed } = await cuts(birthday, "2026-01-05T08:00:00Z");

		assert.deepEqual(deleted, ["2024-01-05T08:00:00Z", "2025-01-05T08:00:00Z"]);
		assert.ok(Array.isArray(changed));
	});

	it("still cuts a series that took over half of its budget to walk", async () => {
		const cut = await applyScopedDelete(
			await read(
				singleEvent(
					"DTSTART:20200101T000000Z",
					"DURATION:PT10M",
					"RRULE:FREQ=HOURLY;BYDAY=MO,TU,WE,TH,FR,SA,SU",
				),
			),
			"",
			input(Following, "2025-06-23T00:00:00Z"),
		);

		assert.ok(cut.ok, JSON.stringify(cut));
	});

	it("refuses to split off dates that an earlier change moved", async () => {
		const { deleted, changed } = await cuts(
			withOverride(
				[
					"DTSTART;TZID=Europe/Amsterdam:20260105T090000",
					"DTEND;TZID=Europe/Amsterdam:20260105T100000",
					"RRULE:FREQ=WEEKLY;COUNT=4",
				],
				[
					"RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=Europe/Amsterdam:20260112T090000",
					"DTSTART;TZID=Europe/Amsterdam:20260112T140000",
					"DTEND;TZID=Europe/Amsterdam:20260112T150000",
				],
			),
			"2026-01-19T08:00:00Z",
		);

		assert.deepEqual(deleted, ["2026-01-05T08:00:00Z", "2026-01-12T13:00:00Z"]);
		assert.equal(changed, "UnsplittableSeries");
	});
});

describe("a series with dates that somebody added", () => {
	const daily = (rule: string, ...lines: string[]) =>
		singleEvent(
			"DTSTART;TZID=Europe/Amsterdam:20261013T090000",
			"DTEND;TZID=Europe/Amsterdam:20261013T100000",
			`RRULE:FREQ=DAILY;${rule}`,
			...lines,
		);
	/** Each start as Amsterdam's clock shows it, as in "17 14:00". */
	const clock = new Intl.DateTimeFormat("nl-NL", {
		timeZone: "Europe/Amsterdam",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
	const shown = async (icalData: string) =>
		expandCalendar(await read(icalData), "").occurrences.map(({ startAt }) =>
			clock.format(new Date(startAt)).replace(/,? /, " "),
		);
	const change = async (
		icalData: string,
		scope: RecurrenceScopeValue,
		recurrenceId: string,
		patch: Parameters<typeof applyScopedUpdate>[3],
	) => {
		const write = await applyScopedUpdate(
			await read(icalData),
			"",
			input(scope, recurrenceId),
			patch,
		);
		assert.ok(write.ok, JSON.stringify(write));
		return write.value.kind === "Split"
			? [await shown(write.value.icalData), await shown(write.value.following)]
			: write.value.kind === "Replace"
				? [await shown(write.value.icalData)]
				: [];
	};
	const { All, Following, This } = RecurrenceScope;
	const at = (day: number, hour: number) =>
		`2026-10-${day}T${String(hour).padStart(2, "0")}:00:00+02:00`;
	const move = (day: number, hour: number) => ({
		start: at(day, hour),
		end: at(day, hour + 1),
	});
	const utc = (day: number, hour: number) =>
		new Date(at(day, hour)).toISOString();

	for (const [zone, added] of [
		["its own zone", "RDATE;TZID=Europe/Amsterdam:20261015T140000"],
		["UTC", "RDATE:20261015T120000Z"],
		["another zone", "RDATE;TZID=America/Los_Angeles:20261015T050000"],
	] as const) {
		for (const rule of ["COUNT=5", "UNTIL=20261017T070000Z"]) {
			it(`splits at a date added in ${zone}, with ${rule}`, async () => {
				const icalData = daily(rule, added);

				assert.deepEqual(
					await change(icalData, Following, utc(15, 14), { summary: "New" }),
					[
						["13 09:00", "14 09:00", "15 09:00"],
						["15 14:00", "16 09:00", "17 09:00"],
					],
				);
				assert.deepEqual(
					await change(icalData, Following, utc(15, 14), move(16, 15)),
					[
						["13 09:00", "14 09:00", "15 09:00"],
						["16 15:00", "17 10:00", "18 10:00"],
					],
				);
			});

			it(`moves a series along with a date added in ${zone}, with ${rule}`, async () => {
				const moved = [
					["13 10:00", "14 10:00", "15 10:00", "15 15:00", "16 10:00"].concat(
						"17 10:00",
					),
				];
				const icalData = daily(rule, added);

				assert.deepEqual(
					await change(icalData, All, utc(14, 9), move(14, 10)),
					moved,
				);
				assert.deepEqual(
					await change(icalData, All, utc(15, 14), move(15, 15)),
					moved,
				);
			});
		}
	}

	it("starts the rest at the added date once the rule has ended", async () => {
		const icalData = daily(
			"UNTIL=20261014T070000Z",
			"RDATE;TZID=Europe/Amsterdam:20261015T140000,20261016T180000",
		);

		assert.deepEqual(
			await change(icalData, Following, utc(15, 14), move(15, 16)),
			[
				["13 09:00", "14 09:00"],
				["15 16:00", "16 20:00"],
			],
		);
	});

	it("starts a new rule at the added date it was picked on", async () => {
		assert.deepEqual(
			await change(
				daily("COUNT=5", "RDATE;TZID=Europe/Amsterdam:20261015T140000"),
				Following,
				utc(15, 14),
				{ recurrenceRule: "FREQ=WEEKLY;COUNT=2" },
			),
			[
				["13 09:00", "14 09:00", "15 09:00"],
				["15 14:00", "22 14:00"],
			],
		);
	});

	it("keeps an added date that was taken out or changed that way", async () => {
		const icalData = singleEvent(
			"DTSTART:20261013T070000Z",
			"DTEND:20261013T080000Z",
			"RRULE:FREQ=DAILY;COUNT=2",
			"RDATE:20261013T120000Z,20261014T120000Z",
			"EXDATE:20261013T120000Z",
			"END:VEVENT",
			"BEGIN:VEVENT",
			"UID:fixture@example.com",
			"RECURRENCE-ID:20261014T120000Z",
			"DTSTART:20261014T160000Z",
			"DTEND:20261014T170000Z",
		);

		assert.deepEqual(await change(icalData, All, utc(13, 9), move(13, 10)), [
			["13 10:00", "14 10:00", "14 18:00"],
		]);
	});

	it("has a date once that the rule gives as well", async () => {
		const icalData = daily(
			"COUNT=3",
			"RDATE;TZID=Europe/Amsterdam:20261014T090000",
		);

		assert.deepEqual(await shown(icalData), [
			"13 09:00",
			"14 09:00",
			"15 09:00",
		]);
		assert.deepEqual(
			await change(icalData, Following, utc(14, 9), move(14, 10)),
			[["13 09:00"], ["14 10:00", "15 10:00"]],
		);
		const deleted = await applyScopedDelete(
			await read(icalData),
			"",
			input(This, utc(14, 9)),
		);
		assert.ok(deleted.ok && deleted.value.kind === "Replace");
		assert.deepEqual(await shown(deleted.value.icalData), [
			"13 09:00",
			"15 09:00",
		]);
	});

	it("moves an added date by as much as the series' zone is off UTC", async () => {
		const zoned = daily(
			"COUNT=2",
			"RDATE;TZID=Europe/Amsterdam:20261014T140000",
		).replace(
			"BEGIN:VEVENT",
			[...AMSTERDAM_VTIMEZONE, "BEGIN:VEVENT"].join("\r\n"),
		);

		assert.deepEqual(await change(zoned, All, utc(13, 9), move(13, 7)), [
			["13 07:00", "14 07:00", "14 12:00"],
		]);
	});

	it("keeps a date that was changed to another zone on its side of a split", async () => {
		const icalData = daily(
			"COUNT=3",
			"END:VEVENT",
			"BEGIN:VEVENT",
			"UID:fixture@example.com",
			"RECURRENCE-ID;TZID=Europe/Amsterdam:20261014T090000",
			"DTSTART;TZID=Asia/Tokyo:20261014T190000",
			"DTEND;TZID=Asia/Tokyo:20261014T200000",
		);

		assert.deepEqual(
			await change(icalData, Following, utc(14, 9), { summary: "New" }),
			[["13 09:00"], ["14 12:00", "15 09:00"]],
		);
	});

	it("moves an added date as far as the person moved the series", async () => {
		// The first Monday becomes the first Tuesday, which is six days earlier
		// in September.
		assert.deepEqual(
			await change(
				singleEvent(
					"DTSTART:20260907T090000Z",
					"DTEND:20260907T100000Z",
					"RRULE:FREQ=MONTHLY;BYDAY=1MO;COUNT=3",
					"RDATE:20260916T120000Z",
				),
				All,
				"2026-10-05T09:00:00Z",
				{ start: "2026-10-06T09:00:00Z", end: "2026-10-06T10:00:00Z" },
			),
			[["01 11:00", "17 14:00", "06 11:00", "03 10:00"]],
		);
	});

	it("moves a monthly series from a date added on another day of the month", async () => {
		const icalData = singleEvent(
			"DTSTART:20261015T070000Z",
			"DTEND:20261015T080000Z",
			"RRULE:FREQ=MONTHLY;BYMONTHDAY=15;COUNT=2",
			"RDATE:20261020T070000Z",
		);

		assert.deepEqual(await change(icalData, All, utc(20, 9), move(21, 9)), [
			["16 09:00", "21 09:00", "16 08:00"],
		]);
	});

	it("keeps an added date that the rule gave as well, when the rule changes", async () => {
		assert.deepEqual(
			await change(
				daily("COUNT=3", "RDATE;TZID=Europe/Amsterdam:20261014T090000"),
				All,
				utc(13, 9),
				{ ...move(13, 9), recurrenceRule: "FREQ=WEEKLY;COUNT=2" },
			),
			[["13 09:00", "14 09:00", "20 09:00"]],
		);
	});

	it("keeps an added date taken out that the old rule gave as well", async () => {
		assert.deepEqual(
			await change(
				daily(
					"COUNT=3",
					"RDATE;TZID=Europe/Amsterdam:20261014T090000",
					"EXDATE;TZID=Europe/Amsterdam:20261014T090000",
				),
				All,
				utc(13, 9),
				{ ...move(13, 9), recurrenceRule: "FREQ=WEEKLY;COUNT=2" },
			),
			[["13 09:00", "20 09:00"]],
		);
	});

	it("deletes one date of a second rule after the first has ended", async () => {
		const write = await applyScopedDelete(
			await read(daily("COUNT=2", "RRULE:FREQ=WEEKLY")),
			"",
			input(This, utc(20, 9)),
		);

		assert.ok(write.ok && write.value.kind === "Replace");
		assert.deepEqual((await shown(write.value.icalData)).slice(0, 3), [
			"13 09:00",
			"14 09:00",
			"27 09:00",
		]);
	});

	it("takes out an added date in the hour the clock shows twice", async () => {
		const write = await applyScopedDelete(
			await read(daily("COUNT=2", "RDATE:20261025T003000Z")),
			"",
			input(This, "2026-10-25T00:30:00Z"),
		);

		assert.ok(write.ok && write.value.kind === "Replace");
		assert.ok(
			events(write.value.icalData)[0]?.includes("EXDATE:20261025T003000Z"),
		);
		assert.deepEqual(await shown(write.value.icalData), [
			"13 09:00",
			"14 09:00",
		]);
	});

	it("refuses to move an added date to a day its series can't follow to", async () => {
		const write = await applyScopedUpdate(
			await read(
				daily(
					"BYDAY=MO,TU,WE,TH,FR;COUNT=9",
					"RDATE;TZID=Europe/Amsterdam:20261017T140000",
				),
			),
			"",
			input(All, utc(17, 14)),
			move(18, 14),
		);

		assert.ok(!write.ok);
		assert.equal(write.error.code, "UnmovableRecurrenceRule");
		assert.match(write.error.message, /cannot move to 2026-10-18/);
	});
});

describe("splitting a series whose DTSTART is not a UTC instant", () => {
	const openEnded = (...dtLines: string[]) =>
		ical(
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VEVENT",
			"UID:series@example.com",
			...dtLines,
			"SUMMARY:Series",
			"RRULE:FREQ=WEEKLY",
			"END:VEVENT",
			"END:VCALENDAR",
		);

	// A zone behind UTC is what exposes it: a UTC UNTIL derived from the split
	// instant lands after the raw value the expander compares it to, so the head
	// keeps the occurrence the tail already starts with.
	const BEHIND_UTC = "America/New_York";

	const splitAtSecondSlot = async (icalData: string) => {
		const before = expandCalendar(await read(icalData), BEHIND_UTC);
		const at = before.occurrences[1]?.startAt as string;
		const write = await applyScopedUpdate(
			await read(icalData),
			BEHIND_UTC,
			input(RecurrenceScope.Following, at),
			{ summary: "Series (changed)" },
		);
		assert.ok(write.ok, JSON.stringify(write));
		assert.ok(write.value.kind === "Split");
		return {
			at,
			head: expandCalendar(await read(write.value.icalData), BEHIND_UTC),
			tail: expandCalendar(await read(write.value.following), BEHIND_UTC),
			rule: write.value.icalData
				.split("\r\n")
				.find((line) => line.startsWith("RRULE")),
		};
	};

	for (const [frame, dtLines] of Object.entries({
		"an all-day series": [
			"DTSTART;VALUE=DATE:20260601",
			"DTEND;VALUE=DATE:20260602",
		],
		"a floating series": ["DTSTART:20260601T090000", "DTEND:20260601T100000"],
		"a series naming a zone the resource does not define": [
			"DTSTART;TZID=Europe/Amsterdam:20260601T090000",
			"DTEND;TZID=Europe/Amsterdam:20260601T100000",
		],
		"a UTC series": ["DTSTART:20260601T090000Z", "DTEND:20260601T100000Z"],
	})) {
		it(`leaves the split occurrence to the remainder for ${frame}`, async () => {
			const { at, head, tail } = await splitAtSecondSlot(openEnded(...dtLines));

			assert.equal(
				head.occurrences.some((occurrence) => occurrence.startAt === at),
				false,
				"the truncated head still produced the occurrence it was split at",
			);
			assert.equal(tail.occurrences[0]?.startAt, at);
		});
	}

	it("writes UNTIL as a date for an all-day series, as RFC 5545 3.3.10 requires", async () => {
		const { rule } = await splitAtSecondSlot(
			openEnded("DTSTART;VALUE=DATE:20260601", "DTEND;VALUE=DATE:20260602"),
		);

		assert.equal(rule, "RRULE:FREQ=WEEKLY;UNTIL=20260607");
	});

	it("ends before the split when the clock skips the hour of the split", async () => {
		const calendar = await read(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				...AMSTERDAM_VTIMEZONE,
				"BEGIN:VEVENT",
				"UID:night@example.com",
				"DTSTART;TZID=Europe/Amsterdam:20260327T020000",
				"DTEND;TZID=Europe/Amsterdam:20260327T030000",
				"RRULE:FREQ=DAILY",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		const write = await applyScopedDelete(
			calendar,
			"",
			input(RecurrenceScope.Following, "2026-03-29T00:00:00Z"),
		);

		assert.ok(write.ok && write.value.kind === "Replace");
		const { occurrences } = expandCalendar(
			await read(write.value.icalData),
			"",
		);
		assert.deepEqual(
			occurrences.map(({ startAt }) => startAt),
			["2026-03-27T01:00:00Z", "2026-03-28T01:00:00Z"],
		);
	});

	it("writes UNTIL in UTC for a series that names an instant", async () => {
		const { rule } = await splitAtSecondSlot(
			openEnded("DTSTART:20260601T090000Z", "DTEND:20260601T100000Z"),
		);

		assert.equal(rule, "RRULE:FREQ=WEEKLY;UNTIL=20260608T085959Z");
	});

	it("writes UNTIL in UTC for a zone the resource does not define", async () => {
		const { rule } = await splitAtSecondSlot(
			openEnded(
				"DTSTART;TZID=Europe/Amsterdam:20260601T090000",
				"DTEND;TZID=Europe/Amsterdam:20260601T100000",
			),
		);

		assert.equal(rule, "RRULE:FREQ=WEEKLY;UNTIL=20260608T065959Z");
	});

	it("ends before the split when the clock skips the hour before it", async () => {
		const { at, head } = await splitAtSecondSlot(
			openEnded(
				"DTSTART;TZID=Europe/Amsterdam:20260322T030000",
				"DTEND;TZID=Europe/Amsterdam:20260322T040000",
			),
		);

		assert.equal(at, "2026-03-29T01:00:00Z");
		assert.deepEqual(
			head.occurrences.map(({ startAt }) => startAt),
			["2026-03-22T02:00:00Z"],
		);
	});
});

const series = (...eventLines: string[]) =>
	ical(
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"BEGIN:VEVENT",
		"UID:series@example.com",
		"SUMMARY:Stand-up",
		...eventLines,
		"END:VEVENT",
		"END:VCALENDAR",
	);

const withOverride = (masterLines: string[], overrideLines: string[]) =>
	ical(
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		...AMSTERDAM_VTIMEZONE,
		"BEGIN:VEVENT",
		"UID:series@example.com",
		"SUMMARY:Stand-up",
		...masterLines,
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:series@example.com",
		...overrideLines,
		"END:VEVENT",
		"END:VCALENDAR",
	);

const starts = async (icalData: string, collectionTimezone = "") =>
	expandCalendar(await read(icalData), collectionTimezone).occurrences.map(
		(occurrence) => occurrence.startAt,
	);

const replaced = (
	write: Awaited<ReturnType<typeof applyScopedUpdate>>,
): string => {
	assert.ok(write.ok, `expected a write, got ${JSON.stringify(write)}`);
	assert.ok(write.value.kind === "Replace");
	return write.value.icalData;
};

describe("a series that ends in another zone than it starts in", () => {
	for (const scope of [RecurrenceScope.This, RecurrenceScope.Following]) {
		for (const end of [
			"DTEND:20260301T120000Z",
			"DTEND;TZID=Europe/Amsterdam:20260301T130000",
		]) {
			it(`keeps its length under scope=${scope} with ${end}`, async () => {
				const write = await applyScopedUpdate(
					await read(
						series(
							"DTSTART;TZID=Asia/Tokyo:20260301T200000",
							end,
							"RRULE:FREQ=DAILY;COUNT=3",
						),
					),
					"Europe/Amsterdam",
					input(scope, "2026-03-02T11:00:00Z"),
					{ summary: "Stand-up (changed)" },
				);

				assert.ok(write.ok);
				assert.ok(write.value.kind !== "Delete");
				const changed =
					write.value.kind === "Split"
						? write.value.following
						: write.value.icalData;
				const { occurrences } = expandCalendar(
					await read(changed),
					"Europe/Amsterdam",
				);
				assert.equal(
					occurrences.find(({ startAt }) => startAt === "2026-03-02T11:00:00Z")
						?.endAt,
					"2026-03-02T12:00:00Z",
				);
			});
		}
	}
});

describe("a series that moves an hour later", () => {
	const starts = async (
		lines: string[],
		scope: RecurrenceScopeValue,
		recurrenceId: string,
		patch: { start: string; end: string },
	): Promise<string[]> => {
		const write = await applyScopedUpdate(
			await read(series(...lines)),
			"",
			input(scope, recurrenceId),
			patch,
		);
		assert.ok(write.ok);
		assert.ok(write.value.kind !== "Delete");
		const moved =
			write.value.kind === "Split"
				? write.value.following
				: write.value.icalData;
		return expandCalendar(await read(moved), "").occurrences.map(
			({ startAt }) => startAt,
		);
	};

	it("keeps the last date of what follows a split, and leaves out what was taken out", async () => {
		const lines = [
			"DTSTART;TZID=America/New_York:20260601T090000",
			"DTEND;TZID=America/New_York:20260601T100000",
			"RRULE:FREQ=DAILY;UNTIL=20260605T130000Z",
			"EXDATE;TZID=America/New_York:20260604T090000",
		];

		assert.deepEqual(
			await starts(lines, RecurrenceScope.Following, "2026-06-03T13:00:00Z", {
				start: "2026-06-03T10:00:00-04:00",
				end: "2026-06-03T11:00:00-04:00",
			}),
			["2026-06-03T14:00:00Z", "2026-06-05T14:00:00Z"],
		);
		assert.deepEqual(
			await starts(lines, RecurrenceScope.Following, "2026-06-01T13:00:00Z", {
				start: "2026-06-01T10:00:00-04:00",
				end: "2026-06-01T11:00:00-04:00",
			}),
			[
				"2026-06-01T14:00:00Z",
				"2026-06-02T14:00:00Z",
				"2026-06-03T14:00:00Z",
				"2026-06-05T14:00:00Z",
			],
		);
	});

	it("leaves out the last date when that was taken out in UTC", async () => {
		assert.deepEqual(
			await starts(
				[
					"DTSTART;TZID=Australia/Sydney:20260601T083000",
					"DTEND;TZID=Australia/Sydney:20260601T093000",
					"RRULE:FREQ=DAILY;UNTIL=20260602T235959Z",
					"EXDATE:20260602T223000Z",
				],
				RecurrenceScope.All,
				"2026-05-31T22:30:00Z",
				{
					start: "2026-06-01T09:30:00+10:00",
					end: "2026-06-01T10:30:00+10:00",
				},
			),
			["2026-05-31T23:30:00Z", "2026-06-01T23:30:00Z"],
		);
	});
});

describe("a whole-series edit to another day", () => {
	it("moves a weekly rule's weekday with a Monday series moved to Tuesday", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-14T09:00:00Z"),
				{ start: "2026-09-15T09:00:00Z", end: "2026-09-15T10:00:00Z" },
			),
		);

		const [master] = events(icalData);
		assert.ok(
			master?.includes("RRULE:FREQ=WEEKLY;COUNT=4;BYDAY=TU"),
			`the rule names the new day: ${master?.join(" | ")}`,
		);
		assert.deepEqual(await starts(icalData), [
			"2026-09-08T09:00:00Z",
			"2026-09-15T09:00:00Z",
			"2026-09-22T09:00:00Z",
			"2026-09-29T09:00:00Z",
		]);
	});

	it("moves a weekly rule's weekday when the edit names no occurrence", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-09-08T09:00:00Z",
				end: "2026-09-08T10:00:00Z",
			}),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-08T09:00:00Z",
			"2026-09-15T09:00:00Z",
			"2026-09-22T09:00:00Z",
		]);
	});

	it("moves every weekday of a rule that names several", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-09T09:00:00Z"),
				{ start: "2026-09-10T09:00:00Z", end: "2026-09-10T10:00:00Z" },
			),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-08T09:00:00Z",
			"2026-09-10T09:00:00Z",
			"2026-09-15T09:00:00Z",
			"2026-09-17T09:00:00Z",
		]);
	});

	it("names the new weekday and its place in the month for a monthly rule", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260914T090000Z",
				"DTEND:20260914T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=2MO;COUNT=3",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-14T09:00:00Z"),
				{ start: "2026-09-15T09:00:00Z", end: "2026-09-15T10:00:00Z" },
			),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-15T09:00:00Z",
			"2026-10-20T09:00:00Z",
			"2026-11-17T09:00:00Z",
		]);
	});

	it("keeps a monthly rule counting from the end of the month", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260925T090000Z",
				"DTEND:20260925T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-09-24T09:00:00Z",
				end: "2026-09-24T10:00:00Z",
			}),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-24T09:00:00Z",
			"2026-10-29T09:00:00Z",
			"2026-11-26T09:00:00Z",
		]);
	});

	it("moves the month of a yearly rule pinned to a month and weekday", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260930T090000Z",
				"DTEND:20260930T100000Z",
				"RRULE:FREQ=YEARLY;BYMONTH=9;BYDAY=-1WE;COUNT=2",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-10-01T09:00:00Z",
				end: "2026-10-01T10:00:00Z",
			}),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-10-01T09:00:00Z",
			"2027-10-07T09:00:00Z",
		]);
	});

	it("leaves a rule alone when the edit also sets the rule", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-09-08T09:00:00Z",
				end: "2026-09-08T10:00:00Z",
				recurrenceRule: "FREQ=WEEKLY;BYDAY=TU,TH;COUNT=3",
			}),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-08T09:00:00Z",
			"2026-09-10T09:00:00Z",
			"2026-09-15T09:00:00Z",
		]);
	});

	it("refuses a move a rule with two numbered weekdays cannot follow", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=1MO,3MO;COUNT=4",
			),
		);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-07T09:00:00Z"),
			{ start: "2026-09-08T09:00:00Z", end: "2026-09-08T10:00:00Z" },
		);

		assert.equal(write.ok, false);
		assert.ok(!write.ok);
		assert.equal(write.error.code, "UnmovableRecurrenceRule");
		assert.match(write.error.message, /Pick a new repeat/);
		assert.match(write.error.message, /move only this event/);
		assert.doesNotMatch(write.error.message, /recurrenceRule|scope=|BYDAY/);
	});

	it("refuses a move a rule pinned by BYSETPOS cannot follow", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260930T090000Z",
				"DTEND:20260930T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3",
			),
		);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All),
			{ start: "2026-09-29T09:00:00Z", end: "2026-09-29T10:00:00Z" },
		);

		assert.ok(!write.ok);
		assert.equal(write.error.code, "UnmovableRecurrenceRule");
	});

	it("keeps a weekly rule without a weekday on the new start's day", async () => {
		const calendar = await read(WEEKLY);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-14T09:00:00Z"),
				{ start: "2026-09-15T09:00:00Z", end: "2026-09-15T10:00:00Z" },
			),
		);

		const [master] = events(icalData);
		assert.ok(master?.includes("RRULE:FREQ=WEEKLY;COUNT=5"));
		assert.equal((await starts(icalData))[0], "2026-09-08T09:00:00Z");
	});
});

describe("a whole-series time change with per-occurrence changes", () => {
	const deletedAndEdited = withOverride(
		[
			"DTSTART:20260907T090000Z",
			"DTEND:20260907T100000Z",
			"RRULE:FREQ=WEEKLY;COUNT=5",
			"EXDATE:20260914T090000Z",
		],
		[
			"RECURRENCE-ID:20260921T090000Z",
			"DTSTART:20260921T130000Z",
			"DTEND:20260921T140000Z",
			"SUMMARY:Stand-up, moved",
		],
	);

	it("keeps a deleted occurrence deleted and an edited one shown once", async () => {
		const calendar = await read(deletedAndEdited);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-28T09:00:00Z"),
				{ start: "2026-09-28T10:00:00Z", end: "2026-09-28T11:00:00Z" },
			),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-07T10:00:00Z",
			"2026-09-21T13:00:00Z",
			"2026-09-28T10:00:00Z",
			"2026-10-05T10:00:00Z",
		]);
	});

	it("keeps them when the edit names no occurrence", async () => {
		const calendar = await read(deletedAndEdited);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-09-07T10:00:00Z",
				end: "2026-09-07T11:00:00Z",
			}),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-07T10:00:00Z",
			"2026-09-21T13:00:00Z",
			"2026-09-28T10:00:00Z",
			"2026-10-05T10:00:00Z",
		]);
	});

	it("keeps them when the series moves to another weekday", async () => {
		const calendar = await read(
			withOverride(
				[
					"DTSTART:20260907T090000Z",
					"DTEND:20260907T100000Z",
					"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=5",
					"EXDATE:20260914T090000Z",
				],
				[
					"RECURRENCE-ID:20260921T090000Z",
					"DTSTART:20260921T130000Z",
					"DTEND:20260921T140000Z",
					"SUMMARY:Stand-up, moved",
				],
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-28T09:00:00Z"),
				{ start: "2026-09-29T10:00:00Z", end: "2026-09-29T11:00:00Z" },
			),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-08T10:00:00Z",
			"2026-09-21T13:00:00Z",
			"2026-09-29T10:00:00Z",
			"2026-10-06T10:00:00Z",
		]);
	});

	it("keeps them on a monthly rule whose occurrences do not move by the same days", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260914T090000Z",
				"DTEND:20260914T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=2MO;COUNT=3",
				"EXDATE:20261012T090000Z",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-09-15T09:00:00Z",
				end: "2026-09-15T10:00:00Z",
			}),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-15T09:00:00Z",
			"2026-11-17T09:00:00Z",
		]);
	});

	it("moves an occurrence edited only in its title along with the series", async () => {
		const calendar = await read(
			withOverride(
				[
					"DTSTART:20260907T090000Z",
					"DTEND:20260907T100000Z",
					"RRULE:FREQ=WEEKLY;COUNT=3",
				],
				[
					"RECURRENCE-ID:20260914T090000Z",
					"DTSTART:20260914T090000Z",
					"DTEND:20260914T100000Z",
					"SUMMARY:Stand-up, renamed",
				],
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-09-07T10:00:00Z",
				end: "2026-09-07T11:30:00Z",
			}),
		);

		const expanded = expandCalendar(await read(icalData), "").occurrences;
		assert.deepEqual(
			expanded.map((occurrence) => [occurrence.startAt, occurrence.endAt]),
			[
				["2026-09-07T10:00:00Z", "2026-09-07T11:30:00Z"],
				["2026-09-14T10:00:00Z", "2026-09-14T11:30:00Z"],
				["2026-09-21T10:00:00Z", "2026-09-21T11:30:00Z"],
			],
		);
	});

	it("keeps them on a zoned series across a clock change", async () => {
		const calendar = await read(
			withOverride(
				[
					"DTSTART;TZID=Europe/Amsterdam:20261015T090000",
					"DTEND;TZID=Europe/Amsterdam:20261015T100000",
					"RRULE:FREQ=WEEKLY;COUNT=4",
					"EXDATE;TZID=Europe/Amsterdam:20261022T090000",
				],
				[
					"RECURRENCE-ID;TZID=Europe/Amsterdam:20261029T090000",
					"DTSTART;TZID=Europe/Amsterdam:20261029T150000",
					"DTEND;TZID=Europe/Amsterdam:20261029T160000",
					"SUMMARY:Stand-up, moved",
				],
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"Europe/Amsterdam",
				input(RecurrenceScope.All, "2026-11-05T08:00:00Z"),
				{
					start: "2026-11-05T11:00:00+01:00",
					end: "2026-11-05T12:00:00+01:00",
					timeZone: "Europe/Amsterdam",
				},
			),
		);

		assert.deepEqual(await starts(icalData, "Europe/Amsterdam"), [
			"2026-10-15T09:00:00Z",
			"2026-10-29T14:00:00Z",
			"2026-11-05T10:00:00Z",
		]);
	});

	it("keeps them when the series becomes all-day", async () => {
		const calendar = await read(deletedAndEdited);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				allDay: true,
				start: "2026-09-07",
				end: "2026-09-08",
			}),
		);

		const expanded = await starts(icalData);
		assert.equal(expanded.length, 4);
		assert.ok(
			!expanded.some((start) => start.startsWith("2026-09-14")),
			`the deleted occurrence stays deleted: ${expanded.join(", ")}`,
		);
		assert.equal(
			expanded.filter((start) => start.startsWith("2026-09-21")).length,
			1,
			`the edited occurrence shows once: ${expanded.join(", ")}`,
		);
	});
});

describe("a whole-series move the review found", () => {
	const firstMonday = () =>
		read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=1MO;COUNT=4",
			),
		);

	it("takes a monthly weekday from the moved second occurrence", async () => {
		const icalData = replaced(
			await applyScopedUpdate(
				await firstMonday(),
				"",
				input(RecurrenceScope.All, "2026-10-05T09:00:00Z"),
				{ start: "2026-10-06T09:00:00Z", end: "2026-10-06T10:00:00Z" },
			),
		);

		const [master] = events(icalData);
		assert.ok(
			master?.includes("RRULE:FREQ=MONTHLY;COUNT=4;BYDAY=1TU"),
			`the rule is the first Tuesday: ${master?.join(" | ")}`,
		);
		assert.deepEqual(await starts(icalData), [
			"2026-09-01T09:00:00Z",
			"2026-10-06T09:00:00Z",
			"2026-11-03T09:00:00Z",
			"2026-12-01T09:00:00Z",
		]);
	});

	it("takes a monthly weekday from the moved third occurrence", async () => {
		const icalData = replaced(
			await applyScopedUpdate(
				await firstMonday(),
				"",
				input(RecurrenceScope.All, "2026-11-02T09:00:00Z"),
				{ start: "2026-11-03T09:00:00Z", end: "2026-11-03T10:00:00Z" },
			),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-01T09:00:00Z",
			"2026-10-06T09:00:00Z",
			"2026-11-03T09:00:00Z",
			"2026-12-01T09:00:00Z",
		]);
	});

	it("keeps the moved occurrence's place in its month for a second weekday", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260914T090000Z",
				"DTEND:20260914T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=2MO;COUNT=3",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-10-12T09:00:00Z"),
				{ start: "2026-10-13T09:00:00Z", end: "2026-10-13T10:00:00Z" },
			),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-08T09:00:00Z",
			"2026-10-13T09:00:00Z",
			"2026-11-10T09:00:00Z",
		]);
	});

	it("keeps a fifth weekday a fifth weekday", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260330T090000Z",
				"DTEND:20260330T100000Z",
				"RRULE:FREQ=MONTHLY;BYDAY=5MO;COUNT=2",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-03-31T09:00:00Z",
				end: "2026-03-31T10:00:00Z",
			}),
		);

		const [master] = events(icalData);
		assert.ok(
			master?.includes("RRULE:FREQ=MONTHLY;COUNT=2;BYDAY=5TU"),
			`the rule is the fifth Tuesday: ${master?.join(" | ")}`,
		);
		assert.deepEqual(await starts(icalData), [
			"2026-03-31T09:00:00Z",
			"2026-06-30T09:00:00Z",
		]);
	});

	it("keeps a daily Monday-to-Friday rule when the move stays on a weekday", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=6",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-07T09:00:00Z"),
				{ start: "2026-09-08T10:00:00Z", end: "2026-09-08T11:00:00Z" },
			),
		);

		const [master] = events(icalData);
		assert.ok(
			master?.includes("RRULE:FREQ=DAILY;COUNT=6;BYDAY=MO,TU,WE,TH,FR"),
			`the weekday set is kept: ${master?.join(" | ")}`,
		);
		assert.deepEqual(await starts(icalData), [
			"2026-09-07T10:00:00Z",
			"2026-09-08T10:00:00Z",
			"2026-09-09T10:00:00Z",
			"2026-09-10T10:00:00Z",
			"2026-09-11T10:00:00Z",
			"2026-09-14T10:00:00Z",
		]);
	});

	it("keeps the app's every-weekday rule when the move stays on a weekday", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=6",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-09T09:00:00Z"),
				{ start: "2026-09-10T09:00:00Z", end: "2026-09-10T10:00:00Z" },
			),
		);

		const [master] = events(icalData);
		assert.ok(
			master?.includes("RRULE:FREQ=WEEKLY;COUNT=6;BYDAY=MO,TU,WE,TH,FR"),
		);
		assert.deepEqual(await starts(icalData), [
			"2026-09-07T09:00:00Z",
			"2026-09-08T09:00:00Z",
			"2026-09-09T09:00:00Z",
			"2026-09-10T09:00:00Z",
			"2026-09-11T09:00:00Z",
			"2026-09-14T09:00:00Z",
		]);
	});

	it("refuses to move an every-weekday series onto a weekend", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=6",
			),
		);

		const write = await applyScopedUpdate(
			calendar,
			"",
			input(RecurrenceScope.All, "2026-09-11T09:00:00Z"),
			{ start: "2026-09-12T09:00:00Z", end: "2026-09-12T10:00:00Z" },
		);

		assert.ok(!write.ok);
		assert.equal(write.error.code, "UnmovableRecurrenceRule");
	});

	it("moves an end date with the series so the last occurrence stays", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260928T090000Z",
				"EXDATE:20260928T090000Z",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(
				calendar,
				"",
				input(RecurrenceScope.All, "2026-09-14T09:00:00Z"),
				{ start: "2026-09-15T09:00:00Z", end: "2026-09-15T10:00:00Z" },
			),
		);

		const [master] = events(icalData);
		assert.ok(
			master?.includes("RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20260929T090000Z"),
			`the end date moves with the series: ${master?.join(" | ")}`,
		);
		assert.deepEqual(await starts(icalData), [
			"2026-09-08T09:00:00Z",
			"2026-09-15T09:00:00Z",
			"2026-09-22T09:00:00Z",
		]);
	});

	it("keeps the last occurrence of a series with an end date moved later in the day", async () => {
		const calendar = await read(
			series(
				"DTSTART:20260907T090000Z",
				"DTEND:20260907T100000Z",
				"RRULE:FREQ=WEEKLY;UNTIL=20260928T090000Z",
				"EXDATE:20260921T090000Z",
			),
		);

		const icalData = replaced(
			await applyScopedUpdate(calendar, "", input(RecurrenceScope.All), {
				start: "2026-09-07T10:00:00Z",
				end: "2026-09-07T11:00:00Z",
			}),
		);

		assert.deepEqual(await starts(icalData), [
			"2026-09-07T10:00:00Z",
			"2026-09-14T10:00:00Z",
			"2026-09-28T10:00:00Z",
		]);
	});
});

describe("withoutLaterParts", () => {
	const TIMED: CalendarEventFields = {
		summary: "Stand-up",
		description: "",
		location: "",
		start: "2026-10-05T09:00:00+02:00",
		end: "2026-10-05T09:30:00+02:00",
		allDay: false,
		timeZone: "Europe/Amsterdam",
		status: "Confirmed",
		transparency: "Opaque",
		recurrenceRule: "FREQ=DAILY;COUNT=10",
	};
	const ALL_DAY: CalendarEventFields = {
		...TIMED,
		start: "2026-10-05",
		end: "2026-10-06",
		allDay: true,
		timeZone: "",
	};
	/** Splits a series at its date with this number, counted from 0. */
	const splitAt = async (fields: CalendarEventFields, index: number) => {
		const built = await buildEventCalendar(fields, "root@example.com");
		assert.ok(built.ok);
		const { occurrences } = expandCalendar(await read(built.value), "");
		const at = occurrences[index]?.recurrenceId;
		assert.ok(at);
		const write = await applyScopedUpdate(
			await read(built.value),
			"",
			{
				scope: RecurrenceScope.Following,
				recurrenceId: at,
				followingUid: "later@example.com",
			},
			{ summary: "Later" },
		);
		assert.ok(write.ok);
		assert.ok(write.value.kind === "Split");
		return {
			first: write.value.icalData,
			name: laterPartNameOf("later1", write.value.splitAt),
		};
	};
	const daysOf = async (fields: CalendarEventFields, name: string) => {
		const kept = await withoutLaterParts(fields, "", [name]);
		assert.ok(kept.ok, JSON.stringify(kept));
		const built = await buildEventCalendar(kept.value, "root@example.com");
		assert.ok(built.ok);
		return expandCalendar(await read(built.value), "").occurrences.map(
			({ startAt }) => startAt.slice(5, 10),
		);
	};

	for (const [what, fields] of Object.entries({
		"a number of dates": TIMED,
		"an end": { ...TIMED, recurrenceRule: "FREQ=DAILY;UNTIL=20261014T070000Z" },
		"no end": { ...TIMED, recurrenceRule: "FREQ=WEEKLY;BYDAY=MO,WE,FR" },
		"a clock change": { ...TIMED, recurrenceRule: "FREQ=WEEKLY;COUNT=10" },
		"no time zone": { ...TIMED, timeZone: "" },
		"whole days": ALL_DAY,
		"whole days and no end": { ...ALL_DAY, recurrenceRule: "FREQ=MONTHLY" },
		"several dates a day": {
			...TIMED,
			recurrenceRule: "FREQ=DAILY;BYHOUR=9,12,15;COUNT=30",
		},
		"a date each hour": { ...TIMED, recurrenceRule: "FREQ=HOURLY;COUNT=60" },
	})) {
		it(`gives the first part as the split left it, with ${what}`, async () => {
			for (const index of [1, 4, 7]) {
				const { first, name } = await splitAt(fields, index);

				const kept = await withoutLaterParts(fields, "", [name]);

				assert.ok(kept.ok, JSON.stringify(kept));
				const again = await buildEventCalendar(kept.value, "root@example.com");
				assert.ok(again.ok);
				assert.ok(await saysTheSame(again.value, first, ""), `at ${index}`);
			}
		});
	}

	it("ends before the day of the split when the new text has another start", async () => {
		const { name } = await splitAt(TIMED, 5);
		const days = ["10-05", "10-06", "10-07", "10-08", "10-09"];

		for (const [hour, expected] of [
			["2026-10-05T07:00:00+02:00", days],
			["2026-10-05T20:00:00+02:00", days],
			["2026-10-04T09:00:00+02:00", ["10-04", ...days]],
			["2026-10-07T09:00:00+02:00", days.slice(2)],
		] as const) {
			const end = hour.replace(":00:00", ":30:00");
			assert.deepEqual(
				await daysOf({ ...TIMED, start: hour, end }, name),
				expected,
				hour,
			);
		}
		assert.deepEqual(await daysOf(ALL_DAY, name), days);
		assert.deepEqual(
			await daysOf({ ...TIMED, recurrenceRule: "FREQ=DAILY;COUNT=3" }, name),
			days.slice(0, 3),
		);
	});

	it("ends at the first of several splits", async () => {
		const { name: later } = await splitAt(TIMED, 7);
		const { name: earlier } = await splitAt(TIMED, 2);

		const kept = await withoutLaterParts(TIMED, "", [later, earlier]);

		assert.ok(kept.ok);
		assert.equal(kept.value.recurrenceRule, "FREQ=DAILY;COUNT=2");
	});

	it("refuses a series that starts where the later part does", async () => {
		const { name } = await splitAt(TIMED, 2);

		const kept = await withoutLaterParts(
			{ ...TIMED, start: "2026-10-07T08:00:00+02:00" },
			"",
			[name],
		);

		assert.ok(!kept.ok);
		assert.equal(kept.error.code, "UnsplittableSeries");
	});

	it("takes the date of a split only from a name that this server gives", async () => {
		const { name } = await splitAt(TIMED, 2);

		assert.deepEqual(
			await withoutLaterParts(TIMED, "", [waitingInvitationName(name)]),
			{ ok: true, value: TIMED },
		);
	});
});
