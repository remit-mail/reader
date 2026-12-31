/** Reading and writing an Outlook calendar, against the stand-in for Microsoft. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, describe, it, type TestContext } from "node:test";
import { type EventFacts, startFakeMicrosoft } from "@remit/fake-microsoft";
import { occurrenceOf } from "@remit/fake-microsoft/client";
import {
	AccessTokenRefusedError,
	AnswerLostError,
	connectProvider,
	type RemoteChange,
	type RemotePart,
	type RemoteSaveResult,
	type UnreadablePart,
} from "@remit/mail-oauth-service";
import { microsoftPlugin } from "./provider.js";

const PERSON = "ada@example.com";
const HOME = { account: PERSON };
const TEAM = { account: PERSON, calendar: "team" };
const GUEST = "guest@example.org";
const OTHER = "other@example.org";
const HOST = "host@example.org";
const ZONE = "W. Europe Standard Time";
const MAIN = "main";

const NINE: EventFacts = {
	subject: "Planning",
	start: { dateTime: "2026-03-02T09:00:00", timeZone: ZONE },
	end: { dateTime: "2026-03-02T10:00:00", timeZone: ZONE },
};
const DAILY: EventFacts = {
	...NINE,
	recurrence: {
		pattern: { type: "daily", interval: 1 },
		range: {
			type: "numbered",
			startDate: "2026-03-02",
			numberOfOccurrences: 4,
		},
	},
};
const DAY_2 = "2026-03-03T08:00:00Z";
const DAY_3 = "2026-03-04T08:00:00Z";
const INVITED: EventFacts = {
	...NINE,
	iCalUId: "it's@example.org",
	organizer: { emailAddress: { address: HOST } },
	attendees: [{ emailAddress: { address: PERSON } }],
	showAs: "tentative",
};

const guest = (address: string) => ({ emailAddress: { address } });
const newEventId = () => crypto.randomUUID().replaceAll("-", "");

const signedIn = async () => {
	const microsoft = await startFakeMicrosoft();
	after(() => microsoft.close());
	await microsoft.addAccount({ email: PERSON });
	const token = await microsoft.accessToken(PERSON);
	const { calendar } = connectProvider(microsoftPlugin, undefined, {
		graphApi: `${microsoft.origin}/v1.0`,
	}).provider;
	assert.ok(calendar);

	const changesOf = async (cursor = "", calendarId = MAIN) => {
		const changes: RemoteChange[] = [];
		for await (const one of calendar.readChanges(token, calendarId, cursor)) {
			changes.push(one);
		}
		return changes;
	};
	const read = async (calendarId = MAIN) => {
		const changes = await changesOf("", calendarId);
		const last = changes.pop();
		assert.ok(last?.kind === "Done", JSON.stringify(last));
		const parts = changes.map((change) => {
			assert.ok(change.kind === "Part");
			return change.part;
		});
		return { parts, cursor: last.cursor };
	};
	const partOf = async (eventId: string, recurrenceId = "") => {
		const { parts } = await read();
		const part = parts.find(
			({ at }) => at.eventId === eventId && at.recurrenceId === recurrenceId,
		);
		assert.ok(part && part.state !== "Unreadable", JSON.stringify(parts));
		return part;
	};
	const save = (
		{ at, icalData: was }: Pick<RemotePart, "at" | "icalData">,
		change: (icalData: string) => string,
		sentBefore = false,
	): Promise<RemoteSaveResult> =>
		calendar.save(token, { at, was, icalData: change(was), sentBefore });
	const create = (icalData: string, eventId: string, sentBefore = false) =>
		save(
			{ at: { calendarId: MAIN, eventId, recurrenceId: "" }, icalData: "" },
			() => icalData,
			sentBefore,
		);
	const writes = async () =>
		(await microsoft.requests()).filter(({ method }) => method !== "GET")
			.length;
	const mails = async () =>
		(await microsoft.messages()).map(({ kind, to }) => `${kind} ${to}`);
	return {
		microsoft,
		token,
		calendar,
		changesOf,
		read,
		partOf,
		save,
		create,
		writes,
		mails,
	};
};

const summaryOf = (part: RemotePart | UnreadablePart): string =>
	part.state === "Unreadable"
		? part.state
		: (/^SUMMARY:(.*)\r$/m.exec(part.icalData)?.[1] ?? part.state);

/** Each part as its date and its title. */
const listOf = (parts: (RemotePart | UnreadablePart)[]): string[] =>
	parts.map((part) =>
		`${part.at.recurrenceId.slice(0, 10)} ${summaryOf(part)}`.trim(),
	);

