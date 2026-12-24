import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AMSTERDAM_VTIMEZONE, ical, singleEvent } from "./fixtures.js";
import {
	CANCELLED_DATE_PARAMETER,
	type EventPart,
	keepEventDates,
	mergeEventParts,
} from "./provider-event.js";

const ZONE = "Europe/Amsterdam";
const TUESDAY = "2026-09-08T07:00:00Z";
const WEDNESDAY = "2026-09-09T07:00:00Z";

const inAmsterdam = (...lines: string[]): string =>
	ical(
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		...AMSTERDAM_VTIMEZONE,
		"BEGIN:VEVENT",
		"UID:daily@example.com",
		...lines,
		"END:VEVENT",
		"END:VCALENDAR",
	);

const part = (
	icalData: string,
	recurrenceId = "",
	state: EventPart["state"] = "Present",
): EventPart => ({
	at: { calendarId: "team", eventId: "daily", recurrenceId },
	state,
	icalData,
});

const series = (summary = "Daily", rule = "FREQ=DAILY;COUNT=5") =>
	part(
		inAmsterdam(
			"DTSTART;TZID=Europe/Amsterdam:20260907T090000",
			"DURATION:PT1H",
			`RRULE:${rule}`,
			`SUMMARY:${summary}`,
		),
	);
const single = part(
	singleEvent("DTSTART:20260907T090000Z", "SUMMARY:Once only"),
);
const changedTuesday = part(
	inAmsterdam(
		"RECURRENCE-ID;TZID=Europe/Amsterdam:20260908T090000",
		"DTSTART;TZID=Europe/Amsterdam:20260908T140000",
		"DURATION:PT1H",
		"SUMMARY:Later",
	),
	TUESDAY,
);
const cancelled = (day: string, slot: string) =>
	part(
		inAmsterdam(`RECURRENCE-ID;TZID=Europe/Amsterdam:${day}T090000`),
		slot,
		"Cancelled",
	);
const noTuesday = cancelled("20260908", TUESDAY);
const noWednesday = cancelled("20260909", WEDNESDAY);

const merge = async (stored: string | null, ...parts: EventPart[]) => {
	const merged = await mergeEventParts(stored, parts, ZONE);
	assert.ok(merged.ok, JSON.stringify(merged));
	return merged.value;
};

const storedOf = async (...parts: EventPart[]): Promise<string> => {
	const { icalData } = await merge(null, ...parts);
	assert.ok(icalData);
	return icalData;
};

const LEFT_OUT = `EXDATE;TZID=Europe/Amsterdam;${CANCELLED_DATE_PARAMETER.toUpperCase()}=TRUE:`;

describe("mergeEventParts", () => {
	it("keeps an event without dates of its own as it came", async () => {
		assert.equal(await storedOf(single), single.icalData);
		assert.equal(
			await storedOf(series("Old"), series("New")),
			series("New").icalData,
		);
	});

	it("gives one text however the parts came", async () => {
		const together = await storedOf(series(), changedTuesday, noWednesday);
		const later = await merge(
			(await merge(await storedOf(series()), noWednesday)).icalData,
			changedTuesday,
		);

		assert.equal(later.icalData, together);
		assert.ok(together.includes(`${LEFT_OUT}20260909T090000`));
		assert.ok(together.includes("SUMMARY:Later"));
	});

	it("keeps the dates of a series that changed", async () => {
		const stored = await storedOf(series(), changedTuesday, noWednesday);

		const { icalData, needsFullRead } = await merge(stored, series("New"));

		assert.equal(
			icalData,
			await storedOf(series("New"), changedTuesday, noWednesday),
		);
		assert.equal(needsFullRead, false);
	});

	it("lets the last word on a date count", async () => {
		const changed = await storedOf(series(), changedTuesday);
		const without = await storedOf(series(), noTuesday);

		assert.equal((await merge(changed, noTuesday)).icalData, without);
		assert.equal((await merge(without, changedTuesday)).icalData, changed);
	});

	it("puts the provider's date in the place of one the person left out", async () => {
		const leftOut = series().icalData.replace(
			"SUMMARY:",
			"EXDATE;TZID=Europe/Amsterdam:20260908T090000\r\nSUMMARY:",
		);

		const { icalData } = await merge(leftOut, changedTuesday);

		assert.ok(icalData?.includes("SUMMARY:Later"));
		assert.ok(!icalData?.includes("EXDATE"));
	});

	it("needs no full read for a date that the person left out", async () => {
		const leftOut = series().icalData.replace(
			"SUMMARY:",
			"EXDATE;TZID=Europe/Amsterdam:20260908T090000\r\nSUMMARY:",
		);

		assert.deepEqual(await merge(leftOut, series(), noTuesday), {
			icalData: await storedOf(series(), noTuesday),
			needsFullRead: false,
		});
	});

	it("drops the dates of a series that became a single event", async () => {
		const stored = await storedOf(series(), changedTuesday);

		assert.equal((await merge(stored, single)).icalData, single.icalData);
	});

	it("leaves nothing of an event that was cancelled", async () => {
		const { icalData } = await merge(
			await storedOf(series(), changedTuesday),
			part("", "", "Cancelled"),
		);
		assert.equal(icalData, null);
	});

	for (const [name, stored, came, expected] of [
		["a new series", [], series(), true],
		["a series that moved", [series()], series("Daily", "FREQ=WEEKLY"), true],
		["a single event that became a series", [single], series(), true],
		[
			"a series with a changed date that went away",
			[series(), changedTuesday],
			part("", "", "Cancelled"),
			true,
		],
		[
			"a series without one that went away",
			[series()],
			part("", "", "Cancelled"),
			false,
		],
		["a new single event", [], single, false],
	] as const) {
		it(`asks ${expected ? "for" : "for no"} full read after ${name}`, async () => {
			const before = stored.length > 0 ? await storedOf(...stored) : null;

			assert.equal((await merge(before, came)).needsFullRead, expected);
		});
	}

	it("refuses a date without its series", async () => {
		const merged = await mergeEventParts(null, [changedTuesday], ZONE);

		assert.ok(!merged.ok);
		assert.equal(merged.error.code, "UnknownOccurrence");
	});
});

describe("keepEventDates", () => {
	it("takes out only the dates that aren't listed", async () => {
		const stored = await storedOf(series(), changedTuesday, noWednesday);
		const keeping = (...slots: string[]) =>
			keepEventDates(stored, new Set(["", ...slots]), ZONE);

		assert.deepEqual(await keeping(TUESDAY, WEDNESDAY), {
			ok: true,
			value: stored,
		});
		assert.deepEqual(await keeping(WEDNESDAY), {
			ok: true,
			value: await storedOf(series(), noWednesday),
		});
	});
});
