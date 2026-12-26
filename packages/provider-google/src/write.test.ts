import assert from "node:assert/strict";
import { after, describe, it, type TestContext } from "node:test";
import { startFakeGoogle } from "@remit/fake-google";
import {
	AccessTokenRefusedError,
	type EventField,
	type RemotePart,
	type RemoteWriteResult,
} from "@remit/mail-oauth-service";
import { GoogleError, googleCaller } from "./call.js";
import type { GoogleEvent, GoogleGuest } from "./event.js";
import { partOf } from "./part.js";
import { fromICalendar, toICalendar } from "./translate.js";
import { googleCalendarWriter } from "./write.js";

const PERSON = "ada@example.com";
const HOME = { account: PERSON };
const GUEST = "guest@example.org";
const OTHER = "other@example.org";
const AMSTERDAM = "Europe/Amsterdam";

const LUNCH: GoogleEvent = {
	summary: "Lunch",
	start: { dateTime: "2026-03-10T12:00:00+01:00", timeZone: AMSTERDAM },
	end: { dateTime: "2026-03-10T13:00:00+01:00", timeZone: AMSTERDAM },
};
const WEEKLY: GoogleEvent = {
	...LUNCH,
	summary: "Weekly",
	recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
};
const SECOND_WEEK = "2026-03-17T11:00:00.000Z";

/** An id the way remit makes one for a new event. */
const newEventId = () => crypto.randomUUID().replaceAll("-", "");

/** A person who is signed in, with what remit does at Google. */
const signedIn = async () => {
	const google = await startFakeGoogle();
	after(() => google.close());
	await google.addAccount({ email: PERSON, timeZone: AMSTERDAM });
	const token = await google.accessToken(PERSON);
	const call = googleCaller(`${google.origin}/calendar/v3`);
	const { write } = googleCalendarWriter(call);

	const add = async (event: object): Promise<string> =>
		(await google.addEvent(HOME, event)).id;
	const read = async (
		id: string,
		{ calendarId = PERSON, recurrenceId = "" } = {},
	): Promise<RemotePart> => {
		const path = ["calendars", calendarId, "events", id];
		const at = { calendarId, eventId: id.split("_")[0] ?? "", recurrenceId };
		return partOf(await call<GoogleEvent>(token, { path }), at);
	};
	/** Saves what the person made of the event that was read. */
	const save = (
		part: RemotePart,
		changes: GoogleEvent,
		changed: (Exclude<EventField["kind"], "Guest"> | { guest: string })[],
		writeId = "write-1",
	): Promise<RemoteWriteResult> => {
		const mine = { ...fromICalendar(part.icalData), ...changes };
		return write(token, {
			kind: "Save",
			writer: "me",
			writeId,
			read: part,
			icalData: toICalendar(mine, part.at.calendarId).icalData,
			changed: changed.map((field) =>
				typeof field === "string"
					? { kind: field }
					: { kind: "Guest", email: field.guest },
			),
		});
	};
	const create = (
		event: GoogleEvent,
		id: string,
		writeId = "write-1",
		deleted: RemotePart | null = null,
	) =>
		write(token, {
			kind: "Create",
			writer: "me",
			writeId,
			at: { calendarId: PERSON, eventId: id, recurrenceId: "" },
			icalData: toICalendar(event, PERSON).icalData,
			deleted,
		});
	const remove = (part: RemotePart) =>
		write(token, {
			kind: "Delete",
			writer: "me",
			writeId: "delete",
			read: part,
		});
	const mails = async () =>
		(await google.messages()).map(({ kind, to }) => `${kind} ${to}`);
	const writes = async () =>
		(await google.requests()).filter(({ method }) =>
			["PATCH", "DELETE"].includes(method),
		);
	return {
		google,
		add,
		read,
		save,
		create,
		remove,
		mails,
		writes,
	};
};

const written = (result: RemoteWriteResult): GoogleEvent => {
	assert.equal(result.kind, "Written", JSON.stringify(result));
	return (result as { part: RemotePart }).part.original as GoogleEvent;
};

const refusal = (result: RemoteWriteResult): string => {
	assert.equal(result.kind, "Refused", JSON.stringify(result));
	return (result as { reason: string }).reason;
};

