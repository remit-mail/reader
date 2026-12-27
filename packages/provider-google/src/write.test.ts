import assert from "node:assert/strict";
import { after, describe, it, type TestContext } from "node:test";
import { startFakeGoogle } from "@remit/fake-google";
import {
	AccessTokenRefusedError,
	AnswerLostError,
	type RemotePart,
	type RemoteSaveResult,
} from "@remit/mail-oauth-service";
import { GoogleError, googleCaller } from "./call.js";
import type { GoogleEvent, GoogleGuest } from "./event.js";
import { partOf } from "./part.js";
import { googleCalendarReader } from "./read.js";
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
const SECOND_WEEK = "2026-03-17T11:00:00Z";
const THIRD_WEEK = "2026-03-24T11:00:00Z";

/** An id the way Remit makes one for a new event. */
const newEventId = () => crypto.randomUUID().replaceAll("-", "");

const writerAt = (origin: string) => {
	const call = googleCaller(`${origin}/calendar/v3`);
	const reader = googleCalendarReader(call);
	return { reader, writer: googleCalendarWriter(reader, call) };
};

/** A person who is signed in, with what Remit does at Google. */
const signedIn = async () => {
	const google = await startFakeGoogle();
	after(() => google.close());
	await google.addAccount({ email: PERSON, timeZone: AMSTERDAM });
	const token = await google.accessToken(PERSON);
	const { reader, writer } = writerAt(google.origin);

	const read = async (
		eventId: string,
		{ calendarId = PERSON, recurrenceId = "" } = {},
	): Promise<RemotePart> => {
		const at = { calendarId, eventId, recurrenceId };
		const part = await reader.readPart(token, at);
		assert.ok(part && part.state !== "Unreadable", JSON.stringify(part));
		return part;
	};
	const add = async (event: object): Promise<RemotePart> =>
		read((await google.addEvent(HOME, event)).id);
	/** Saves what the person made of the event that they saw. */
	const save = (
		{ at, icalData: was }: RemotePart,
		changes: GoogleEvent,
		sentBefore = false,
	): Promise<RemoteSaveResult> => {
		const mine = { ...fromICalendar(was), ...changes };
		const { icalData } = toICalendar(mine, at.calendarId);
		return writer.save(token, { at, was, icalData, sentBefore });
	};
	const create = (event: GoogleEvent, eventId: string, sentBefore = false) =>
		writer.save(token, {
			at: { calendarId: PERSON, eventId, recurrenceId: "" },
			was: "",
			icalData: toICalendar(event, PERSON).icalData,
			sentBefore,
		});
	const remove = ({ at, icalData: was }: RemotePart, sentBefore = false) =>
		writer.save(token, { at, was, icalData: "", sentBefore });
	const mails = async () =>
		(await google.messages()).map(({ kind, to }) => `${kind} ${to}`);
	const writes = async () =>
		(await google.requests())
			.map(({ method }) => method)
			.filter((method) => method !== "GET");
	return {
		google,
		token,
		writer,
		add,
		read,
		save,
		create,
		remove,
		mails,
		writes,
	};
};

/** What Google has after a save that went in. */
const saved = (result: RemoteSaveResult): GoogleEvent => {
	assert.equal(result.kind, "Saved", JSON.stringify(result));
	return (result as { part: RemotePart }).part.original as GoogleEvent;
};

const refusal = (result: RemoteSaveResult): string => {
	assert.equal(result.kind, "Refused", JSON.stringify(result));
	return (result as { reason: string }).reason;
};

/** The body of each write that goes to Google from here on. */
const bodiesOf = (t: TestContext, answer = fetch): (() => unknown[]) => {
	const sent = t.mock.method(globalThis, "fetch", answer);
	return () =>
		sent.mock.calls
			.map(({ arguments: [, request] }) => request?.body)
			.filter((body) => body)
			.map((body) => JSON.parse(String(body)));
};