const titled =
	(title: string) =>
	(icalData: string): string =>
		icalData.replace(/^SUMMARY:.*\r$/m, `SUMMARY:${title}\r`);

const withLine =
	(...lines: string[]) =>
	(icalData: string): string =>
		icalData.replace("END:VEVENT", [...lines, "END:VEVENT"].join("\r\n"));

const refusal = (result: RemoteSaveResult): string => {
	assert.equal(result.kind, "Refused", JSON.stringify(result));
	return (result as { reason: string }).reason;
};

const saved = (result: RemoteSaveResult): RemotePart | null => {
	assert.equal(result.kind, "Saved", JSON.stringify(result));
	return (result as { part: RemotePart | null }).part;
};

const NEW = [
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"PRODID:-//Example//Test//EN",
	"BEGIN:VEVENT",
	"UID:new@example.com",
	"DTSTAMP:20260101T000000Z",
	"DTSTART;TZID=Europe/Amsterdam:20260302T090000",
	"DTEND;TZID=Europe/Amsterdam:20260302T100000",
	"SUMMARY:Lunch",
	`ATTENDEE:mailto:${GUEST}`,
	"END:VEVENT",
	"END:VCALENDAR",
	"",
].join("\r\n");

/** Runs something right before the first request of a kind goes out. */
const before = (
	t: TestContext,
	isIt: (url: string, method: string) => boolean,
	run: () => Promise<unknown>,
) => {
	const { fetch } = globalThis;
	let isDone = false;
	t.mock.method(
		globalThis,
		"fetch",
		async (...asked: Parameters<typeof fetch>) => {
			if (!isDone && isIt(String(asked[0]), asked[1]?.method ?? "GET")) {
				isDone = true;
				await run();
			}
			return fetch(...asked);
		},
	);
};

describe("the calendars of a person", () => {
	it("are listed, and the main one always has the same id", async () => {
		const { microsoft, calendar, token } = await signedIn();
		await microsoft.addCalendar(PERSON, {
			id: "team",
			name: "Team",
			owner: HOST,
			canEdit: false,
			hexColor: "#ff0000",
		});

		const shared = { timezone: "", selected: true };
		assert.deepEqual(await calendar.listCalendars(token), [
			{
				calendarId: MAIN,
				address: PERSON,
				name: "Calendar",
				color: "",
				readOnly: false,
				...shared,
			},
			{
				calendarId: "team",
				address: HOST,
				name: "Team",
				color: "#ff0000",
				readOnly: true,
				...shared,
			},
		]);
		assert.equal(calendar.takesInvitations(MAIN, "alias@example.com"), true);
		assert.equal(calendar.takesInvitations("team", PERSON), false);
	});

	it("aren't given for a token that Microsoft doesn't take", async () => {
		const { calendar } = await signedIn();
		await assert.rejects(
			calendar.listCalendars("wrong"),
			AccessTokenRefusedError,
		);
	});
});

