import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expandCalendar, parseCalendar } from "@remit/calendar-service";
import type { MicrosoftEvent, MicrosoftRecurrence } from "./event.js";
import { Refusal } from "./refusal.js";
import { fromICalendar, toICalendar } from "./translate.js";

const OWN = "ada@example.com";
const HOST = "host@example.org";
const BERLIN = "W. Europe Standard Time";

const utc = (dateTime: string) => ({
	dateTime: `${dateTime}.0000000`,
	timeZone: "UTC",
});

/** An event as Microsoft Graph gives it, at nine in Berlin on a Monday. */
const event = (fields: Partial<MicrosoftEvent> = {}): MicrosoftEvent => ({
	id: "AAMkAG",
	type: "singleInstance",
	changeKey: "v1",
	iCalUId: "uid-1",
	createdDateTime: "2026-02-01T00:00:00Z",
	lastModifiedDateTime: "2026-02-01T00:00:00Z",
	subject: "Planning",
	body: { content: "" },
	location: { displayName: "" },
	showAs: "busy",
	isAllDay: false,
	start: utc("2026-03-02T08:00:00"),
	end: utc("2026-03-02T09:00:00"),
	originalStartTimeZone: BERLIN,
	originalEndTimeZone: BERLIN,
	recurrence: null,
	attendees: [],
	isOrganizer: true,
	...fields,
});

const read = (fields: Partial<MicrosoftEvent> = {}): string =>
	toICalendar(event(fields), { address: OWN });

const line = (icalData: string, name: string): string | undefined =>
	icalData
		.replace(/\r\n /g, "")
		.split("\r\n")
		.find((one) => new RegExp(`^${name}[:;]`).test(one));

const series = (
	pattern: Partial<MicrosoftRecurrence["pattern"]>,
	range: Partial<MicrosoftRecurrence["range"]> = {},
): MicrosoftRecurrence => ({
	pattern: { type: "daily", interval: 1, ...pattern },
	range: { type: "noEnd", startDate: "2026-03-02", ...range },
});

