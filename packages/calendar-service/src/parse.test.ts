import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asLf, ical, singleEvent } from "./fixtures.js";
import { parseCalendar, serializeCalendar } from "./parse.js";

const parsed = async (icalData: string) => {
	const result = await parseCalendar(icalData);
	assert.ok(result.ok, `expected a parse, got ${JSON.stringify(result)}`);
	return result.value;
};

const refusalCode = async (icalData: string) => {
	const result = await parseCalendar(icalData);
	assert.ok(!result.ok, "expected a refusal");
	return result.error;
};

describe("parseCalendar", () => {
	it("reads the master event and its UID", async () => {
		const calendar = await parsed(
			singleEvent("DTSTART:20260826T090000Z", "DTEND:20260826T100000Z"),
		);

		assert.equal(calendar.uid, "fixture@example.com");
		assert.equal(calendar.master.name, "vevent");
		assert.deepEqual(calendar.overrides, []);
	});

	it("separates the overrides from the master", async () => {
		const calendar = await parsed(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:series@example.com",
				"DTSTART:20260826T090000Z",
				"RRULE:FREQ=WEEKLY;COUNT=3",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:series@example.com",
				"RECURRENCE-ID:20260902T090000Z",
				"DTSTART:20260902T110000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.equal(calendar.overrides.length, 1);
		assert.ok(!calendar.master.hasProperty("recurrence-id"));
	});

	it("refuses bytes that are not iCalendar", async () => {
		assert.equal(
			(await refusalCode("this is not a calendar")).code,
			"MalformedIcalendar",
		);
	});

	it("refuses a time or a rule it can't read, and repeats none of it", async () => {
		const start = "DTSTART:20260826T090000Z";
		const weekly = "RRULE:FREQ=WEEKLY;COUNT=3";
		const unreadable = [
			["DTSTART:harbour"],
			["DTSTART;VALUE=TEXT:harbour"],
			[start, "DTEND:harbour"],
			[start, "DURATION:harbour"],
			[start, "RRULE:FREQ=WEEKLY;UNTIL=harbour"],
			[start, "RRULE:FREQ=MONTHLY;BYYEARDAY=3"],
			[start, "RDATE:harbour"],
			[start, weekly, "EXDATE:20260902T090000Z,harbour"],
			[
				start,
				weekly,
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:fixture@example.com",
				"RECURRENCE-ID:20260902T090000Z",
				"DTSTART:harbour",
			],
		];

		for (const lines of unreadable) {
			assert.deepEqual(await refusalCode(singleEvent(...lines)), {
				code: "MalformedIcalendar",
				message:
					"the VEVENT has a date, a duration or a recurrence rule that can't be read",
			});
		}
	});

	it("refuses a date taken out in a time zone it can't read", async () => {
		const { code } = await refusalCode(
			ical(
				"BEGIN:VCALENDAR",
				"BEGIN:VTIMEZONE",
				"TZID:Harbour",
				"BEGIN:STANDARD",
				"DTSTART:16010101T000000",
				"TZOFFSETFROM:+0200",
				"TZOFFSETTO:+0100",
				"RRULE:FREQ=MONTHLY;BYYEARDAY=3",
				"END:STANDARD",
				"END:VTIMEZONE",
				"BEGIN:VEVENT",
				"UID:fixture@example.com",
				"DTSTART:20260826T090000Z",
				"RRULE:FREQ=WEEKLY;COUNT=3",
				"EXDATE;TZID=Harbour:20260902T090000",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.equal(code, "MalformedIcalendar");
	});

	it("reads an event whose unreadable value says nothing about when it is", async () => {
		await parsed(
			singleEvent(
				"DTSTART:20260826T090000Z",
				"CREATED:harbour",
				"EXDATE:harbour",
			),
		);
	});

	it("reads a series beside an EXDATE that names no occurrence of it", async () => {
		const start = "DTSTART:20260826T090000Z";
		await parsed(
			singleEvent(
				start,
				"RRULE:FREQ=WEEKLY;COUNT=3",
				"EXDATE;VALUE=PERIOD:20260902T090000Z/PT1H",
			),
		);
		await parsed(
			singleEvent(
				start,
				"EXDATE:harbour",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:fixture@example.com",
				"RECURRENCE-ID:20260902T090000Z",
				"DTSTART:20260902T110000Z",
			),
		);
	});

	it("refuses empty bytes as a value, naming nothing rather than crashing", async () => {
		// A suggestion read out of prose carries no iCalendar at all, and the
		// accept path reaches this with `""`. ical.js reads empty bytes as a
		// component with no name, so naming what arrived would throw here — a
		// crash on ordinary input rather than the refusal every caller renders.
		const refusal = await refusalCode("");

		assert.equal(refusal.code, "NotACalendar");
		assert.match(refusal.message, /found nothing/);
	});

	it("refuses a document whose root is not a VCALENDAR", async () => {
		assert.equal(
			(
				await refusalCode(
					ical("BEGIN:VCARD", "VERSION:4.0", "FN:Someone", "END:VCARD"),
				)
			).code,
			"NotACalendar",
		);
	});

	it("refuses two documents one after the other", async () => {
		const event = singleEvent("DTSTART:20260826T090000Z");
		const card = ical("BEGIN:VCARD", "VERSION:4.0", "END:VCARD");

		assert.equal((await refusalCode(event + event)).code, "SeveralCalendars");
		assert.equal((await refusalCode(event + card)).code, "NotACalendar");
	});

	it("refuses a component this collection does not store, naming it", async () => {
		const error = await refusalCode(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VTODO",
				"UID:todo@example.com",
				"SUMMARY:Buy milk",
				"END:VTODO",
				"END:VCALENDAR",
			),
		);

		assert.equal(error.code, "UnsupportedComponent");
		assert.match(error.message, /VTODO/);
	});

	it("refuses a VCALENDAR with no VEVENT", async () => {
		assert.equal(
			(
				await refusalCode(
					ical("BEGIN:VCALENDAR", "VERSION:2.0", "END:VCALENDAR"),
				)
			).code,
			"NoEvent",
		);
	});

	it("refuses overrides with no event to override", async () => {
		const error = await refusalCode(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:orphan@example.com",
				"RECURRENCE-ID:20260902T090000Z",
				"DTSTART:20260902T110000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.equal(error.code, "NoMasterEvent");
	});

	it("refuses two unrelated events in one resource", async () => {
		const error = await refusalCode(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:one@example.com",
				"DTSTART:20260826T090000Z",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:two@example.com",
				"DTSTART:20260827T090000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.equal(error.code, "MultipleMasterEvents");
	});

	it("refuses a VEVENT with no UID", async () => {
		const error = await refusalCode(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"DTSTART:20260826T090000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.equal(error.code, "MissingUid");
	});

	it("refuses an override that belongs to a different event", async () => {
		const error = await refusalCode(
			ical(
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VEVENT",
				"UID:series@example.com",
				"DTSTART:20260826T090000Z",
				"RRULE:FREQ=WEEKLY;COUNT=3",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:stranger@example.com",
				"RECURRENCE-ID:20260902T090000Z",
				"DTSTART:20260902T110000Z",
				"END:VEVENT",
				"END:VCALENDAR",
			),
		);

		assert.equal(error.code, "MismatchedUid");
	});

	it("refuses a VEVENT with no DTSTART", async () => {
		assert.equal(
			(await refusalCode(singleEvent("SUMMARY:Undated"))).code,
			"MissingDtStart",
		);
	});
});

describe("serializeCalendar", () => {
	it("keeps the line endings RFC 5545 requires", async () => {
		const source = singleEvent(
			"DTSTART:20260826T090000Z",
			"DTEND:20260826T100000Z",
		);

		const serialized = serializeCalendar((await parsed(source)).component);

		assert.ok(serialized.includes("\r\n"));
		assert.doesNotMatch(
			serialized,
			/(?<!\r)\n/,
			"every line break is a CRLF, with no bare LF left behind",
		);
	});

	it("reads an LF-only resource and writes it back as CRLF", async () => {
		// RFC 5545 says CRLF; real files arrive both ways, and a parser that only
		// recognises CRLF reads an LF-only resource as one enormous line.
		const source = asLf(
			singleEvent("DTSTART:20260826T090000Z", "DTEND:20260826T100000Z"),
		);
		assert.ok(!source.includes("\r"), "the fixture is LF-only");

		const calendar = await parsed(source);
		const serialized = serializeCalendar(calendar.component);

		assert.equal(calendar.uid, "fixture@example.com");
		assert.ok(calendar.master.hasProperty("dtstart"));
		assert.doesNotMatch(serialized, /(?<!\r)\n/);
	});

	it("round-trips a resource losslessly, unknown properties included", async () => {
		const source = singleEvent(
			"DTSTART:20260826T090000Z",
			"DTEND:20260826T100000Z",
			"SUMMARY:Quarterly review",
			"X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC",
			"X-MICROSOFT-CDO-BUSYSTATUS:BUSY",
			"ATTENDEE;CN=Someone;X-NUM-GUESTS=0:mailto:someone@example.com",
		);

		const once = serializeCalendar((await parsed(source)).component);
		const twice = serializeCalendar((await parsed(once)).component);

		assert.equal(twice, once);
		for (const line of [
			"X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC",
			"X-MICROSOFT-CDO-BUSYSTATUS:BUSY",
			"X-NUM-GUESTS=0",
			"SUMMARY:Quarterly review",
		]) {
			assert.ok(once.includes(line), `${line} did not survive the round trip`);
		}
	});

	it("keeps a whole unknown subcomponent of the event", async () => {
		const source = singleEvent(
			"DTSTART:20260826T090000Z",
			"DTEND:20260826T100000Z",
			"BEGIN:VALARM",
			"ACTION:DISPLAY",
			"DESCRIPTION:Reminder",
			"TRIGGER:-PT15M",
			"END:VALARM",
		);

		const serialized = serializeCalendar((await parsed(source)).component);

		assert.ok(serialized.includes("BEGIN:VALARM"));
		assert.ok(serialized.includes("TRIGGER:-PT15M"));
	});
});