describe("a read of a calendar", () => {
	it("has every event, and every date that differs from its series", async () => {
		const { microsoft, read } = await signedIn();
		for (let count = 0; count < 101; count += 1) {
			await microsoft.addEvent(HOME, { ...NINE, subject: `Event ${count}` });
		}
		const { id } = await microsoft.addEvent(HOME, DAILY);
		await microsoft.deleteEvent(HOME, occurrenceOf(id, "2026-03-03"));
		await microsoft.changeEvent(HOME, occurrenceOf(id, "2026-03-04"), {
			subject: "Later",
			start: { dateTime: "2026-03-04T15:00:00", timeZone: ZONE },
			end: { dateTime: "2026-03-04T16:00:00", timeZone: ZONE },
		});

		const { parts } = await read();

		assert.equal(parts.length, 104);
		assert.deepEqual(listOf(parts.slice(-3)), [
			"Planning",
			"2026-03-04 Later",
			"2026-03-03 Cancelled",
		]);
		assert.deepEqual(
			parts.slice(-3).map(({ at }) => at.recurrenceId),
			["", DAY_3, DAY_2],
		);
	});

	it("keeps the day of a series of whole days", async () => {
		const { microsoft, read } = await signedIn();
		const midnight = (day: string) => ({
			dateTime: `${day}T00:00:00`,
			timeZone: ZONE,
		});
		await microsoft.wholeDaysInTheirZone(true);
		const { id } = await microsoft.addEvent(HOME, {
			...DAILY,
			isAllDay: true,
			start: midnight("2026-03-02"),
			end: midnight("2026-03-03"),
		});
		await microsoft.deleteEvent(HOME, occurrenceOf(id, "2026-03-03"));
		await microsoft.changeEvent(HOME, occurrenceOf(id, "2026-03-04"), {
			subject: "Later",
		});

		const { parts } = await read();

		assert.deepEqual(
			parts.map(({ at }) => at.recurrenceId),
			["", "2026-03-04T00:00:00Z", "2026-03-03T00:00:00Z"],
		);
	});

	it("says of an event that can't be read that it is there", async () => {
		const { microsoft, read } = await signedIn();
		await microsoft.addEvent(HOME, {
			...DAILY,
			start: { ...DAILY.start, timeZone: "tzone://Microsoft/Custom" } as never,
		});
		assert.deepEqual(listOf((await read()).parts), ["Unreadable"]);
	});

	it("fails as a whole when one page fails", async (t) => {
		const { microsoft, changesOf } = await signedIn();
		for (let count = 0; count < 101; count += 1) {
			await microsoft.addEvent(HOME, NINE);
		}
		before(
			t,
			(url) => url.includes("skip=100"),
			() =>
				microsoft.failNext({
					with: { status: 503, reason: "ErrorServerBusy" },
				}),
		);
		await assert.rejects(changesOf(), /503/);
	});

	it("has every event also when another one goes away between two pages", async (t) => {
		const { microsoft, read } = await signedIn();
		const first = await microsoft.addEvent(HOME, NINE);
		for (let count = 0; count < 101; count += 1) {
			await microsoft.addEvent(HOME, NINE);
		}
		before(
			t,
			(url) => url.includes("skip=100"),
			() => microsoft.deleteEvent(HOME, first.id),
		);

		const ids = (await read()).parts.map(({ at }) => at.eventId);

		for (const { id } of await microsoft.events(HOME)) {
			assert.ok(ids.includes(id));
		}
	});

	it("asks one thing while nothing changed, and reads all again after an hour", async () => {
		const { microsoft, read, changesOf } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, DAILY);
		const { cursor } = await read();
		const asked = (await microsoft.requests()).length;

		assert.deepEqual(await changesOf(cursor), [{ kind: "Done", cursor }]);
		assert.equal((await microsoft.requests()).length, asked + 1);

		await microsoft.deleteEvent(HOME, occurrenceOf(id, "2026-03-03"));
		assert.deepEqual(await changesOf(cursor), [{ kind: "CursorExpired" }]);

		const { cursor: next } = await read();
		await microsoft.deleteEvent(HOME, id);
		assert.deepEqual(await changesOf(next), [{ kind: "CursorExpired" }]);

		const { cursor: last } = await read();
		const { seen, readAt } = JSON.parse(last);
		const old = JSON.stringify({ seen, readAt: readAt - 3_600_000 });
		assert.deepEqual(await changesOf(old), [{ kind: "CursorExpired" }]);
	});

	it("shows a change that came during it in the next one", async (t) => {
		const { microsoft, read, changesOf } = await signedIn();
		await microsoft.addEvent(HOME, NINE);
		before(
			t,
			(url) => url.includes("top=100"),
			() => microsoft.addEvent(HOME, NINE),
		);
		const { cursor } = await read();
		assert.deepEqual(await changesOf(cursor), [{ kind: "CursorExpired" }]);
	});
});