describe("a repeat", () => {
	for (const [rule, pattern] of [
		["FREQ=DAILY;INTERVAL=2", { type: "daily", interval: 2 }],
		[
			"FREQ=WEEKLY;BYDAY=MO,WE;WKST=SU",
			{
				type: "weekly",
				daysOfWeek: ["monday", "wednesday"],
				firstDayOfWeek: "sunday",
			},
		],
		["FREQ=MONTHLY;BYMONTHDAY=2", { type: "absoluteMonthly", dayOfMonth: 2 }],
		["FREQ=MONTHLY;BYMONTHDAY=-1", { type: "absoluteMonthly", dayOfMonth: 31 }],
		[
			"FREQ=MONTHLY;BYDAY=-1MO",
			{ type: "relativeMonthly", daysOfWeek: ["monday"], index: "last" },
		],
		[
			"FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=2",
			{
				type: "relativeMonthly",
				daysOfWeek: ["monday", "tuesday"],
				index: "second",
			},
		],
		[
			"FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=2",
			{ type: "absoluteYearly", month: 3, dayOfMonth: 2 },
		],
		[
			"FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1",
			{ type: "absoluteYearly", month: 2, dayOfMonth: 29 },
		],
		[
			"FREQ=YEARLY;BYMONTH=3;BYDAY=1MO",
			{
				type: "relativeYearly",
				month: 3,
				daysOfWeek: ["monday"],
				index: "first",
			},
		],
	] as const) {
		it(`is the same both ways: ${rule}`, () => {
			const recurrence = series({ interval: 1, ...pattern } as never);
			const icalData = read({ recurrence });

			const parts = (text = "") =>
				text
					.replace("RRULE:", "")
					.split(";")
					.filter((part) => part !== "INTERVAL=1" && part !== "WKST=MO")
					.sort();
			assert.deepEqual(parts(line(icalData, "RRULE")), parts(rule));
			assert.deepEqual(
				fromICalendar(icalData).recurrence?.pattern,
				recurrence.pattern,
			);
		});
	}

	for (const [end, range] of [
		["COUNT=4", { type: "numbered", numberOfOccurrences: 4 }],
		// Ten at night in New York is the next day in UTC.
		["UNTIL=20260307T030000Z", { type: "endDate", endDate: "2026-03-06" }],
	] as const) {
		it(`ends with ${end}`, () => {
			const icalData = read({
				start: utc("2026-03-03T03:00:00"),
				end: utc("2026-03-03T04:00:00"),
				originalStartTimeZone: "Eastern Standard Time",
				originalEndTimeZone: "Eastern Standard Time",
				recurrence: series({}, range),
			});

			assert.match(line(icalData, "RRULE") ?? "", new RegExp(end));
			assert.deepEqual(fromICalendar(icalData).recurrence?.range, {
				startDate: "2026-03-02",
				recurrenceTimeZone: "Eastern Standard Time",
				...range,
			});
		});
	}

	it("ends a day earlier when the last day is over before the event starts", () => {
		const icalData = read({
			recurrence: series({}, { type: "endDate", endDate: "2026-03-06" }),
		}).replace(/UNTIL=\d+T\d+Z/, "UNTIL=20260306T070000Z");

		assert.equal(
			fromICalendar(icalData).recurrence?.range.endDate,
			"2026-03-05",
		);
	});

	for (const [rule, reason] of [
		["FREQ=HOURLY", /this way/],
		["FREQ=MONTHLY;BYMONTHDAY=1,15", /several days of the month/],
		["FREQ=MONTHLY;BYMONTHDAY=-3", /counting back/],
		["FREQ=MONTHLY;BYDAY=5MO", /these weekdays/],
		["FREQ=MONTHLY;BYDAY=1MO,3MO", /these weekdays/],
		["FREQ=YEARLY;BYMONTH=1,7", /several months/],
		["FREQ=YEARLY;BYWEEKNO=20", /BYWEEKNO/],
	] as const) {
		it(`that Microsoft has no place for is refused: ${rule}`, () => {
			const icalData = read({ recurrence: series({}) }).replace(
				/RRULE:.*/,
				`RRULE:${rule}`,
			);

			assert.throws(
				() => fromICalendar(icalData),
				(error) => error instanceof Refusal && reason.test(error.message),
			);
		});
	}

	it("on dates of its own is refused too", () => {
		const icalData = read({ recurrence: series({}) }).replace(
			"END:VEVENT",
			"RDATE:20260401T070000Z\r\nEND:VEVENT",
		);
		assert.throws(() => fromICalendar(icalData), Refusal);
	});
});

describe("a time", () => {
	it("keeps the clock of its zone, also when the hour changes", async () => {
		const icalData = read({
			start: utc("2026-03-28T08:00:00"),
			end: utc("2026-03-28T09:00:00"),
			recurrence: series(
				{},
				{ type: "numbered", numberOfOccurrences: 2, startDate: "2026-03-28" },
			),
		});
		const parsed = await parseCalendar(icalData);
		assert.ok(parsed.ok);

		assert.match(icalData, /DTSTART;TZID=Europe\/Berlin:20260328T090000/);
		assert.deepEqual(
			expandCalendar(parsed.value, "UTC").occurrences.map(
				({ startAt }) => startAt,
			),
			["2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z"],
		);
	});

	for (const [zone, tzid] of [
		["India Standard Time", /TZID=Asia/],
		["Asia/Tokyo", /TZID=Asia\/Tokyo/],
		["tzone://Microsoft/Utc", /DTSTART:20260302T080000Z/],
		["UTC", /DTSTART:20260302T080000Z/],
	] as const) {
		it(`is read in ${zone}`, () => {
			assert.match(
				read({ originalStartTimeZone: zone, recurrence: series({}) }),
				tzid,
			);
		});
	}

	it("in a zone that nobody knows stays in UTC, and a series can't be read", () => {
		const custom = { originalStartTimeZone: "tzone://Microsoft/Custom" };

		assert.match(read(custom), /DTSTART:20260302T080000Z/);
		assert.throws(() => read({ ...custom, recurrence: series({}) }), /Custom/);
	});

	it("goes to Microsoft in its own words for a zone", () => {
		const icalData = read().replaceAll("Europe/Berlin", "Europe/Amsterdam");
		assert.deepEqual(fromICalendar(icalData).start, {
			dateTime: "2026-03-02T09:00:00",
			timeZone: BERLIN,
		});
		assert.throws(
			() => fromICalendar(icalData.replaceAll("Europe/Amsterdam", "Mars/One")),
			Refusal,
		);
	});

	for (const [name, start, end] of [
		["UTC", "2026-03-02T00:00:00", "2026-03-03T00:00:00"],
		["its own zone", "2026-03-01T23:00:00", "2026-03-02T23:00:00"],
	] as const) {
		it(`of a whole day is its date, at midnight in ${name}`, () => {
			const icalData = read({
				isAllDay: true,
				start: utc(start),
				end: utc(end),
			});

			assert.match(icalData, /DTSTART;VALUE=DATE:20260302\r/);
			assert.match(icalData, /DTEND;VALUE=DATE:20260303\r/);
			const { isAllDay, ...mine } = fromICalendar(icalData);
			assert.equal(isAllDay, true);
			assert.equal(mine.start.dateTime, "2026-03-02T00:00:00");
		});
	}

	it("of a whole day at another hour can't be read", () => {
		assert.throws(() => read({ isAllDay: true }), /midnight/);
	});
});