describe("a new event", () => {
	it("goes in with its id and its guests in one request, and they hear of it once", async () => {
		const { create, mails, writes } = await signedIn();
		const id = newEventId();

		const event = saved(
			await create({ ...LUNCH, attendees: [{ email: GUEST }] }, id),
		);

		assert.deepEqual([event.id, event.summary], [id, "Lunch"]);
		assert.deepEqual(event.start, LUNCH.start);
		assert.equal(event.attendees?.[0]?.email, GUEST);
		assert.deepEqual(await writes(), ["POST"]);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
	});

	it("is looked for and never sent again when the answer got lost", async () => {
		const { google, create, mails, writes } = await signedIn();
		const event = { ...LUNCH, attendees: [{ email: GUEST }] };
		const id = newEventId();
		await google.failNext({ method: "POST", with: "LoseAnswer" });

		await assert.rejects(create(event, id), AnswerLostError);

		assert.equal(saved(await create(event, id, true)).id, id);
		assert.match(
			refusal(await create(event, newEventId(), true)),
			/isn't at Google/,
		);
		assert.deepEqual(await writes(), ["POST"]);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
	});

	it("is refused when its id was used before", async () => {
		const { add, create, remove } = await signedIn();
		const id = newEventId();
		await remove(await add({ ...LUNCH, id }));

		assert.match(refusal(await create(LUNCH, id)), /also changed at Google/);
	});
});

describe("a save", () => {
	it("sends only what the person changed, next to what changed at Google", async (t) => {
		const { google, add, save, writes } = await signedIn();
		const theirs = {
			description: "Agenda",
			attachments: [{ fileUrl: "https://files.example/plan" }],
			attendees: [{ email: GUEST, additionalGuests: 2 }],
			colorId: "7",
		};
		const seen = await add({ ...LUNCH, ...theirs });
		await google.changeEvent(HOME, seen.at.eventId, { location: "Room 4" });
		const bodies = bodiesOf(t);

		const event = saved(await save(seen, { summary: "Dinner" }));

		assert.deepEqual(bodies(), [{ summary: "Dinner" }]);
		assert.deepEqual(await writes(), ["PATCH"]);
		assert.deepEqual([event.summary, event.location], ["Dinner", "Room 4"]);
		assert.equal(event.attendees?.[0]?.additionalGuests, 2);
	});

	it("is refused with Google's version when the same thing changed there", async () => {
		const { google, add, save, remove, writes } = await signedIn();
		const seen = await add(LUNCH);
		await google.changeEvent(HOME, seen.at.eventId, { summary: "Theirs" });

		for (const result of [
			await save(seen, { summary: "Mine" }),
			await remove(seen),
		]) {
			assert.match(refusal(result), /also changed at Google/);
			assert.ok(result.kind === "Refused");
			assert.match(result.part?.icalData ?? "", /SUMMARY:Theirs/);
		}
		assert.deepEqual(await writes(), []);
	});

	it("is refused when Google no longer has the event", async () => {
		const { google, add, save } = await signedIn();
		const seen = await add(LUNCH);
		await google.deleteEvent(HOME, seen.at.eventId);

		const result = await save(seen, { summary: "Mine" });

		assert.match(refusal(result), /isn't at Google/);
		assert.ok(result.kind === "Refused");
		assert.equal(result.part, null);
	});

	it("reads once more when somebody was first", async () => {
		const { google, add, save, writes } = await signedIn();
		const seen = await add(LUNCH);
		const first = { status: 412, reason: "conditionNotMet" };
		await google.failNext({ method: "PATCH", with: first });

		saved(await save(seen, { summary: "Mine" }));

		assert.deepEqual(await writes(), ["PATCH", "PATCH"]);
	});

	it("only looks once an earlier try got no answer", async () => {
		const { google, add, save, mails, writes } = await signedIn();
		const seen = await add({ ...LUNCH, attendees: [{ email: GUEST }] });
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });

		await assert.rejects(save(seen, { summary: "Dinner" }), AnswerLostError);

		saved(await save(seen, { summary: "Dinner" }, true));
		assert.match(
			refusal(await save(seen, { location: "Room 4" }, true)),
			/your change isn't there/,
		);
		assert.deepEqual(await writes(), ["PATCH"]);
		assert.deepEqual(await mails(), [`Update ${GUEST}`]);
	});

	it("empties what the person emptied", async () => {
		const { add, save } = await signedIn();
		const texts = { description: "Old", location: "Room 4" };
		const seen = await add({
			...LUNCH,
			...texts,
			status: "tentative",
			transparency: "transparent",
		});

		const event = saved(
			await save(seen, {
				summary: undefined,
				description: undefined,
				location: undefined,
				status: undefined,
				transparency: undefined,
			}),
		);

		const { summary, description, location, status, transparency } = event;
		assert.deepEqual(
			[summary, description, location, status, transparency],
			[undefined, undefined, undefined, "confirmed", "opaque"],
		);
	});

	it("makes a day of a time, and a time of a day", async () => {
		const { add, read, save } = await signedIn();
		const seen = await add(LUNCH);
		const day = { start: { date: "2026-03-10" }, end: { date: "2026-03-11" } };

		const whole = saved(await save(seen, day));
		assert.deepEqual([whole.start, whole.end], [day.start, day.end]);
		const { start, end } = LUNCH;
		const timed = saved(
			await save(await read(seen.at.eventId), { start, end }),
		);
		assert.deepEqual([timed.start, timed.end], [start, end]);
	});

	it("never calls an event off, because Google then deletes it", async () => {
		const { add, save, writes } = await signedIn();
		const seen = await add(LUNCH);

		assert.match(refusal(await save(seen, { status: "cancelled" })), /Delete/);
		assert.deepEqual(await writes(), []);
	});
});