describe("a new event", () => {
	it("goes in without its guests, who hear of it once, from the save after it", async () => {
		const { create, save, mails } = await signedIn();
		const id = newEventId();
		const made = await create(
			{ ...LUNCH, attendees: [{ email: GUEST }], sequence: 3 },
			id,
		);

		const event = written(made);
		assert.equal(event.id, id);
		assert.equal(event.attendees, undefined);
		assert.deepEqual([event.summary, event.start], ["Lunch", LUNCH.start]);
		assert.deepEqual(await mails(), []);
		assert.ok(made.kind === "Written");
		assert.deepEqual(made.part.writtenBy, { me: "write-1" });

		const invite = () =>
			save(
				made.part,
				{ attendees: [{ email: GUEST }] },
				[{ guest: GUEST }],
				"write-2",
			);
		assert.equal(written(await invite()).attendees?.[0]?.email, GUEST);
		assert.deepEqual(await invite(), { kind: "Stale" });
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
	});

	it("is there once when its answer got lost", async () => {
		const { google, create, read } = await signedIn();
		const id = newEventId();
		await google.failNext({ method: "POST", with: "LoseAnswer" });

		await assert.rejects(create(LUNCH, id), (error) => {
			assert.ok(!(error instanceof GoogleError));
			return true;
		});
		assert.deepEqual(await create(LUNCH, id), { kind: "AlreadyThere" });
		assert.deepEqual((await read(id)).writtenBy, { me: "write-1" });
	});

	it("takes the place of a deleted one with its id, and mails nobody", async (t) => {
		const { google, add, read, create, remove, mails } = await signedIn();
		const id = await add({
			...LUNCH,
			id: newEventId(),
			sequence: 2,
			location: "Room 1",
			attendees: [{ email: GUEST }],
			attachments: [{ fileUrl: "https://files.example/plan" }],
			extendedProperties: { private: { remitWriteIdthem: "theirs" } },
		});
		await remove(await read(id));
		const deleted = await read(id);
		const before = await mails();

		const dinner = { ...LUNCH, summary: "Dinner" };
		const sent = t.mock.method(globalThis, "fetch");
		const event = written(await create(dinner, id, "write-9", deleted));

		// The stand-in keeps the number also when the request has none.
		const [, request] = sent.mock.calls[0]?.arguments ?? [];
		assert.equal(JSON.parse(String(request?.body)).sequence, 2);
		assert.deepEqual([event.id, event.status], [id, "confirmed"]);
		assert.equal(event.summary, "Dinner");
		assert.deepEqual(
			[event.location, event.attendees, event.attachments],
			[undefined, undefined, undefined],
		);
		assert.deepEqual(event.extendedProperties?.private, {
			remitWriteIdthem: "theirs",
			remitWriteIdme: "write-9",
		});
		assert.deepEqual(await mails(), before);
		assert.deepEqual(await create(dinner, id, "write-9", deleted), {
			kind: "Stale",
		});
		assert.equal((await google.requests()).at(-1)?.method, "PUT");
	});

	it("leaves a deleted series alone, whose dates could come back", async () => {
		const { google, add, read, create, remove } = await signedIn();
		for (const [old, event] of [
			[WEEKLY, LUNCH],
			[LUNCH, WEEKLY],
		] as const) {
			const id = await add({ ...old, id: newEventId() });
			await remove(await read(id));
			const deleted = await read(id);
			const { length } = await google.requests();

			assert.deepEqual(await create(event, id, "write-9", deleted), {
				kind: "Gone",
			});
			assert.equal((await google.requests()).length, length);
		}
	});

	it("takes over what a deleted one had, and nothing that Google decides", async () => {
		const { add, read, create, remove } = await signedIn();
		const attachments = [{ fileUrl: "https://files.example/plan" }];
		const conferenceData = {
			conferenceId: "aaa-bbbb-ccc",
			entryPoints: [{ entryPointType: "video", uri: "https://meet.example/a" }],
		};
		const old = await read(
			await add({
				...LUNCH,
				attachments,
				conferenceData: {
					...conferenceData,
					createRequest: { requestId: "1" },
				},
				visibility: "private",
				guestsCanSeeOtherGuests: false,
				extendedProperties: { private: { theirs: "1" } },
			}),
		);
		await remove(old);

		const event = written(
			await create(fromICalendar(old.icalData), newEventId(), "write-9"),
		);
		assert.notEqual(event.id, (old.original as GoogleEvent).id);
		assert.notEqual(event.iCalUID, (old.original as GoogleEvent).iCalUID);
		assert.deepEqual(event.attachments, attachments);
		assert.deepEqual(event.conferenceData, conferenceData);
		assert.equal(event.visibility, "private");
		assert.equal(event.guestsCanSeeOtherGuests, false);
		assert.deepEqual(event.extendedProperties, {
			private: { remitWriteIdme: "write-9" },
		});
	});
});