describe("a new event", () => {
	it("goes to Microsoft once, and is found by Remit's id", async () => {
		const { create, read, writes, mails, partOf } = await signedIn();
		const id = newEventId();

		const part = saved(await create(NEW, id));

		assert.equal(part?.at.eventId, id);
		assert.deepEqual(
			(await read()).parts.map(({ at }) => at.eventId),
			[id],
		);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
		assert.match(
			(await partOf(id)).icalData,
			/DTSTART;TZID=Europe\/Berlin:20260302T090000/,
		);
		assert.deepEqual(saved(await create(NEW, id, true))?.at.eventId, id);
		assert.equal(await writes(), 1);
	});

	for (const lost of ["LoseAnswer", "LoseRequest"] as const) {
		it(`is only looked for after a ${lost}`, async () => {
			const { microsoft, create, writes } = await signedIn();
			const id = newEventId();
			await microsoft.failNext({ method: "POST", with: lost });
			await assert.rejects(create(NEW, id), AnswerLostError);

			const again = await create(NEW, id, true);

			if (lost === "LoseAnswer") assert.equal(saved(again)?.at.eventId, id);
			else assert.match(refusal(again), /can still arrive/);
			assert.equal(await writes(), 1);
		});
	}

	it("that Microsoft took is lost, not refused, when the look after it fails", async () => {
		const { microsoft, create } = await signedIn();
		await microsoft.failNext({
			method: "GET",
			path: "/events/",
			with: { status: 429, reason: "ApplicationThrottled" },
		});
		await assert.rejects(create(NEW, newEventId()), AnswerLostError);
	});

	it("keeps Remit's id when somebody copies it in Outlook", async () => {
		const { microsoft, create, read, save, partOf } = await signedIn();
		const id = newEventId();
		await create(NEW, id);
		const [original] = await microsoft.events(HOME);
		assert.ok(original);
		const { transactionId } = original;
		const copy = await microsoft.addEvent(HOME, {
			...NINE,
			transactionId,
		});

		assert.deepEqual(
			(await read()).parts.map(({ at, ...part }) => [
				at.eventId,
				summaryOf({ at, ...part } as RemotePart),
			]),
			[
				[id, "Lunch"],
				[copy.id, "Planning"],
			],
		);
		saved(await save(await partOf(id), titled("Dinner")));
		assert.deepEqual(
			(await microsoft.events(HOME)).map(({ subject }) => subject),
			["Dinner", "Planning"],
		);
	});

	it("only counts as gone when the whole list is without it", async () => {
		const { microsoft, create, save, partOf } = await signedIn();
		const id = newEventId();
		await create(NEW, id);
		const part = await partOf(id);
		const listFails = (status: number) =>
			microsoft.failNext({
				method: "GET",
				path: "/events",
				with: { status, reason: "ErrorServerBusy" },
			});

		await listFails(429);
		assert.match(refusal(await save(part, () => "")), /too many requests/);
		await listFails(503);
		await assert.rejects(
			save(part, () => ""),
			/503/,
		);
		await listFails(429);
		await assert.rejects(create(NEW, id, true), /429/);
		assert.equal((await microsoft.events(HOME)).length, 1);

		assert.equal(saved(await save(part, () => "")), null);
		assert.deepEqual(await microsoft.events(HOME), []);
	});

	it("is refused with a reason when Microsoft can't hold it", async () => {
		const { create, writes } = await signedIn();
		for (const [line, reason] of [
			["RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15", /several days of the month/],
			[
				"RRULE:FREQ=DAILY\r\nEXDATE;TZID=Europe/Amsterdam:20260303T090000",
				/leave dates out/,
			],
		] as const) {
			const result = await create(withLine(line)(NEW), newEventId());
			assert.match(refusal(result), reason);
		}
		assert.equal(await writes(), 0);
	});
});

