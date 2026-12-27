import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AMSTERDAM_VTIMEZONE, singleEvent } from "./fixtures.js";
import { whenInWords } from "./words.js";

const textOf = (...lines: string[]): Promise<string> =>
	whenInWords(singleEvent(...lines), "Asia/Tokyo");

const at = (zone: string, start: string, end: string): string[] => [
	`DTSTART;TZID=${zone}:${start}`,
	`DTEND;TZID=${zone}:${end}`,
];
const LUNCH = at("Europe/Amsterdam", "20260902T100000", "20260902T110000");

describe("whenInWords", () => {
	for (const [what, lines, expected] of [
		[
			"an event in summer",
			LUNCH,
			"Wednesday, 2 September 2026, 10:00–11:00, Central European Summer Time",
		],
		[
			"an event in winter",
			at("Europe/Amsterdam", "20261202T100000", "20261202T110000"),
			"Wednesday, 2 December 2026, 10:00–11:00, Central European Standard Time",
		],
		[
			"an event in UTC",
			["DTSTART:20260902T100000Z", "DTEND:20260902T110000Z"],
			"Wednesday, 2 September 2026, 10:00–11:00, Coordinated Universal Time",
		],
		[
			"an event without a zone, on the clock of its calendar",
			["DTSTART:20260902T100000", "DTEND:20260902T110000"],
			"Wednesday, 2 September 2026, 10:00–11:00, Japan Standard Time",
		],
		[
			"an event in a zone that only its maker knows",
			at("Office Time", "20260902T100000", "20260902T110000"),
			"Wednesday, 2 September 2026, 10:00–11:00, Office Time",
		],
		[
			"a flight, on the clock where it starts",
			[
				"DTSTART;TZID=Europe/Amsterdam:20260902T100000",
				"DTEND;TZID=America/New_York:20260902T120000",
			],
			"Wednesday, 2 September 2026, 10:00–18:00, Central European Summer Time",
		],
		[
			"a whole day",
			["DTSTART;VALUE=DATE:20260902", "DTEND;VALUE=DATE:20260903"],
			"Wednesday, 2 September 2026, all day",
		],
		[
			"several whole days",
			["DTSTART;VALUE=DATE:20260902", "DTEND;VALUE=DATE:20260905"],
			"Wednesday 2 September – Friday 4 September 2026, all day",
		],
	] as const) {
		it(`says when ${what} is`, async () => {
			// Intl puts narrow spaces around a dash.
			const text = (await textOf(...lines)).replace(/\u2009/g, " ");
			assert.equal(text, `When: ${expected}\n`);
		});
	}

	for (const [rule, repeats, last] of [
		["FREQ=DAILY", "Every day", "none"],
		["FREQ=DAILY;INTERVAL=2;COUNT=5", "Every 2 days", "Thursday, 10 September"],
		["FREQ=WEEKLY", "Every week on Wednesday", "none"],
		["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "Every weekday", "none"],
		[
			"FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=4",
			"Every 2 weeks on Monday, Wednesday and Friday",
			"Wednesday, 16 September",
		],
		// A series that is cut ends a second before the date that was next.
		[
			"FREQ=WEEKLY;UNTIL=20260916T075959Z",
			"Every week on Wednesday",
			"Wednesday, 9 September",
		],
		[
			"FREQ=WEEKLY;UNTIL=20260916T080000Z",
			"Every week on Wednesday",
			"Wednesday, 16 September",
		],
		["FREQ=MONTHLY", "Every month on day 2", "none"],
		["FREQ=MONTHLY;BYMONTHDAY=2,15", "Every month on day 2 and 15", "none"],
		["FREQ=MONTHLY;BYDAY=1WE", "Every month on the first Wednesday", "none"],
		[
			"FREQ=MONTHLY;BYDAY=WE;BYSETPOS=1",
			"Every month on the first Wednesday",
			"none",
		],
		["FREQ=YEARLY", "Every year on 2 September", "none"],
		[
			"FREQ=YEARLY;BYMONTH=9;BYDAY=1WE",
			"Every year on the first Wednesday of September",
			"none",
		],
		[
			"FREQ=MONTHLY;BYDAY=WE;BYMONTHDAY=2",
			"On the dates in the calendar part of this mail",
			"none",
		],
	] as const) {
		it(`says how ${rule} repeats`, async () => {
			const [, ...lines] = (await textOf(...LUNCH, `RRULE:${rule}`)).split(
				"\n",
			);
			const year = last.includes(",") ? " 2026" : "";
			assert.deepEqual(lines, [
				`Repeats: ${repeats}`,
				`Last date: ${last}${year}`,
				"",
			]);
		});
	}

	it("has a text for a series that takes too much work to count", async () => {
		const endless = singleEvent(...LUNCH, "RRULE:FREQ=SECONDLY;COUNT=9999999");
		const [head, event] = endless.split("BEGIN:VEVENT");
		const zone = AMSTERDAM_VTIMEZONE.join("\r\n");

		const text = await whenInWords(
			`${head}${zone}\r\nBEGIN:VEVENT${event}`,
			"UTC",
		);

		assert.match(text, /^When: Wednesday, 2 September 2026, 10:00/);
		assert.match(text, /\nLast date: too far ahead to say\n$/);
	});

	it("starts and ends a series with a date that was not taken out", async () => {
		const text = await textOf(
			...LUNCH,
			"RRULE:FREQ=WEEKLY;COUNT=4",
			"EXDATE;TZID=Europe/Amsterdam:20260902T100000,20260923T100000",
		);

		assert.match(text, /^When: Wednesday, 9 September 2026, 10:00/);
		assert.match(text, /\nLast date: Wednesday, 16 September 2026\n/);
		assert.match(text, /\nSome dates can be different or left out\.\n$/);
	});
});
