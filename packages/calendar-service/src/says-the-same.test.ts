import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { messageSubjectOf, saysTheSame } from "./says-the-same.js";

const ZONE = "Europe/Amsterdam";
const ANN = "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ann@example.com";
const ANN_COMES =
	"ATTENDEE;PARTSTAT=ACCEPTED;X-REMIT-REPLY-STAMP=20260902T090000Z:mailto:ann@example.com";
const BOB = "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.com";

const vevent = (...lines: string[]): string[] => [
	"BEGIN:VEVENT",
	"UID:lunch@test",
	...lines,
	"END:VEVENT",
];
const calendar = (...lines: string[]): string =>
	[
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		...lines,
		"END:VCALENDAR",
		"",
	].join("\r\n");
const series = (...lines: string[]): string[] =>
	vevent(
		"DTSTAMP:20260901T090000Z",
		"DTSTART:20260902T100000Z",
		"DTEND:20260902T110000Z",
		"RRULE:FREQ=WEEKLY",
		"SUMMARY:Lunch",
		...lines,
	);
const date = (summary: string, ...lines: string[]): string[] =>
	vevent(
		"DTSTAMP:20260901T090000Z",
		"RECURRENCE-ID:20260909T100000Z",
		"DTSTART:20260909T100000Z",
		"DTEND:20260909T110000Z",
		`SUMMARY:${summary}`,
		...lines,
	);

const LUNCH = calendar(...series(ANN, BOB));

describe("saysTheSame", () => {
	for (const [what, other, expected] of [
		["the order of the guests", calendar(...series(BOB, ANN)), true],
		[
			"the program that wrote it",
			LUNCH.replace("-//test//EN", "-//other//EN"),
			true,
		],
		["the revision", calendar(...series("SEQUENCE:3", ANN, BOB)), true],
		["the answer of a guest", calendar(...series(ANN_COMES, BOB)), true],
		[
			"an answer to one date",
			calendar(...series(ANN, BOB), ...date("Lunch", ANN_COMES, BOB)),
			true,
		],
		[
			"the title of one date",
			calendar(...series(ANN, BOB), ...date("Dinner", ANN, BOB)),
			false,
		],
		["the guests", calendar(...series(ANN)), false],
		["the place", calendar(...series("LOCATION:Garden", ANN, BOB)), false],
	] as const) {
		it(`is ${expected} when only ${what} differs`, async () => {
			assert.equal(await saysTheSame(LUNCH, other, ZONE), expected);
			assert.equal(await saysTheSame(other, LUNCH, ZONE), expected);
		});
	}
});

describe("messageSubjectOf", () => {
	it("tells an answer to one date from an answer to the series", async () => {
		const whole = await messageSubjectOf(LUNCH);
		const one = await messageSubjectOf(calendar(...date("Lunch", ANN_COMES)));
		const again = await messageSubjectOf(calendar(...date("Dinner", ANN)));

		assert.notEqual(one, whole);
		assert.equal(one, again);
	});
});