describe("a change of an event", () => {
	it("sends only what the person changed", async () => {
		const { microsoft, save, partOf, mails } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, {
			...DAILY,
			location: { displayName: "Room 1" },
			attendees: [guest(GUEST)],
		});
		const part = await partOf(id);
		await microsoft.changeEvent(HOME, id, {
			location: { displayName: "Room 2" },
			attendees: [
				{ ...guest(GUEST), status: { response: "accepted" } },
				guest(OTHER),
			],
		});

		saved(
			await save(part, (was) =>
				withLine(
					"ATTENDEE:mailto:new@example.org",
					"DESCRIPTION:Notes",
				)(titled("Retro")(was)),
			),
		);

		const event = await microsoft.event(HOME, id);
		assert.deepEqual(
			[event.subject, event.location?.displayName],
			["Retro", "Room 2"],
		);
		assert.deepEqual(
			event.attendees?.map(
				({ emailAddress, status }) =>
					`${emailAddress.address} ${status?.response}`,
			),
			[`${GUEST} accepted`, `${OTHER} none`, "new@example.org none"],
		);
		assert.ok((await mails()).includes("Invitation new@example.org"));
	});

	it("moves, repeats and empties", async () => {
		const { microsoft, save, partOf } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, {
			...NINE,
			location: { displayName: "Room 1" },
		});
		saved(
			await save(await partOf(id), (was) =>
				withLine("RRULE:FREQ=DAILY;COUNT=2")(
					was
						.replace(/LOCATION:.*\r\n/, "")
						.replace("T090000", "T110000")
						.replace("T100000", "T120000")
						.replace("TRANSP:OPAQUE", "TRANSP:TRANSPARENT"),
				),
			),
		);

		const event = await microsoft.event(HOME, id);
		assert.deepEqual(
			[
				event.start?.dateTime.slice(0, 16),
				event.location?.displayName,
				event.showAs,
				event.recurrence?.range.numberOfOccurrences,
			],
			["2026-03-02T10:00", "", "free", 2],
		);
	});

	it("reaches one date, whether it differs already or not", async () => {
		const { microsoft, save, partOf, calendar, token, read } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, DAILY);
		const series = await partOf(id);
		const second = {
			at: { ...series.at, recurrenceId: DAY_2 },
			icalData: series.icalData.replace(/RRULE.*\r\n/, ""),
		};
		const date = (was: string) =>
			was.replaceAll("20260302T", "20260303T").replace(/RRULE.*\r\n/, "");

		saved(
			await save({ ...second, icalData: date(second.icalData) }, titled("One")),
		);
		assert.deepEqual(listOf((await read()).parts), [
			"Planning",
			"2026-03-03 One",
		]);
		saved(await save(await partOf(id, DAY_2), titled("Two")));
		const gone = await calendar.save(token, {
			at: second.at,
			was: (await partOf(id, DAY_2)).icalData,
			icalData: "",
			sentBefore: false,
		});

		assert.equal(saved(gone)?.state, "Cancelled");
		assert.equal(saved(gone)?.at.recurrenceId, DAY_2);
		assert.deepEqual(listOf((await read()).parts), [
			"Planning",
			"2026-03-03 Cancelled",
		]);
	});

	it("is refused when a date would pass the next one", async () => {
		const { microsoft, save, partOf } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, DAILY);
		await microsoft.changeEvent(HOME, occurrenceOf(id, "2026-03-03"), {
			subject: "Later",
		});
		const result = await save(await partOf(id, DAY_2), (was) =>
			was
				.replace(/(DTSTART.*)20260303T/, "$120260305T")
				.replace(/(DTEND.*)20260303T/, "$120260305T"),
		);
		assert.match(refusal(result), /past the one before or after/);
	});

	it("is refused when somebody was first, and gives their version", async () => {
		const { microsoft, save, partOf, writes } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, NINE);
		const part = await partOf(id);
		await microsoft.changeEvent(HOME, id, { subject: "Theirs" });

		const result = await save(part, titled("Mine"));

		assert.match(refusal(result), /also changed at Microsoft/);
		assert.ok(result.kind === "Refused" && result.part);
		assert.equal(summaryOf(result.part), "Theirs");
		assert.match(
			refusal(await save(part, () => "")),
			/also changed at Microsoft/,
		);
		await microsoft.deleteEvent(HOME, id);
		assert.match(refusal(await save(part, titled("Mine"))), /isn't at/);
		assert.equal(saved(await save(part, () => "")), null);
		assert.equal(await writes(), 0);
	});

	for (const [status, reason, says] of [
		[403, "ErrorAccessDenied", /doesn't let you change/],
		[429, "ApplicationThrottled", /too many requests/],
		[400, "ErrorInvalidRequest", /didn't take .*ErrorInvalidRequest/],
	] as const) {
		it(`that Microsoft refuses with ${status} did nothing`, async () => {
			const { microsoft, save, partOf } = await signedIn();
			const { id } = await microsoft.addEvent(HOME, NINE);
			const part = await partOf(id);
			await microsoft.failNext({ method: "PATCH", with: { status, reason } });
			assert.match(refusal(await save(part, titled("Mine"))), says);
		});
	}

	it("that got no answer is looked for once, and never sent again", async () => {
		const { microsoft, save, partOf, writes } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, NINE);
		const part = await partOf(id);
		await microsoft.failNext({
			method: "PATCH",
			with: { status: 503, reason: "ErrorServerBusy" },
		});
		await assert.rejects(save(part, titled("Mine")), AnswerLostError);
		await microsoft.failNext({
			path: "/events/",
			with: { status: 429, reason: "ApplicationThrottled" },
		});
		await assert.rejects(save(part, titled("Mine"), true), /429/);
		assert.match(
			refusal(await save(part, titled("Mine"), true)),
			/can still arrive/,
		);
		await microsoft.failNext({ method: "DELETE", with: "LoseRequest" });
		await assert.rejects(
			save(part, () => ""),
			AnswerLostError,
		);
		assert.match(refusal(await save(part, () => "", true)), /can still arrive/);
		assert.equal(await writes(), 2);
	});

	it("leaves the text of an online meeting alone", async () => {
		const { microsoft, save, partOf } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, {
			...NINE,
			isOnlineMeeting: true,
		});
		const result = await save(
			await partOf(id),
			withLine("DESCRIPTION:Something else"),
		);
		assert.match(refusal(result), /online meeting/);
	});

	it("calls nothing off without deleting it", async () => {
		const { microsoft, save, partOf } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, NINE);
		const result = await save(await partOf(id), (was) =>
			was.replace("STATUS:CONFIRMED", "STATUS:CANCELLED"),
		);
		assert.match(refusal(result), /Delete it instead/);
	});

	it("isn't possible in a calendar that is gone", async () => {
		const { microsoft, calendar, token, read } = await signedIn();
		await microsoft.addCalendar(PERSON, { id: "team", name: "Team" });
		await microsoft.addEvent(TEAM, NINE);
		const [part] = (await read("team")).parts;
		assert.ok(part && part.state !== "Unreadable");
		await microsoft.removeCalendar(PERSON, "team");

		const result = await calendar.save(token, {
			at: part.at,
			was: part.icalData,
			icalData: "",
			sentBefore: false,
		});
		assert.match(refusal(result), /can't open this calendar/);
	});
});

