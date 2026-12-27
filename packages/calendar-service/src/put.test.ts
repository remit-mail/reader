import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeEtag } from "./etag.js";
import { asLf, singleEvent } from "./fixtures.js";
import { parseCalendar, serializeCalendar } from "./parse.js";
import {
	DEFAULT_CALENDAR_URL_SEGMENT,
	prepareCalendarObject,
	provisionDefaultCalendar,
} from "./put.js";
import { TestCalendarStore } from "./test-store.js";
import { CalendarWork } from "./work.js";

const ACCOUNT_CONFIG_ID = "account-config-1";

const prepared = (icalData: string, timezone = "", work = new CalendarWork()) =>
	prepareCalendarObject(
		{ timezone },
		{
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId: "calendar-1",
			resourceName: "review.ics",
			icalData,
		},
		work,
	);

const RESOURCE = singleEvent(
	"DTSTART:20260826T090000Z",
	"DTEND:20260826T100000Z",
	"SUMMARY:Quarterly review",
);

describe("provisionDefaultCalendar", () => {
	it("gives an account config a default collection at the default segment", async () => {
		const store = await TestCalendarStore.open(ACCOUNT_CONFIG_ID);

		const collection = await provisionDefaultCalendar(store, ACCOUNT_CONFIG_ID);

		assert.equal(collection.urlSegment, DEFAULT_CALENDAR_URL_SEGMENT);
		assert.equal(collection.source, "Default");
		assert.equal(collection.displayName, "Calendar");
	});

	it("returns the same collection on a second first use", async () => {
		const store = await TestCalendarStore.open(ACCOUNT_CONFIG_ID);

		const first = await provisionDefaultCalendar(store, ACCOUNT_CONFIG_ID);
		const second = await provisionDefaultCalendar(store, ACCOUNT_CONFIG_ID);

		assert.equal(second.calendarId, first.calendarId);
		assert.equal(
			(
				await store.repos.calendarCollection.listByAccountConfig(
					ACCOUNT_CONFIG_ID,
				)
			).length,
			1,
		);
	});
});

describe("prepareCalendarObject", () => {
	it("counts an event's properties in what its occurrences cost", async () => {
		const prepare = (...lines: string[]) =>
			prepared(
				singleEvent(
					"DTSTART:20260826T090000Z",
					"RRULE:FREQ=DAILY;COUNT=500",
					...lines,
				),
				"",
				new CalendarWork(22_500),
			);

		assert.ok((await prepare()).ok);
		assert.ok(
			!(await prepare(...Array.from({ length: 100 }, () => "COMMENT:note"))).ok,
		);
	});

	it("keeps the bytes it was given, untouched", async () => {
		const result = await prepared(RESOURCE);

		assert.ok(result.ok);
		assert.equal(result.value.object.icalData, RESOURCE);
		assert.equal(result.value.object.summary, "Quarterly review");
		assert.equal(result.value.object.icalUid, "fixture@example.com");
	});

	it("keeps the input bytes rather than a reserialization of them", async () => {
		// The etag is a digest of what the writer sent. ical.js refolds and
		// reorders on serialize, so a write path that stored its own
		// reserialization would hand back a tag for bytes nobody wrote, and every
		// client's cached copy would miss on the next read.
		const source = singleEvent(
			"DTSTART:20260826T090000Z",
			"DTEND:20260826T100000Z",
			"SUMMARY:A summary long enough that RFC 5545 line folding rewrites it when ical.js serializes the event again",
			"X-MICROSOFT-CDO-BUSYSTATUS:BUSY",
		);
		const parsed = await parseCalendar(source);
		assert.ok(parsed.ok);
		const reserialized = serializeCalendar(parsed.value.component);
		assert.notEqual(
			reserialized,
			source,
			"the fixture survives reserialization unchanged, so it proves nothing",
		);

		const result = await prepared(source);

		assert.ok(result.ok);
		assert.equal(result.value.object.icalData, source);
		assert.equal(result.value.object.etag, computeEtag(source));
		assert.notEqual(result.value.object.etag, computeEtag(reserialized));
	});

	it("keeps an LF-only resource as it arrived, without normalizing it", async () => {
		// The store keeps what the writer sent. Rewriting line endings on the way
		// in would give the resource an etag for bytes nobody wrote, and the
		// writer's own If-Match would miss on its very next request.
		const source = asLf(RESOURCE);

		const result = await prepared(source);

		assert.ok(result.ok);
		assert.equal(result.value.object.icalData, source);
		assert.ok(!result.value.object.icalData.includes("\r"));
		assert.equal(result.value.object.etag, computeEtag(source));
		assert.equal(result.value.object.summary, "Quarterly review");
		assert.equal(result.value.object.dtStart, "2026-08-26T09:00:00+00:00");
	});

	it("has the occurrences the resource expands to", async () => {
		const result = await prepared(
			singleEvent(
				"DTSTART:20260826T090000Z",
				"DTEND:20260826T100000Z",
				"RRULE:FREQ=WEEKLY;COUNT=3",
			),
		);

		assert.ok(result.ok);
		assert.equal(result.value.occurrences.length, 3);
	});

	it("refuses a resource the collection does not store", async () => {
		const result = await prepared(
			[
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"BEGIN:VTODO",
				"UID:todo@example.com",
				"END:VTODO",
				"END:VCALENDAR",
				"",
			].join("\r\n"),
		);

		assert.ok(!result.ok);
		assert.equal(result.error.code, "UnsupportedComponent");
	});

	it("refuses an event that ends before it starts", async () => {
		const result = await prepared(
			singleEvent("DTSTART:20260826T100000Z", "DTEND:20260826T090000Z"),
		);

		assert.ok(!result.ok);
		assert.equal(result.error.code, "BackwardsEnd");
	});

	it("projects the event in the collection's timezone", async () => {
		const result = await prepared(
			singleEvent("DTSTART:20260826T090000", "DTEND:20260826T100000"),
			"Europe/Berlin",
		);

		assert.ok(result.ok);
		assert.equal(result.value.object.dtStart, "2026-08-26T09:00:00+02:00");
	});
});
