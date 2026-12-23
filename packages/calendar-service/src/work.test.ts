import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { singleEvent } from "./fixtures.js";
import { parseCalendar } from "./parse.js";
import { CalendarWork, EventRefused } from "./work.js";

describe("CalendarWork", () => {
	it("refuses an amount that isn't zero or more, and keeps what was left", () => {
		const shared = new CalendarWork(10);
		const work = new CalendarWork(10, shared);

		for (const units of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
			assert.throws(() => work.spend(units), EventRefused);
		}

		assert.equal(work.isSpent, false);
		work.spend(10);
		assert.throws(() => work.spend(1), EventRefused);
		assert.throws(() => shared.spend(1), EventRefused);
	});

	it("works a time zone out once for the events that share a budget", async () => {
		const event = singleEvent(
			"DTSTART;TZID=Old Town:20260302T090000",
			"DTEND;TZID=Old Town:20260302T100000",
		).replace(
			"BEGIN:VEVENT",
			[
				"BEGIN:VTIMEZONE",
				"TZID:Old Town",
				"BEGIN:STANDARD",
				"DTSTART:16010101T030000",
				"TZOFFSETFROM:+0200",
				"TZOFFSETTO:+0100",
				"RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
				"END:STANDARD",
				"BEGIN:DAYLIGHT",
				"DTSTART:16010101T020000",
				"TZOFFSETFROM:+0100",
				"TZOFFSETTO:+0200",
				"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
				"END:DAYLIGHT",
				"END:VTIMEZONE",
				"BEGIN:VEVENT",
			].join("\r\n"),
		);
		const shared = new CalendarWork(20_000);

		for (let count = 0; count < 5; count += 1) {
			const parsed = await parseCalendar(
				event,
				new CalendarWork(undefined, shared),
			);
			assert.ok(parsed.ok);
		}
	});
});