describe("an answer to an invitation", () => {
	const answering = (answer: string) => (icalData: string) =>
		icalData
			.replace(/\r\n /g, "")
			.replace(
				new RegExp(`^(ATTENDEE.*PARTSTAT=)[A-Z-]+(.*${PERSON})`, "m"),
				`$1${answer}$2`,
			);
	const asMailed = answering("NEEDS-ACTION")(
		withLine(
			`ORGANIZER:mailto:${HOST}`,
			`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${PERSON}`,
		)(NEW.replace("UID:new@example.com", "UID:it's@example.org")),
	);
	const inMail = { calendarId: MAIN, eventId: "", recurrenceId: "" };

	for (const [answer, response] of [
		["ACCEPTED", "accepted"],
		["TENTATIVE", "tentativelyAccepted"],
		["DECLINED", "declined"],
	] as const) {
		it(`is ${response}, from the calendar and from the mail`, async () => {
			const { microsoft, save, partOf, calendar, token, mails } =
				await signedIn();
			const { id } = await microsoft.addEvent(HOME, INVITED);
			const change = {
				at: inMail,
				was: "",
				icalData: answering(answer)(asMailed),
				sentBefore: false,
			};

			const part = saved(await calendar.save(token, change));

			assert.equal(part?.at.eventId, id);
			assert.match(part.icalData, new RegExp(`PARTSTAT=${answer}`));
			assert.deepEqual((await microsoft.event(HOME, id)).responseStatus, {
				response,
			});
			const other = answer === "ACCEPTED" ? "DECLINED" : "ACCEPTED";
			saved(await save(await partOf(id), answering(other)));
			assert.deepEqual(await mails(), [`Answer ${HOST}`, `Answer ${HOST}`]);
			assert.match(
				refusal(await calendar.save(token, change)),
				/also changed at Microsoft/,
			);
		});
	}

	it("tells nobody when the organizer asked for no answer", async () => {
		const { microsoft, save, partOf, mails } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, {
			...INVITED,
			responseRequested: false,
		});
		saved(await save(await partOf(id), answering("ACCEPTED")));
		assert.deepEqual(await mails(), []);
	});

	it("that is a no can take the event away, also when nobody hears of it", async () => {
		const { microsoft, save, partOf, calendar, token } = await signedIn();
		await microsoft.removeDeclined(true);
		const { id } = await microsoft.addEvent(HOME, INVITED);
		const part = await partOf(id);

		assert.equal(saved(await save(part, answering("DECLINED"))), null);
		assert.equal(saved(await save(part, answering("DECLINED"), true)), null);
		const fromMail = {
			at: inMail,
			was: "",
			icalData: answering("DECLINED")(asMailed),
		};
		assert.equal(
			saved(await calendar.save(token, { ...fromMail, sentBefore: true })),
			null,
		);
		assert.match(
			refusal(await calendar.save(token, { ...fromMail, sentBefore: false })),
			/doesn't have this invitation/,
		);
	});

	it("is for one date of a series, and can't be taken back", async () => {
		const { microsoft, save, partOf } = await signedIn();
		const { id } = await microsoft.addEvent(HOME, { ...DAILY, ...INVITED });
		const second = occurrenceOf(id, "2026-03-03");
		await microsoft.changeEvent(HOME, second, { subject: "Later" });

		saved(await save(await partOf(id, DAY_2), answering("DECLINED")));

		assert.equal(
			(await microsoft.event(HOME, id)).responseStatus?.response,
			"notResponded",
		);
		assert.match(
			(await partOf(id, DAY_2)).icalData.replace(/\r\n /g, ""),
			/PARTSTAT=DECLINED/,
		);
		assert.match(
			refusal(await save(await partOf(id, DAY_2), answering("NEEDS-ACTION"))),
			/take an answer back/,
		);
	});
});

