import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RecurrenceScope } from "@remit/domain-enums";
import {
	planDeleteFanOut,
	planEventUpdate,
	planGuestFanOut,
	planUpdateSends,
	shapeScheduledUpdate,
} from "./invitations.js";
import { parsedOrThrow } from "./scheduling.js";
import { applyScopedUpdate } from "./scope.js";

describe("planGuestFanOut", () => {
	it("sends the revision to every guest still invited and a cancellation to each one removed", () => {
		assert.deepEqual(
			planGuestFanOut(
				["ann@example.com", "bob@example.com"],
				["bob@example.com", "cy@example.com"],
			),
			{
				request: ["bob@example.com", "cy@example.com"],
				cancel: ["ann@example.com"],
			},
		);
	});

	it("invites every guest of a new guest list and cancels nothing", () => {
		assert.deepEqual(planGuestFanOut([], ["ann@example.com"]), {
			request: ["ann@example.com"],
			cancel: [],
		});
	});

	it("cancels every guest when the list is emptied", () => {
		assert.deepEqual(planGuestFanOut(["ann@example.com"], []), {
			request: [],
			cancel: ["ann@example.com"],
		});
	});
});

describe("planDeleteFanOut", () => {
	it("cancels the event for each guest when it is gone", () => {
		assert.deepEqual(
			planDeleteFanOut(true, ["ann@example.com", "ann@example.com"]),
			{
				method: "Cancel",
				recipients: ["ann@example.com"],
			},
		);
	});

	it("sends the shortened series when one occurrence goes", () => {
		assert.deepEqual(planDeleteFanOut(false, ["ann@example.com"]), {
			method: "Request",
			recipients: ["ann@example.com"],
		});
	});
});

describe("planUpdateSends", () => {
	const ANN = "ann@example.com";
	const BOB = "bob@example.com";
	const CY = "cy@example.com";
	const ACCOUNT = {
		accountId: "account",
		email: "organizer@example.com",
		syncedServices: ["Mail" as const],
	};
	const SERIES = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//example//EN",
		"BEGIN:VEVENT",
		"UID:series",
		"DTSTAMP:20260801T090000Z",
		"DTSTART:20260902T100000Z",
		"DTEND:20260902T110000Z",
		"SUMMARY:Lunch",
		"RRULE:FREQ=DAILY",
		`ORGANIZER:mailto:${ACCOUNT.email}`,
		`ATTENDEE:mailto:${ANN}`,
		`ATTENDEE:mailto:${BOB}`,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");

	/** The mails about a new guest list from this date on: to whom, how, and about which dates. */
	const mailsFrom = async (
		recurrenceId: string,
		guests: string[],
	): Promise<string[]> => {
		const update = {
			attendees: guests.map((email) => ({ email, displayName: "" })),
		};
		const scope = RecurrenceScope.Following;
		const series = await parsedOrThrow(SERIES);
		const planned = planEventUpdate(
			series,
			[ACCOUNT],
			undefined,
			scope,
			update,
		);
		assert.ok(planned.ok);
		const write = await applyScopedUpdate(
			series,
			"UTC",
			{ scope, recurrenceId, followingUid: "later" },
			{},
		);
		assert.ok(write.ok && write.value.kind !== "Delete");
		const shaped = await shapeScheduledUpdate(
			write.value,
			planned.value,
			update,
			{},
			"UTC",
			scope,
			"",
			false,
		);
		assert.ok(shaped.ok && shaped.value.kind !== "Delete");
		const written = [
			{ calendarObjectId: "series", icalData: shaped.value.icalData },
			...(shaped.value.kind === "Split"
				? [{ calendarObjectId: "later", icalData: shaped.value.following }]
				: []),
		];
		const sends = await planUpdateSends(
			planned.value,
			[ACCOUNT],
			update,
			{ calendarObjectId: "series", icalData: SERIES },
			written,
			"UTC",
			scope,
			"",
		);
		return (sends?.plans ?? [])
			.map(({ method, recipient, calendarObjectId, icalData }) => {
				const rule = /RRULE:(.*)\r\n/.exec(icalData)?.[1];
				return `${method} ${recipient.email} ${calendarObjectId} ${rule}`;
			})
			.sort();
	};

	it("tells a guest who is taken off from a date on that the series ends before it", async () => {
		const ends = "FREQ=DAILY;UNTIL=20260904T095959Z";
		assert.deepEqual(await mailsFrom("2026-09-04T10:00:00Z", [BOB, CY]), [
			`Request ${ANN} series ${ends}`,
			`Request ${BOB} later FREQ=DAILY`,
			`Request ${BOB} series ${ends}`,
			`Request ${CY} later FREQ=DAILY`,
		]);
	});

	it("cancels the series for a guest who is taken off from its first date on", async () => {
		assert.deepEqual(await mailsFrom("2026-09-02T10:00:00Z", [BOB]), [
			`Cancel ${ANN} series FREQ=DAILY`,
			`Request ${BOB} series FREQ=DAILY`,
		]);
	});
});