describe("a save", () => {
	it("writes nothing when the event has another version by now", async () => {
		const { google, add, read, save, mails } = await signedIn();
		const id = await add({ ...LUNCH, attendees: [{ email: GUEST }] });
		const seen = await read(id);
		await google.changeEvent(HOME, id, { location: "Room 4" });
		const now = await read(id);

		assert.deepEqual(await save(seen, { summary: "Mine" }, ["Summary"]), {
			kind: "Stale",
		});
		assert.deepEqual(await read(id), now);
		assert.deepEqual(await mails(), []);
	});

	it("sends only what changed, and keeps what remit doesn't know", async () => {
		const { add, read, save } = await signedIn();
		const theirs = {
			description: "Agenda",
			attachments: [{ fileUrl: "https://files.example/plan" }],
			conferenceData: { conferenceId: "aaa-bbbb-ccc" },
			attendees: [{ email: GUEST, additionalGuests: 2 }],
			colorId: "7",
		};
		const seen = await read(
			await add({
				...LUNCH,
				...theirs,
				extendedProperties: { private: { theirs: "1" } },
			}),
		);

		const event = written(
			await save(
				seen,
				{ summary: "Dinner", description: "Not in the list", attendees: [] },
				["Summary"],
			),
		);
		assert.equal(event.summary, "Dinner");
		assert.equal(event.description, theirs.description);
		assert.deepEqual(event.attachments, theirs.attachments);
		assert.deepEqual(event.conferenceData, theirs.conferenceData);
		assert.equal(event.attendees?.[0]?.additionalGuests, 2);
		assert.equal(event.colorId, "7");
		assert.deepEqual(event.extendedProperties?.private, {
			theirs: "1",
			remitWriteIdme: "write-1",
		});
	});

	it("empties what the person emptied", async () => {
		const { add, read, save } = await signedIn();
		const seen = await read(
			await add({
				...LUNCH,
				description: "Old",
				location: "Room 4",
				status: "tentative",
				transparency: "transparent",
			}),
		);

		const event = written(
			await save(
				seen,
				{
					summary: undefined,
					description: undefined,
					location: undefined,
					status: undefined,
					transparency: undefined,
				},
				["Summary", "Description", "Location", "Status", "Transparency"],
			),
		);
		assert.equal(event.summary, undefined);
		assert.equal(event.description, undefined);
		assert.equal(event.location, undefined);
		assert.equal(event.status, "confirmed");
		assert.equal(event.transparency, "opaque");
	});

	it("makes a day of a time, and a time of a day", async () => {
		const { add, read, save } = await signedIn();
		const id = await add(LUNCH);
		const day = { start: { date: "2026-03-10" }, end: { date: "2026-03-11" } };

		const whole = written(await save(await read(id), day, ["Start", "End"]));
		assert.deepEqual([whole.start, whole.end], [day.start, day.end]);
		const { start, end } = LUNCH;
		const timed = written(
			await save(await read(id), { start, end }, ["Start", "End"]),
		);
		assert.deepEqual([timed.start, timed.end], [start, end]);
	});

	it("never calls an event off, because Google then deletes it", async () => {
		const { add, read, save, create, writes } = await signedIn();
		const seen = await read(await add(LUNCH));
		const off = { status: "cancelled" };

		assert.match(refusal(await save(seen, off, ["Status"])), /Delete it/);
		assert.match(
			refusal(await create({ ...LUNCH, ...off }, newEventId())),
			/Delete it/,
		);
		assert.deepEqual(await writes(), []);
	});

	it("does nothing to a part that is cancelled", async () => {
		const { google, add, read, save, remove, writes } = await signedIn();
		const id = await add(LUNCH);
		await google.deleteEvent(HOME, id);
		const seen = await read(id);

		assert.deepEqual(await save(seen, { summary: "Mine" }, ["Summary"]), {
			kind: "Gone",
		});
		assert.deepEqual(await remove(seen), { kind: "Gone" });
		assert.deepEqual(await writes(), []);
	});

	it("can be found by its id when its answer got lost, and lands once", async () => {
		const { google, add, read, save, mails } = await signedIn();
		const id = await add({ ...LUNCH, attendees: [{ email: GUEST }] });
		const seen = await read(id);
		const again = () => save(seen, { summary: "Dinner" }, ["Summary"]);
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });

		await assert.rejects(again());
		// Somebody at Google puts the old title back.
		await google.changeEvent(HOME, id, { summary: "Lunch" });
		assert.deepEqual((await read(id)).writtenBy, { me: "write-1" });
		assert.deepEqual(await again(), { kind: "Stale" });
		assert.deepEqual(await mails(), [`Update ${GUEST}`]);
	});
});