describe("a series", () => {
	it("changes on one date only, also the first time that date changes", async () => {
		const { add, read, save, remove } = await signedIn();
		const series = await add(WEEKLY);
		const { eventId } = series.at;
		const second = await read(eventId, { recurrenceId: SECOND_WEEK });
		const third = await read(eventId, { recurrenceId: THIRD_WEEK });

		const moved = saved(
			await save(second, {
				start: { ...LUNCH.start, dateTime: "2026-03-18T15:00:00+01:00" },
				end: { ...LUNCH.end, dateTime: "2026-03-18T16:00:00+01:00" },
			}),
		);
		saved(await remove(third));

		assert.equal(moved.id, `${eventId}_20260317T110000Z`);
		assert.equal(moved.start?.dateTime, "2026-03-18T15:00:00+01:00");
		assert.deepEqual(await read(eventId), series);
		const gone = await read(eventId, { recurrenceId: THIRD_WEEK });
		assert.equal(gone.state, "Cancelled");
	});

	it("ends where the person cut it", async () => {
		const { add, save } = await signedIn();
		const recurrence = [
			"RRULE:FREQ=WEEKLY;UNTIL=20260331T095959Z",
			"EXDATE;TZID=Europe/Amsterdam:20260317T120000",
		];

		const event = saved(await save(await add(WEEKLY), { recurrence }));

		assert.deepEqual(event.recurrence, recurrence);
	});

	it("stops repeating, also with dates that were left out", async () => {
		const { add, save } = await signedIn();
		const left = "EXDATE;TZID=Europe/Amsterdam:20260317T120000";
		const recurrence = ["RRULE:FREQ=WEEKLY", left];
		const seen = await add({ ...WEEKLY, recurrence });

		const event = saved(await save(seen, { recurrence: [left] }));

		assert.equal(event.recurrence, undefined);
	});
});

