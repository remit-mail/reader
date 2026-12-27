import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalendarSuggestionItem } from "@remit/data-ports";
import {
	CalendarInviteAnswer,
	CalendarSuggestionSource,
	CalendarSuggestionState,
} from "@remit/domain-enums";
import { acceptCalendarSuggestion, buildAcceptedCalendar } from "./accept.js";
import { ical } from "./fixtures.js";
import { provisionDefaultCalendar } from "./put.js";
import { recordCalendarSuggestion } from "./suggest.js";
import { TestCalendarStore } from "./test-store.js";

const ACCOUNT_CONFIG_ID = "account-config-1";
const ATTENDEE = "user@example.test";
const UID = "invite-4711@example.test";

const invitation = ({
	method = "REQUEST",
	sequence = 0,
	attendees = ["ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:user@example.test"],
	extra = [] as string[],
}): string =>
	ical(
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example Corp//Scheduler//EN",
		`METHOD:${method}`,
		"BEGIN:VEVENT",
		`UID:${UID}`,
		"DTSTAMP:20260801T090000Z",
		`SEQUENCE:${sequence}`,
		"DTSTART:20260901T080000Z",
		"DTEND:20260901T090000Z",
		"SUMMARY:Quarterly review",
		"ORGANIZER:mailto:organizer@example.test",
		...attendees,
		"X-EXAMPLE-TICKET:AB-4711",
		...extra,
		"END:VEVENT",
		"END:VCALENDAR",
	);

const suggestionOf = (
	icalData: string,
	overrides: Partial<CalendarSuggestionItem> = {},
): CalendarSuggestionItem => ({
	suggestionId: "suggestion-1",
	accountConfigId: ACCOUNT_CONFIG_ID,
	messageId: "message-1",
	bodyPartId: "body-part-1",
	icalUid: UID,
	sequence: 0,
	method: "Request",
	source: CalendarSuggestionSource.IcalendarPart,
	state: CalendarSuggestionState.Pending,
	summary: "Quarterly review",
	dtStart: "2026-09-01T08:00:00+00:00",
	dtEnd: "2026-09-01T09:00:00+00:00",
	endsAtUtc: "2026-09-01T09:00:00Z",
	allDay: false,
	location: "",
	organizer: "organizer@example.test",
	zoneCertainty: "Explicit",
	icalData,
	acceptedCalendarObjectId: "",
	supersededByMessageId: "",
	createdAt: 0,
	updatedAt: 0,
	...overrides,
});

const provisioned = async (): Promise<{
	store: TestCalendarStore;
	calendarId: string;
}> => {
	const store = await TestCalendarStore.open(ACCOUNT_CONFIG_ID);
	const collection = await provisionDefaultCalendar(store, ACCOUNT_CONFIG_ID);
	return { store, calendarId: collection.calendarId };
};

const recorded = async (
	store: TestCalendarStore,
	icalData: string,
	messageId: string,
): Promise<CalendarSuggestionItem> => {
	const result = await recordCalendarSuggestion(
		store.repos.calendarSuggestion,
		{
			accountConfigId: ACCOUNT_CONFIG_ID,
			messageId,
			bodyPartId: "body-part-1",
			source: CalendarSuggestionSource.IcalendarPart,
			icalData,
			timezone: "UTC",
		},
	);
	assert.ok(result.ok);
	return result.value.suggestion;
};