describe("the reports of changes", () => {
	const ADDRESS = "https://remit.example/calendar-notifications/microsoft";
	const request = (signedText: string, address = ADDRESS) => ({
		requestId: "unused",
		address,
		signedText,
	});

	it("are asked for once per address, and again after two hours", async (t) => {
		const { calendar, token, microsoft } = await signedIn();
		assert.equal(calendar.reportsCover, "Account");
		await assert.rejects(
			calendar.watch(token, "", request("first")),
			/ValidationError/,
		);
		const bodies: { clientState?: string }[] = [];
		const { fetch } = globalThis;
		t.mock.method(
			globalThis,
			"fetch",
			async (...asked: Parameters<typeof fetch>) => {
				if (String(asked[0]).endsWith("/v1.0/subscriptions")) {
					bodies.push(JSON.parse(String(asked[1]?.body ?? "{}")));
				}
				return fetch(...asked);
			},
		);
		const server = createServer(({ url }, response) => {
			const read = calendar.readNotification({
				headers: new Headers(),
				query: new URL(url ?? "", ADDRESS).searchParams,
				body: "",
			});
			assert.ok(read.kind === "AddressCheck");
			response
				.writeHead(200, { "content-type": "text/plain" })
				.end(read.answer);
		}).listen(0, "127.0.0.1");
		t.after(() => server.close());
		await new Promise((resolve) => server.once("listening", resolve));
		const { port } = server.address() as { port: number };
		await microsoft.routeReports(
			"https://remit.example",
			`http://127.0.0.1:${port}`,
		);

		const first = await calendar.watch(token, "", request("first"));
		const second = await calendar.watch(token, "", request("second"));

		assert.ok(first && second);
		const hours = (second.askAgainAt - Date.now()) / 3_600_000;
		assert.ok(hours > 1.9 && hours <= 2, String(hours));
		assert.deepEqual(
			bodies.flatMap(({ clientState }) => clientState ?? []),
			["first", "second"],
		);
	});

	it("have the text of each, and something else has none of Remit's", async () => {
		const { calendar } = await signedIn();
		const read = (body: string) =>
			calendar.readNotification({
				headers: new Headers(),
				query: new URLSearchParams(),
				body,
			});
		assert.deepEqual(
			read(
				JSON.stringify({
					value: [
						{ clientState: "one", subscriptionId: "1", changeType: "created" },
						...["reauthorizationRequired", "missed", "subscriptionRemoved"].map(
							(lifecycleEvent) => ({
								clientState: "two",
								subscriptionId: "2",
								lifecycleEvent,
							}),
						),
						{},
					],
				}),
			),
			{
				kind: "Reports",
				reports: [
					{ signedText: "one", watchId: "1", isEnding: false },
					{ signedText: "two", watchId: "2", isEnding: true },
					{ signedText: "two", watchId: "2", isEnding: false },
					{ signedText: "two", watchId: "2", isEnding: false },
					{ signedText: "", watchId: undefined, isEnding: false },
				],
			},
		);
		for (const body of ["", "null", "<xml/>"]) {
			assert.deepEqual(read(body), {
				kind: "Reports",
				reports: [{ signedText: "" }],
			});
		}
	});
});