describe("the guests", () => {
	it("change one by one, and the others stay as Google has them", async () => {
		const { google, add, save, mails } = await signedIn();
		const kept = { email: "kept@example.org", optional: true, comment: "Late" };
		const seen = await add({ ...LUNCH, attendees: [kept, { email: OTHER }] });
		const accepted = { ...kept, responseStatus: "accepted" };
		await google.changeEvent(HOME, seen.at.eventId, {
			attendees: [accepted, { email: OTHER }],
		});
		const before = (await mails()).length;

		const event = saved(
			await save(seen, { attendees: [kept, { email: GUEST }] }),
		);

		assert.deepEqual(event.attendees, [
			accepted,
			{ email: GUEST, responseStatus: "needsAction" },
		]);
		assert.deepEqual((await mails()).slice(before).sort(), [
			`Cancellation ${OTHER}`,
			`Invitation ${GUEST}`,
			"Update kept@example.org",
		]);
	});

	it("can all go", async () => {
		const { add, save } = await signedIn();
		const seen = await add({ ...LUNCH, attendees: [{ email: GUEST }] });

		const event = saved(await save(seen, { attendees: undefined }));

		assert.equal(event.attendees, undefined);
	});

	it("hear the person's answer, which changes only the person's own line", async () => {
		const { add, read, save, mails } = await signedIn();
		const host = { email: "host@example.org", responseStatus: "accepted" };
		const seen = await add({
			...LUNCH,
			organizer: { email: host.email },
			attendees: [host, { email: PERSON }],
		});
		const answer = async (responseStatus: string) => {
			const attendees = [host, { email: PERSON, responseStatus }];
			const now = await read(seen.at.eventId);
			return saved(await save(now, { attendees })).attendees?.map(
				(guest) => guest.responseStatus,
			);
		};

		assert.deepEqual(await answer("accepted"), ["accepted", "accepted"]);
		assert.deepEqual(await answer("needsAction"), ["accepted", "needsAction"]);
		assert.deepEqual(await mails(), Array(2).fill(`Answer ${host.email}`));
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
		const saveWith = async (t: TestContext, attendees: GoogleGuest[]) => {
			const bodies = bodiesOf(t, async () => Response.json(event));
			const result = await writerAt("https://google.example").writer.save(
				"token",
				{
					at,
					was: partOf(event, at).icalData,
					icalData: toICalendar({ ...event, attendees }, PERSON).icalData,
					sentBefore: false,
				},
			);
			return { result, bodies: bodies() };
		};

		it("sends the person's own answer alone", async (t) => {
			const { result, bodies } = await saveWith(t, [answered]);
			assert.equal(result.kind, "Saved");
			assert.deepEqual(bodies, [
				{
					attendees: [{ ...answered, comment: "Hi" }],
					attendeesOmitted: true,
				},
			]);
		});

		it("sends no other guest", async (t) => {
			const guests = [answered, { email: GUEST }];
			const { result, bodies } = await saveWith(t, guests);
			assert.match(refusal(result), /every guest/);
			assert.deepEqual(bodies, []);
		});
	});
});

describe("an answer to an invitation that Remit has no event of", () => {
	const host = { email: "host@example.org", responseStatus: "accepted" };
	const invited: GoogleEvent = {
		...LUNCH,
		iCalUID: "abc@mail.example",
		organizer: { email: host.email },
		attendees: [host, { email: PERSON }],
	};
	const world = async () => {
		const { google, token, writer, ...others } = await signedIn();
		const answer = (event: GoogleEvent, sentBefore = false) => {
			const attendees = [{ email: PERSON, responseStatus: "accepted" }];
			return writer.save(token, {
				at: { calendarId: PERSON, eventId: "", recurrenceId: "" },
				was: "",
				icalData: toICalendar({ ...event, attendees }, PERSON).icalData,
				sentBefore,
			});
		};
		return { google, answer, ...others };
	};

	it("changes the person's own line in the event that Google hides", async () => {
		const { google, answer, mails } = await world();
		await google.addEvent(HOME, invited as object, { hidden: true });
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });

		await assert.rejects(answer(invited), AnswerLostError);

		const { attendees } = saved(await answer(invited, true));
		assert.deepEqual(
			attendees?.map((guest) => guest.responseStatus),
			["accepted", "accepted"],
		);
		assert.deepEqual(await mails(), [`Answer ${host.email}`]);
	});

	it("is refused when Google hasn't got it, or not for this person", async () => {
		const { google, answer, writes } = await world();
		assert.match(refusal(await answer(invited)), /doesn't have this/);
		const others: object = { ...invited, attendees: [host] };
		await google.addEvent(HOME, others);
		assert.match(refusal(await answer(invited)), /guest list/);
		assert.deepEqual(await writes(), []);
	});
});

