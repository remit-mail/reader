import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CalendarSource } from "@remit/domain-enums";
import { MemoryCalendarStore, storeEvent } from "./memory-store.js";
import { parseCalendar } from "./parse.js";
import { attendeesOf } from "./participation.js";
import { provisionDefaultCalendar } from "./put.js";
import { recordCalendarReply, replyOvertakes } from "./reply.js";
import { CalendarWork } from "./work.js";

const ACCOUNT_CONFIG_ID = "account-config-reply";
const ME = "me@example.com";

const vcalendar = (method: string, ...event: string[]): string =>
	[
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//test//EN",
		...(method === "" ? [] : [`METHOD:${method}`]),
		"BEGIN:VEVENT",
		"UID:meeting@test",
		...event,
		"END:VEVENT",
		"END:VCALENDAR",
	].join("\r\n");

const organized = (sequence = 1) =>
	vcalendar(
		"",
		"DTSTAMP:20260901T000000Z",
		"DTSTART:20260907T090000Z",
		"DTEND:20260907T100000Z",
		`SEQUENCE:${sequence}`,
		`ORGANIZER:mailto:${ME}`,
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ann@example.com",
	);

const reply = (partstat: string, stamp: string, sequence = 1) =>
	vcalendar(
		"REPLY",
		`DTSTAMP:${stamp}`,
		"DTSTART:20260907T090000Z",
		`SEQUENCE:${sequence}`,
		`ORGANIZER:mailto:${ME}`,
		`ATTENDEE;PARTSTAT=${partstat}:mailto:ann@example.com`,
	);

const seeded = async (icalData: string) => {
	const store = new MemoryCalendarStore();
	const collection = await provisionDefaultCalendar(store, ACCOUNT_CONFIG_ID);
	const stored = await storeEvent(store, {
		accountConfigId: ACCOUNT_CONFIG_ID,
		calendarId: collection.calendarId,
		resourceName: "meeting.ics",
		icalData,
	});
	return { store, object: stored };
};

const annOf = async (
	store: MemoryCalendarStore,
	calendarId: string,
	id: string,
) => {
	const object = await store.repos.calendarObject.get(calendarId, id);
	const parsed = await parseCalendar(object.icalData);
	assert.ok(parsed.ok);
	return attendeesOf(parsed.value.master).find(
		(attendee) => attendee.email === "ann@example.com",
	)?.status;
};

const record = (
	store: MemoryCalendarStore,
	icalData: string,
	work?: CalendarWork,
) =>
	recordCalendarReply(store, {
		accountConfigId: ACCOUNT_CONFIG_ID,
		icalData,
		selfAddresses: [ME],
		work,
	});

describe("replyOvertakes", () => {
	it("takes a first reply, a later one, and one to a newer revision", () => {
		assert.equal(
			replyOvertakes(
				{ sequence: 1, stamp: "" },
				{ sequence: 1, stamp: "20260901T100000Z" },
			),
			true,
		);
		assert.equal(
			replyOvertakes(
				{ sequence: 1, stamp: "20260901T100000Z" },
				{ sequence: 1, stamp: "20260901T110000Z" },
			),
			true,
		);
		assert.equal(
			replyOvertakes(
				{ sequence: 1, stamp: "20260901T100000Z" },
				{ sequence: 2, stamp: "20260901T110000Z" },
			),
			true,
		);
	});

	it("refuses a reply to an older revision, or one stamped no later than the answer held", () => {
		assert.equal(
			replyOvertakes(
				{ sequence: 2, stamp: "" },
				{ sequence: 1, stamp: "20260901T110000Z" },
			),
			false,
		);
		assert.equal(
			replyOvertakes(
				{ sequence: 1, stamp: "20260901T110000Z" },
				{ sequence: 1, stamp: "20260901T100000Z" },
			),
			false,
		);
		assert.equal(
			replyOvertakes(
				{ sequence: 1, stamp: "20260901T110000Z" },
				{ sequence: 1, stamp: "20260901T110000Z" },
			),
			false,
		);
	});
});