describe("buildAcceptedCalendar", () => {
	it("keeps the UID and the SEQUENCE the organizer sent", async () => {
		const built = await buildAcceptedCalendar(
			suggestionOf(invitation({ sequence: 3 })),
			ATTENDEE,
			CalendarInviteAnswer.Accepted,
		);

		assert.ok(built.ok);
		assert.match(built.value, /UID:invite-4711@example\.test/);
		assert.match(built.value, /SEQUENCE:3/);
	});

	it("marks the user accepted on the line already naming them", async () => {
		const built = await buildAcceptedCalendar(
			suggestionOf(invitation({})),
			ATTENDEE,
			CalendarInviteAnswer.Accepted,
		);

		assert.ok(built.ok);
		assert.match(built.value, /PARTSTAT=ACCEPTED/);
		assert.doesNotMatch(built.value, /NEEDS-ACTION/);
		assert.equal(built.value.match(/ATTENDEE/g)?.length, 1);
	});

	it("adds the user as an attendee when the invitation never named them", async () => {
		const built = await buildAcceptedCalendar(
			suggestionOf(invitation({ attendees: [] })),
			ATTENDEE,
			CalendarInviteAnswer.Accepted,
		);

		assert.ok(built.ok);
		assert.match(built.value, /ATTENDEE/);
		assert.match(built.value, /PARTSTAT=ACCEPTED/);
		assert.match(built.value, /mailto:user@example\.test/);
	});

	it("drops the METHOD, which a stored resource must not carry", async () => {
		// RFC 4791 4.1: a calendar object resource is not a scheduling message.
		// Leaving METHOD in makes every client read the user's own entry as an
		// unanswered invitation.
		const built = await buildAcceptedCalendar(
			suggestionOf(invitation({})),
			ATTENDEE,
			CalendarInviteAnswer.Accepted,
		);

		assert.ok(built.ok);
		assert.doesNotMatch(built.value, /^METHOD:/m);
	});

	it("carries through a property nobody modelled", async () => {
		const built = await buildAcceptedCalendar(
			suggestionOf(invitation({})),
			ATTENDEE,
			CalendarInviteAnswer.Accepted,
		);

		assert.ok(built.ok);
		assert.match(built.value, /X-EXAMPLE-TICKET:AB-4711/);
	});

	it("cancels the event when the card is a cancellation", async () => {
		const built = await buildAcceptedCalendar(
			suggestionOf(invitation({ method: "CANCEL" }), { method: "Cancel" }),
			ATTENDEE,
			CalendarInviteAnswer.Accepted,
		);

		assert.ok(built.ok);
		assert.match(built.value, /STATUS:CANCELLED/);
	});

	it("refuses a suggestion with no iCalendar behind it", async () => {
		const built = await buildAcceptedCalendar(
			suggestionOf("", { source: CalendarSuggestionSource.TextHeuristic }),
			ATTENDEE,
			CalendarInviteAnswer.Accepted,
		);

		assert.equal(built.ok, false);
	});
});