describe("the people of an event", () => {
	const guest = (address: string, response = "none", type = "required") => ({
		emailAddress: { address, name: "Somebody" },
		type,
		status: { response },
	});

	it("are its organizer and its guests, with their answers", () => {
		const { guests } = fromICalendar(
			read({
				isOrganizer: false,
				organizer: { emailAddress: { address: HOST } },
				attendees: [
					guest(OWN, "none"),
					guest("b@example.org", "tentativelyAccepted", "optional"),
					guest("room@example.org", "accepted", "resource"),
				],
				responseStatus: { response: "accepted" },
			}),
		);

		assert.deepEqual(
			guests.map(({ emailAddress, type, status }) => [
				emailAddress?.address,
				type,
				status?.response,
			]),
			[
				[OWN, "required", "ACCEPTED"],
				["b@example.org", "optional", "TENTATIVE"],
				["room@example.org", "resource", "ACCEPTED"],
			],
		);
	});

	it("have the person on the list when the invitation went to an alias", () => {
		const icalData = read({
			isOrganizer: false,
			organizer: { emailAddress: { address: HOST } },
			attendees: [guest("alias@example.com")],
			responseStatus: { response: "notResponded" },
		});

		assert.match(icalData, new RegExp(`ORGANIZER[^\r]*:mailto:${HOST}`));
		assert.deepEqual(
			fromICalendar(icalData).guests.map(({ emailAddress }) => emailAddress),
			[{ address: "alias@example.com", name: "Somebody" }, { address: OWN }],
		);
	});

	it("are nobody else for an event of the person's own, under any old address", () => {
		const icalData = read({
			organizer: { emailAddress: { address: "old@example.com" } },
			responseStatus: { response: "organizer" },
		});
		assert.match(icalData, new RegExp(`ORGANIZER:mailto:${OWN}`));
		assert.equal(line(icalData, "ATTENDEE"), undefined);
	});
});

describe("the other fields of an event", () => {
	it("come along, and what a person can't change does too", () => {
		const icalData = read({
			body: { content: "One\r\nTwo\r\n\r\n" },
			location: { displayName: "Room 1" },
			sensitivity: "personal",
			showAs: "free",
			onlineMeeting: { joinUrl: "https://teams.example/1" },
		});
		const { description, location, showAs } = fromICalendar(icalData);

		assert.deepEqual(
			[description, location, showAs],
			["One\nTwo", "Room 1", "free"],
		);
		assert.equal(line(icalData, "CLASS"), "CLASS:PRIVATE");
		assert.match(line(icalData, "CONFERENCE") ?? "", /teams\.example/);
	});

	for (const [fields, status, showAs] of [
		[{ showAs: "tentative" }, "TENTATIVE", "tentative"],
		[{ showAs: "oof" }, "CONFIRMED", "busy"],
		[{ isCancelled: true }, "CANCELLED", "busy"],
	] as const) {
		it(`say that it is ${status}`, () => {
			const icalData = read(fields);
			assert.equal(line(icalData, "STATUS"), `STATUS:${status}`);
			assert.equal(fromICalendar(icalData).showAs, showAs);
		});
	}
});