describe("a series", () => {
	it("changes on one date only, also the first time that date changes", async () => {
		const { add, read, save, remove } = await signedIn();
		const id = await add(WEEKLY);
		const date = `${id}_20260317T110000Z`;
		const at = { recurrenceId: SECOND_WEEK };
		const series = await read(id);
		const next = await read(`${id}_20260324T110000Z`, at);

		const moved = written(
			await save(
				await read(date, at),
				{
					start: { ...LUNCH.start, dateTime: "2026-03-18T15:00:00+01:00" },
					end: { ...LUNCH.end, dateTime: "2026-03-18T16:00:00+01:00" },
				},
				["Start", "End"],
			),
		);
		assert.equal(moved.id, date);
		assert.equal(moved.start?.dateTime, "2026-03-18T15:00:00+01:00");
		assert.deepEqual(await read(id), series);

		assert.deepEqual(await remove(next), { kind: "Gone" });
		assert.equal((await read(id)).state, "Present");
		assert.equal(
			(await read((next.original as { id: string }).id, at)).state,
			"Cancelled",
		);
	});

	it("ends where the person cut it", async () => {
		const { add, read, save } = await signedIn();
		const seen = await read(await add(WEEKLY));
		const recurrence = [
			"RRULE:FREQ=WEEKLY;UNTIL=20260331T095959Z",
			"EXDATE;TZID=Europe/Amsterdam:20260317T120000",
		];

		const event = written(await save(seen, { recurrence }, ["RecurrenceRule"]));
		assert.deepEqual(event.recurrence, recurrence);
	});

	it("stops repeating, also with dates that were left out", async () => {
		const { add, read, save } = await signedIn();
		const left = "EXDATE;TZID=Europe/Amsterdam:20260317T120000";
		const seen = await read(
			await add({ ...WEEKLY, recurrence: ["RRULE:FREQ=WEEKLY", left] }),
		);

		const event = written(
			await save(seen, { recurrence: [left] }, ["RecurrenceRule"]),
		);
		assert.equal(event.recurrence, undefined);
	});
});