describe("acceptCalendarSuggestion", () => {
	it("writes the resource and settles the card in one unit", async () => {
		const { store, calendarId } = await provisioned();
		const suggestion = await recorded(store, invitation({}), "message-1");

		const accepted = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		assert.ok(accepted.ok);
		assert.equal(
			accepted.value.suggestion.state,
			CalendarSuggestionState.Accepted,
		);
		assert.equal(
			accepted.value.suggestion.acceptedCalendarObjectId,
			accepted.value.object?.calendarObjectId,
		);
		assert.equal(accepted.value.object?.icalUid, UID);
		assert.equal((await store.objects()).size, 1);
	});

	it("a maybe writes the resource as tentative and settles the card Tentative", async () => {
		const { store, calendarId } = await provisioned();
		const suggestion = await recorded(store, invitation({}), "message-1");

		const answered = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Tentative,
		});

		assert.ok(answered.ok);
		assert.equal(
			answered.value.suggestion.state,
			CalendarSuggestionState.Tentative,
		);
		assert.equal(
			answered.value.suggestion.acceptedCalendarObjectId,
			answered.value.object?.calendarObjectId,
		);
		assert.match(answered.value.object?.icalData ?? "", /PARTSTAT=TENTATIVE/);
		assert.doesNotMatch(answered.value.object?.icalData ?? "", /ACCEPTED/);
		assert.equal((await store.objects()).size, 1);
	});

	it("expands the accepted event into the occurrence index", async () => {
		const { store, calendarId } = await provisioned();
		const suggestion = await recorded(store, invitation({}), "message-1");

		const accepted = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		assert.ok(accepted.ok);
		assert.equal(
			(
				await store.repos.calendarEventIndex.listForObject(
					calendarId,
					accepted.value.object?.calendarObjectId ?? "",
				)
			).length,
			1,
		);
	});

	it("accepting twice leaves one event in the calendar", async () => {
		const { store, calendarId } = await provisioned();
		const suggestion = await recorded(store, invitation({}), "message-1");

		const first = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});
		const second = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		assert.ok(first.ok);
		assert.ok(second.ok);
		assert.equal((await store.objects()).size, 1);
		assert.equal(
			second.value.object?.calendarObjectId,
			first.value.object?.calendarObjectId,
		);
	});

	it("accepting a later revision rewrites the event, never a second copy", async () => {
		const { store, calendarId } = await provisioned();
		const first = await recorded(
			store,
			invitation({ sequence: 0 }),
			"message-1",
		);
		await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion: first,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		const revision = await recorded(
			store,
			invitation({ sequence: 1 }),
			"message-2",
		);
		const accepted = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion: revision,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		assert.ok(accepted.ok);
		assert.equal((await store.objects()).size, 1);
		assert.equal(accepted.value.object?.sequence, 1);
	});

	it("never invents an event just to mark it cancelled", async () => {
		// The user left the invitation Pending, so nothing is in their calendar.
		// Accepting the cancellation must clear the card and write nothing —
		// writing a resource here would put a meeting they never had into their
		// calendar for the sole purpose of saying it was called off.
		const { store, calendarId } = await provisioned();
		const request = await recorded(store, invitation({}), "message-1");
		const cancel = await recorded(
			store,
			invitation({ method: "CANCEL", sequence: 1 }),
			"message-2",
		);

		const accepted = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion: cancel,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		assert.ok(accepted.ok);
		assert.equal(accepted.value.outcome, "NothingToCancel");
		assert.equal(accepted.value.object, null);
		assert.equal((await store.objects()).size, 0);
		assert.equal(
			accepted.value.suggestion.state,
			CalendarSuggestionState.Dismissed,
		);
		assert.equal(accepted.value.suggestion.acceptedCalendarObjectId, "");
		// The request it superseded is left exactly as the producer left it.
		const superseded = await store.repos.calendarSuggestion.get(
			ACCOUNT_CONFIG_ID,
			request.suggestionId,
		);
		assert.equal(superseded.state, CalendarSuggestionState.Superseded);
	});

	it("a cancellation touches the calendar only once it is accepted", async () => {
		const { store, calendarId } = await provisioned();
		const request = await recorded(store, invitation({}), "message-1");
		await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion: request,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		const cancel = await recorded(
			store,
			invitation({ method: "CANCEL", sequence: 1 }),
			"message-2",
		);
		const before = [...(await store.objects()).values()][0];
		assert.equal(before?.status, "Confirmed");

		const accepted = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion: cancel,
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		assert.ok(accepted.ok);
		assert.equal(accepted.value.object?.status, "Cancelled");
		assert.equal((await store.objects()).size, 1);
	});

	for (const [order, when] of [
		[["series", "date"], "the series is in the calendar"],
		[["date", "series"], "it was cancelled before the series was added"],
	] as const) {
		it(`takes out only the date that was cancelled when ${when}`, async () => {
			const { store, calendarId } = await provisioned();
			const cards = {
				series: await recorded(
					store,
					invitation({ extra: ["RRULE:FREQ=WEEKLY;COUNT=3"] }),
					"message-1",
				),
				date: await recorded(
					store,
					invitation({
						method: "CANCEL",
						sequence: 1,
						extra: ["RECURRENCE-ID:20260908T080000Z"],
					}).replaceAll(":20260901T", ":20260908T"),
					"message-2",
				),
			};

			for (const card of order) {
				const accepted = await acceptCalendarSuggestion(store, {
					accountConfigId: ACCOUNT_CONFIG_ID,
					calendarId,
					suggestion: cards[card],
					attendee: ATTENDEE,
					answer: CalendarInviteAnswer.Accepted,
				});
				assert.ok(accepted.ok);
			}

			const [object] = (await store.objects()).values();
			assert.ok(object);
			assert.equal(object.status, "Confirmed");
			assert.deepEqual(
				(
					await store.repos.calendarEventIndex.listForObject(
						calendarId,
						object.calendarObjectId,
					)
				).map(({ startAt }) => startAt),
				["2026-09-01T08:00:00Z", "2026-09-15T08:00:00Z"],
			);
			// So the answer to the series can still be taken back.
			assert.deepEqual(
				(await store.suggestions())
					.map(({ acceptedCalendarObjectId }) => acceptedCalendarObjectId)
					.sort(),
				["", object.calendarObjectId],
			);
		});
	}

	it("writes nothing when the invitation's bytes will not parse", async () => {
		const { store, calendarId } = await provisioned();

		const accepted = await acceptCalendarSuggestion(store, {
			accountConfigId: ACCOUNT_CONFIG_ID,
			calendarId,
			suggestion: suggestionOf("BEGIN:VCALENDAR"),
			attendee: ATTENDEE,
			answer: CalendarInviteAnswer.Accepted,
		});

		assert.equal(accepted.ok, false);
		assert.equal((await store.objects()).size, 0);
	});
});