describe("a delete", () => {
	it("goes in once, and tells the guests once", async () => {
		const { google, add, remove, mails, writes } = await signedIn();
		const seen = await add({ ...LUNCH, attendees: [{ email: GUEST }] });
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });

		await assert.rejects(remove(seen), AnswerLostError);

		assert.deepEqual(await remove(seen, true), { kind: "Saved", part: null });
		assert.deepEqual(await writes(), ["PATCH"]);
		assert.deepEqual(await mails(), [`Cancellation ${GUEST}`]);
	});

	it("takes somebody else's event out of the person's own calendar", async () => {
		const { add, read, remove, mails } = await signedIn();
		const seen = await add({
			...LUNCH,
			organizer: { email: GUEST },
			attendees: [{ email: GUEST }, { email: PERSON }],
		});

		assert.equal((await remove(seen)).kind, "Saved");
		assert.equal((await read(seen.at.eventId)).state, "Cancelled");
		assert.deepEqual(await mails(), [`Answer ${GUEST}`]);
	});
});

describe("an answer of Google that isn't a yes", () => {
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
			refusal(await save(team, { summary: "Mine" })),
			"You can still look at this calendar, but not change it.",
		);

		const home = await add(LUNCH);
		const { end } = home.original as GoogleEvent;
		const late = { start: { ...end, dateTime: "2026-03-10T15:00:00+01:00" } };
		assert.equal(
			refusal(await save(home, late)),
			"Google said: The specified time range is empty.",
		);
	});

	it("leaves the change to another try when Google did nothing", async () => {
		const { google, add, save } = await signedIn();
		const seen = await add(LUNCH);
		for (const answer of [
			{ status: 403, reason: "rateLimitExceeded" },
			{ status: 403, reason: "insufficientPermissions" },
			{ status: 429, reason: "rateLimitExceeded" },
		]) {
			await google.failNext({ method: "PATCH", with: answer });
			await assert.rejects(save(seen, { summary: "Mine" }), (error) => {
				assert.ok(error instanceof GoogleError);
				assert.equal(error.status, answer.status);
				return true;
			});
		}
		saved(await save(seen, { summary: "Mine" }));
		await google.endSignIn(PERSON);
		await assert.rejects(
			save(seen, { summary: "Again" }),
			AccessTokenRefusedError,
		);
	});

	it("counts as lost when Google may have done it", async (t) => {
		const { google, add, save } = await signedIn();
		const seen = await add(LUNCH);
		const unavailable = { status: 503, reason: "backendError" };
		await google.failNext({ method: "PATCH", with: unavailable });
		await assert.rejects(save(seen, { summary: "Mine" }), AnswerLostError);

		// The page of a server on the way.
		const { fetch } = globalThis;
		for (const status of [400, 403, 404, 412, 502]) {
			const page = { status, headers: { "content-type": "text/html" } };
			t.mock.method(
				globalThis,
				"fetch",
				async (...[url, request]: Parameters<typeof fetch>) =>
					request?.method === "PATCH"
						? new Response("<html>", page)
						: fetch(url, request),
			);
			await assert.rejects(save(seen, { summary: "Mine" }), AnswerLostError);
		}
	});
});