describe("the guests", () => {
	it("change one by one, and the others stay as Google has them", async () => {
		const { add, read, save, mails } = await signedIn();
		const kept = { email: "kept@example.org", optional: true, comment: "Late" };
		const seen = await read(
			await add({ ...LUNCH, attendees: [kept, { email: OTHER }] }),
		);

		const event = written(
			await save(
				seen,
				// Remit's list lacks the one that stays, as it can lack the organiser.
				{ attendees: [{ email: GUEST }] },
				[{ guest: GUEST }, { guest: OTHER }],
			),
		);
		assert.deepEqual(event.attendees, [
			{ ...kept, responseStatus: "needsAction" },
			{ email: GUEST, responseStatus: "needsAction" },
		]);
		assert.deepEqual((await mails()).sort(), [
			`Cancellation ${OTHER}`,
			`Invitation ${GUEST}`,
			"Update kept@example.org",
		]);
	});

	it("can all go", async () => {
		const { add, read, save } = await signedIn();
		const seen = await read(
			await add({ ...LUNCH, attendees: [{ email: GUEST }] }),
		);

		const event = written(
			await save(seen, { attendees: undefined }, [{ guest: GUEST }]),
		);
		assert.equal(event.attendees, undefined);
	});

	it("hear the person's answer, which changes only the person's own line", async () => {
		const { add, read, save, mails } = await signedIn();
		const host = "host@example.org";
		const seen = await read(
			await add({
				...LUNCH,
				organizer: { email: host },
				attendees: [
					{ email: host, responseStatus: "accepted" },
					{ email: PERSON },
				],
			}),
		);
		const answer = (responseStatus: string, part: RemotePart) =>
			save(part, { attendees: [{ email: PERSON, responseStatus }] }, [
				{ guest: PERSON },
			]);

		const yes = await answer("accepted", seen);
		assert.deepEqual(
			written(yes).attendees?.map((guest) => guest.responseStatus),
			["accepted", "accepted"],
		);
		assert.ok(yes.kind === "Written");
		const back = written(await answer("needsAction", yes.part));
		assert.equal(back.attendees?.[1]?.responseStatus, "needsAction");
		assert.deepEqual(await mails(), [`Answer ${host}`, `Answer ${host}`]);
	});

	// The stand-in doesn't cover a list with guests left out, or a person whom
	// Google knows by another address.
	describe("of a list that Google cut short", () => {
		const own = { email: "ada.old@example.com", self: true };
		const event: GoogleEvent = {
			...LUNCH,
			id: "cut",
			etag: '"7"',
			attendees: [{ ...own, responseStatus: "needsAction", comment: "Hi" }],
			attendeesOmitted: true,
		};
		const at = { calendarId: PERSON, eventId: "cut", recurrenceId: "" };
		const answered = { ...own, responseStatus: "accepted" };
		const saveWith = async (
			t: TestContext,
			attendees: GoogleGuest[],
			email: string,
		) => {
			const sent = t.mock.method(globalThis, "fetch", async () =>
				Response.json(event),
			);
			const { icalData } = toICalendar({ ...event, attendees }, PERSON);
			const result = await googleCalendarWriter().write("token", {
				kind: "Save",
				writer: "me",
				writeId: "write-1",
				read: partOf(event, at),
				icalData,
				changed: [{ kind: "Guest", email }],
			});
			const [, request] = (sent.mock.calls[0]?.arguments ??
				[]) as unknown as Parameters<typeof fetch>;
			return { result, body: request && JSON.parse(String(request.body)) };
		};

		it("sends the person's own answer alone", async (t) => {
			const { result, body } = await saveWith(t, [answered], PERSON);
			assert.equal(result.kind, "Written");
			assert.deepEqual(body, {
				attendees: [{ ...own, responseStatus: "accepted", comment: "Hi" }],
				attendeesOmitted: true,
				extendedProperties: { private: { remitWriteIdme: "write-1" } },
			});
		});

		it("sends no other guest", async (t) => {
			const { result, body } = await saveWith(
				t,
				[answered, { email: GUEST }],
				GUEST,
			);
			assert.match(refusal(result), /every guest/);
			assert.equal(body, undefined);
		});

		it("doesn't take the person off it", async (t) => {
			const { result, body } = await saveWith(t, [], PERSON);
			assert.match(refusal(result), /every guest/);
			assert.equal(body, undefined);
		});
	});
});

describe("a delete", () => {
	it("goes in once, and tells the guests once", async () => {
		const { google, add, read, remove, mails } = await signedIn();
		const id = await add({ ...LUNCH, attendees: [{ email: GUEST }] });
		const seen = await read(id);
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });

		await assert.rejects(remove(seen));
		assert.deepEqual(await remove(seen), { kind: "Stale" });
		assert.equal((await read(id)).state, "Cancelled");
		assert.deepEqual(await mails(), [`Cancellation ${GUEST}`]);
	});

	it("still shows on an event that somebody brought back", async () => {
		const { google, add, read, remove } = await signedIn();
		const id = await add(LUNCH);
		assert.deepEqual(await remove(await read(id)), { kind: "Gone" });
		await google.changeEvent(HOME, id, { status: "confirmed" });

		const { state, writtenBy, icalData } = await read(id);
		assert.equal(state, "Present");
		assert.deepEqual(writtenBy, { me: "delete" });
		assert.deepEqual(googleCalendarWriter().writtenByOf(icalData), writtenBy);
	});

	it("takes somebody else's event out of the person's own calendar", async () => {
		const { add, read, remove, mails } = await signedIn();
		const id = await add({
			...LUNCH,
			organizer: { email: GUEST },
			attendees: [{ email: GUEST }, { email: PERSON }],
		});

		assert.deepEqual(await remove(await read(id)), { kind: "Gone" });
		assert.equal((await read(id)).state, "Cancelled");
		assert.deepEqual(await mails(), [`Answer ${GUEST}`]);
	});

	it("leaves an event that changed in the meantime", async () => {
		const { google, add, read, remove } = await signedIn();
		const id = await add(LUNCH);
		const seen = await read(id);
		await google.changeEvent(HOME, id, { summary: "Dinner" });

		assert.deepEqual(await remove(seen), { kind: "Stale" });
		assert.equal((await read(id)).state, "Present");
	});

	it("tells an event that is gone from a calendar that is gone", async () => {
		const { google, read, remove, save } = await signedIn();
		const calendar = "family@group.calendar.google.com";
		await google.addCalendar(PERSON, { id: calendar });
		const { id } = await google.addEvent(
			{ account: PERSON, calendar },
			LUNCH as object,
		);
		const seen = await read(id, { calendarId: calendar });

		await google.failNext({
			method: "PATCH",
			with: { status: 410, reason: "deleted" },
		});
		assert.deepEqual(await remove(seen), { kind: "Gone" });
		await google.failNext({
			method: "PATCH",
			with: { status: 404, reason: "notFound" },
		});
		assert.deepEqual(await save(seen, { summary: "Mine" }, ["Summary"]), {
			kind: "Gone",
		});
		await google.removeCalendar(PERSON, calendar);
		assert.match(refusal(await remove(seen)), /can't open this calendar/);
	});
});