describe("recordCalendarReply", () => {
	it("writes the guest's answer onto the event the reader organizes", async () => {
		const { store, object } = await seeded(organized());

		const outcome = await record(store, reply("ACCEPTED", "20260902T100000Z"));

		assert.equal(outcome, "Recorded");
		assert.equal(
			await annOf(store, object.calendarId, object.calendarObjectId),
			"Accepted",
		);
	});

	it("keeps the newer answer when an older reply arrives after it", async () => {
		const { store, object } = await seeded(organized());
		await record(store, reply("DECLINED", "20260902T120000Z"));

		const late = await record(store, reply("ACCEPTED", "20260902T100000Z"));

		assert.equal(late, "Stale");
		assert.equal(
			await annOf(store, object.calendarId, object.calendarObjectId),
			"Declined",
		);
	});

	it("ignores a reply to an older SEQUENCE than the event now carries", async () => {
		const { store, object } = await seeded(organized(3));

		const outcome = await record(
			store,
			reply("ACCEPTED", "20260902T100000Z", 2),
		);

		assert.equal(outcome, "Stale");
		assert.equal(
			await annOf(store, object.calendarId, object.calendarObjectId),
			"NeedsAction",
		);
	});

	it("leaves the answer to the provider in a connected calendar", async () => {
		const { store, object } = await seeded(organized());
		const calendar = store.collections.get(object.calendarId);
		assert.ok(calendar);
		store.collections.set(object.calendarId, {
			...calendar,
			source: CalendarSource.Connected,
		});

		await record(store, reply("ACCEPTED", "20260902T100000Z"));

		assert.equal(
			await annOf(store, object.calendarId, object.calendarObjectId),
			"NeedsAction",
		);
	});

	it("leaves an event somebody else organizes alone", async () => {
		const { store } = await seeded(
			organized().replace(
				`ORGANIZER:mailto:${ME}`,
				"ORGANIZER:mailto:boss@example.com",
			),
		);

		assert.equal(
			await record(store, reply("ACCEPTED", "20260902T100000Z")),
			"NotOrganized",
		);
	});

	it("changes nothing for a reply it can't read", async () => {
		const { store } = await seeded(organized());

		assert.equal(await record(store, reply("ACCEPTED", "today")), "Unreadable");
	});

	it("records the main answer beside one to an occurrence the event lacks", async () => {
		const once = organized();
		const twice = once.replace(
			"END:VEVENT",
			"RRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT",
		);
		const answer = reply("ACCEPTED", "20260902T100000Z").replace(
			"END:VCALENDAR",
			[
				"BEGIN:VEVENT",
				"UID:meeting@test",
				"RECURRENCE-ID:20270101T090000Z",
				"DTSTART:20270101T090000Z",
				"ATTENDEE;PARTSTAT=DECLINED:mailto:ann@example.com",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n"),
		);

		for (const icalData of [once, twice]) {
			const { store, object } = await seeded(icalData);
			assert.equal(await record(store, answer), "Recorded");
			assert.equal(
				await annOf(store, object.calendarId, object.calendarObjectId),
				"Accepted",
			);
		}
	});

	it("pays for storing the answer from the budget of the message", async () => {
		const { store, object } = await seeded(
			organized().replace("END:VEVENT", "RRULE:FREQ=DAILY\r\nEND:VEVENT"),
		);
		const answer = reply("ACCEPTED", "20260902T100000Z");

		assert.equal(
			await record(store, answer, new CalendarWork(10_000)),
			"Unreadable",
		);
		assert.equal(
			await annOf(store, object.calendarId, object.calendarObjectId),
			"NeedsAction",
		);
		assert.equal(
			await record(store, answer, new CalendarWork(200_000)),
			"Recorded",
		);
	});

	it("says so when the budget runs out on the occurrence it answers", async () => {
		const { store } = await seeded(
			organized().replace("END:VEVENT", "RRULE:FREQ=DAILY\r\nEND:VEVENT"),
		);
		const answer = vcalendar(
			"REPLY",
			"DTSTART:20260907T090000Z",
			"END:VEVENT",
			"BEGIN:VEVENT",
			"UID:meeting@test",
			"DTSTAMP:20260902T100000Z",
			"RECURRENCE-ID:20270907T090000Z",
			"DTSTART:20270907T090000Z",
			"SEQUENCE:1",
			"ATTENDEE;PARTSTAT=DECLINED:mailto:ann@example.com",
		);

		assert.equal(
			await record(store, answer, new CalendarWork(4_000)),
			"Unreadable",
		);
		assert.equal(
			await record(store, answer, new CalendarWork(200_000)),
			"Recorded",
		);
	});

	it("tells the reader's own invitation from somebody else's, and from a counter-proposal", async () => {
		const { store } = await seeded(organized());

		const answer = reply("ACCEPTED", "20260902T100000Z");
		const invitation = answer.replace("METHOD:REPLY", "METHOD:REQUEST");
		const counter = answer.replace("METHOD:REPLY", "METHOD:COUNTER");

		assert.equal(await record(store, invitation), "OwnInvitation");
		assert.equal(
			await record(store, invitation.replaceAll(ME, "bob@example.com")),
			"NotAReply",
		);
		assert.equal(await record(store, counter), "NotAReply");
	});

	it("takes the reader's invitation for their own only when a calendar holds that revision", async () => {
		const { store } = await seeded(organized());
		const request = (sequence: number) =>
			reply("NEEDS-ACTION", "20260902T100000Z", sequence).replace(
				"METHOD:REPLY",
				"METHOD:REQUEST",
			);
		const elsewhere = request(1).replace("UID:meeting@test", "UID:other@test");

		assert.equal(await record(store, request(0)), "OwnInvitation");
		assert.equal(await record(store, request(2)), "NotAReply");
		assert.equal(await record(store, elsewhere), "NotAReply");
		assert.equal(
			await record(store, elsewhere.replace("METHOD:REQUEST", "METHOD:CANCEL")),
			"OwnInvitation",
		);
	});
});