describe("an answer that isn't a yes", () => {
	it("is a refusal when it is about the change", async () => {
		const { google, add, read, save } = await signedIn();
		const calendar = "team@group.calendar.google.com";
		await google.addCalendar(PERSON, { id: calendar, accessRole: "reader" });
		const { id } = await google.addEvent(
			{ account: PERSON, calendar },
			LUNCH as object,
		);
		const team = await read(id, { calendarId: calendar });
		assert.equal(
			refusal(await save(team, { summary: "Mine" }, ["Summary"])),
			"You can still look at this calendar, but not change it.",
		);

		const home = await read(await add(LUNCH));
		const { end } = home.original as GoogleEvent;
		const late = { start: { ...end, dateTime: "2026-03-10T15:00:00+01:00" } };
		assert.equal(
			refusal(await save(home, late, ["Start"])),
			"Google said: The specified time range is empty.",
		);
	});

	it("settles nothing when it is about something else", async () => {
		const { google, add, read, save, mails } = await signedIn();
		const seen = await read(
			await add({ ...LUNCH, attendees: [{ email: GUEST }] }),
		);
		const answers = [
			{ status: 403, reason: "rateLimitExceeded" },
			{ status: 403, reason: "insufficientPermissions" },
			{ status: 409, reason: "conflict" },
			{ status: 429, reason: "rateLimitExceeded" },
			{ status: 503, reason: "backendError" },
		];
		for (const answer of answers) {
			await google.failNext({ method: "PATCH", with: answer });
			await assert.rejects(
				save(seen, { summary: "Mine" }, ["Summary"]),
				answer,
			);
		}
		assert.deepEqual(await mails(), []);
		written(await save(seen, { summary: "Mine" }, ["Summary"]));
	});

	it("says so when it is about the token", async () => {
		const { google, add, read, save } = await signedIn();
		const seen = await read(await add(LUNCH));
		await google.endSignIn(PERSON);

		await assert.rejects(
			save(seen, { summary: "Mine" }, ["Summary"]),
			AccessTokenRefusedError,
		);
	});

	it("settles nothing when only the check of the calendar gets a page", async (t) => {
		const { add, read, remove } = await signedIn();
		const seen = await read(await add(LUNCH));
		const answers = [
			Response.json(
				{ error: { errors: [{ reason: "notFound" }] } },
				{ status: 404 },
			),
			new Response("<html>", { status: 404 }),
		];
		t.mock.method(globalThis, "fetch", async () => answers.shift());
		await assert.rejects(remove(seen), { status: 404, reason: "" });
	});

	it("settles nothing as the page of a server on the way", async (t) => {
		const { add, read, save, remove } = await signedIn();
		const seen = await read(await add(LUNCH));
		for (const status of [400, 403, 404, 412, 502]) {
			const page = { status, headers: { "content-type": "text/html" } };
			t.mock.method(
				globalThis,
				"fetch",
				async () => new Response("<html>", page),
			);
			const answer = { status, reason: "" };
			await assert.rejects(
				save(seen, { summary: "Mine" }, ["Summary"]),
				answer,
			);
			await assert.rejects(remove(seen), answer);
		}
	});
});
