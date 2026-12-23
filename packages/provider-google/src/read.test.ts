import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { expandCalendar, parseCalendar } from "@remit/calendar-service";
import {
	type EventFields,
	type RunningFakeGoogle,
	startFakeGoogle,
} from "@remit/fake-google";
import type {
	RemoteChange,
	RemotePart,
	UnreadablePart,
} from "@remit/mail-oauth-service";
import { type GoogleRequest, googleCaller } from "./call.js";
import { googleCalendarReader } from "./read.js";

const PERSON = "ada@example.com";
const HOME = { account: PERSON };
const AUCKLAND = "Pacific/Auckland";
const AMSTERDAM = "Europe/Amsterdam";

const NOON = {
	start: { dateTime: "2026-03-02T12:00:00Z" },
	end: { dateTime: "2026-03-02T13:00:00Z" },
};
const WEEKLY: EventFields = {
	summary: "Weekly",
	start: { dateTime: "2026-03-23T09:00:00", timeZone: AMSTERDAM },
	end: { dateTime: "2026-03-23T10:00:00", timeZone: AMSTERDAM },
	recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
};
const DAYS: EventFields = {
	summary: "Days",
	start: { date: "2026-06-01" },
	end: { date: "2026-06-02" },
	recurrence: ["RRULE:FREQ=DAILY;COUNT=5"],
};
/** Google takes this name of a zone, and remit can't tell which zone it is. */
const UNKNOWN_ZONE: EventFields = {
	...WEEKLY,
	start: { dateTime: "2026-03-23T09:00:00", timeZone: "BST" },
	end: { dateTime: "2026-03-23T10:00:00", timeZone: "BST" },
};
/** One date of a series that somebody else has. */
const THEIRS: EventFields = {
	...NOON,
	recurringEventId: "theirs",
	originalStartTime: { dateTime: "2026-03-02T12:00:00Z" },
	iCalUID: "theirs@example.org",
	organizer: { email: "host@example.org" },
	attendees: [{ email: PERSON }],
};

/** Signs the person in at the stand-in, which agrees to everything. */
const tokenOf = async (google: RunningFakeGoogle): Promise<string> => {
	const client = {
		client_id: google.client.id,
		redirect_uri: "https://remit.example/callback",
	};
	const page = await fetch(
		`${google.origin}/o/oauth2/v2/auth?${new URLSearchParams({
			...client,
			response_type: "code",
			access_type: "offline",
			scope: ["calendarlist.readonly", "events"]
				.map((name) => `https://www.googleapis.com/auth/calendar.${name}`)
				.join(" "),
			state: "signed",
		})}`,
		{ redirect: "manual" },
	);
	const back = new URL(page.headers.get("location") ?? "");
	const answer = await fetch(`${google.origin}/token`, {
		method: "POST",
		body: new URLSearchParams({
			...client,
			client_secret: google.client.secret,
			grant_type: "authorization_code",
			code: back.searchParams.get("code") ?? "",
		}),
	});
	const { access_token } = (await answer.json()) as { access_token: string };
	return access_token;
};

/** A person at the stand-in, and what remit reads there. */
const signedIn = async (timeZone?: string) => {
	const google = await startFakeGoogle();
	after(() => google.close());
	await google.addAccount({ email: PERSON, timeZone });
	const token = await tokenOf(google);
	const reader = googleCalendarReader(
		googleCaller(`${google.origin}/calendar/v3`),
	);
	const changesOf = async (cursor: string, calendarId = PERSON) => {
		const changes: RemoteChange[] = [];
		for await (const change of reader.readChanges(token, calendarId, cursor)) {
			changes.push(change);
		}
		return changes;
	};
	return {
		google,
		token,
		reader,
		changesOf,
		/** Reads to the end, and gives the parts and the new cursor. */
		read: async (cursor = "") => {
			const changes = await changesOf(cursor);
			const last = changes.pop();
			assert.ok(last?.kind === "Done", JSON.stringify(last));
			const parts = changes.map((change) => {
				assert.ok(change.kind === "Part");
				return change.part;
			});
			return { parts, cursor: last.cursor };
		},
		partAt: (eventId: string, recurrenceId = "") =>
			reader.readPart(token, { calendarId: PERSON, eventId, recurrenceId }),
		invitation: (icalUid: string, recurrenceId = "") =>
			reader.findInvitation(token, icalUid, recurrenceId),
	};
};

const readable = (part?: RemotePart | UnreadablePart | null): RemotePart => {
	assert.ok(part && part.state !== "Unreadable", JSON.stringify(part));
	return part;
};

const summaryOf = (part: RemotePart | UnreadablePart): string | undefined =>
	readable(part).icalData.match(/^SUMMARY:(.*)\r$/m)?.[1];

const listed = (parts: (RemotePart | UnreadablePart)[]) =>
	parts.map(({ at, state }) => [at.eventId, at.recurrenceId, state]);

/** The dates of a series, by the ids under which the calendar store keeps them. */
const storedDates = async (part: RemotePart, timeZone: string) => {
	const parsed = await parseCalendar(part.icalData);
	assert.ok(parsed.ok);
	return expandCalendar(parsed.value, timeZone).occurrences.map(
		({ recurrenceId }) => recurrenceId,
	);
};

describe("the list of calendars", () => {
	it("has every calendar whose events the person sees, on every page", async () => {
		const { google, token, reader } = await signedIn(AMSTERDAM);
		for (let index = 0; index < 99; index += 1) {
			await google.addCalendar(PERSON, { id: `team${index}@example.com` });
		}
		await google.addCalendar(PERSON, {
			id: "family@example.com",
			summary: "Family of Ada",
			summaryOverride: "Family",
			timeZone: AUCKLAND,
			accessRole: "reader",
			backgroundColor: "#0088aa",
		});
		await google.addCalendar(PERSON, {
			id: "shared@example.com",
			accessRole: "writerWithoutPrivateAccess",
		});
		await google.addCalendar(PERSON, {
			id: "busy@example.com",
			accessRole: "freeBusyReader",
		});
		await google.addCalendar(PERSON, { id: "off@example.com", hidden: true });

		const calendars = await reader.listCalendars(token);

		assert.equal(calendars.length, 102);
		assert.deepEqual(calendars[0], {
			calendarId: PERSON,
			name: PERSON,
			color: "",
			timezone: AMSTERDAM,
			readOnly: false,
			selected: true,
		});
		assert.deepEqual(calendars[100], {
			calendarId: "family@example.com",
			name: "Family",
			color: "#0088aa",
			timezone: AUCKLAND,
			readOnly: true,
			selected: false,
		});
		assert.deepEqual(
			[calendars[101]?.calendarId, calendars[101]?.readOnly],
			["shared@example.com", false],
		);
	});
});

describe("reading changes", () => {
	it("reads every page, and then only what changed since", async () => {
		const { google, read } = await signedIn();
		for (let index = 0; index < 251; index += 1) {
			await google.addEvent(HOME, { id: `event${index}`, ...NOON });
		}

		const first = await read();
		assert.equal(first.parts.length, 251);
		assert.deepEqual((await read(first.cursor)).parts, []);

		await google.changeEvent(HOME, "event7", { summary: "Changed" });
		await google.deleteEvent(HOME, "event250");
		const second = await read(first.cursor);
		assert.deepEqual(listed(second.parts), [
			["event7", "", "Present"],
			["event250", "", "Cancelled"],
		]);
		// A job that stopped halfway asks again with its old cursor.
		assert.deepEqual((await read(first.cursor)).parts, second.parts);
		assert.deepEqual((await read(second.cursor)).parts, []);

		// Google wants the same parameters with every cursor.
		const parameters = (await google.requests())
			.filter(({ path }) => path.includes("/events?"))
			.flatMap(({ path }) => [
				...new URL(path, google.origin).searchParams.keys(),
			]);
		assert.deepEqual(new Set(parameters), new Set(["pageToken", "syncToken"]));
	});

	it("gives the version, and the id of remit's last write", async () => {
		const { google, read } = await signedIn();
		const event = await google.addEvent(HOME, {
			id: "written",
			extendedProperties: { private: { remitWriteId: "a-write" } },
			...NOON,
		});

		const [part] = (await read()).parts;

		const { version, writtenBy, original } = readable(part);
		assert.deepEqual([version, writtenBy], [event.etag, "a-write"]);
		assert.deepEqual(original, event);
	});

	it("says that a cursor expired, and reads the calendar again", async () => {
		const { google, changesOf, read } = await signedIn();
		await google.addEvent(HOME, { id: "event", ...NOON });
		const { cursor } = await read();
		await google.expireCursors(HOME);

		assert.deepEqual(await changesOf(cursor), [{ kind: "CursorExpired" }]);
		assert.equal((await read()).parts.length, 1);
	});

	it("gives no cursor when a page fails, so the next read brings all of it", async () => {
		const { google, token, reader, read } = await signedIn();
		const { cursor } = await read();
		for (let index = 0; index < 251; index += 1) {
			await google.addEvent(HOME, { id: `event${index}`, ...NOON });
		}
		const seen: string[] = [];
		await assert.rejects(async () => {
			for await (const { kind } of reader.readChanges(token, PERSON, cursor)) {
				if (seen.push(kind) === 1) {
					await google.failNext({
						with: { status: 403, reason: "rateLimitExceeded" },
					});
				}
			}
		}, /answered 403 rateLimitExceeded/);
		assert.deepEqual([seen.length, new Set(seen)], [250, new Set(["Part"])]);
		assert.equal((await read(cursor)).parts.length, 251);
	});

	it("throws at a calendar that is gone, without its id", async () => {
		const { google, changesOf } = await signedIn();
		await google.addCalendar(PERSON, { id: "team@example.com" });
		await google.removeCalendar(PERSON, "team@example.com");

		await assert.rejects(changesOf("", "team@example.com"), {
			name: "Error",
			message: "Google answered 404 notFound: Not Found",
			status: 404,
		});
	});
});

describe("the dates of a series", () => {
	it("gives each date its own part, under the id that the store has for it", async () => {
		const { google, read } = await signedIn();
		await google.addEvent(HOME, { id: "series", ...WEEKLY });
		await google.changeEvent(HOME, "series_20260330T070000Z", {
			summary: "Special",
			start: { dateTime: "2026-03-31T15:00:00Z" },
			end: { dateTime: "2026-03-31T16:00:00Z" },
		});
		await google.deleteEvent(HOME, "series_20260406T070000Z");

		const { parts } = await read();

		assert.deepEqual(listed(parts), [
			["series", "", "Present"],
			["series", "2026-03-30T07:00:00Z", "Present"],
			["series", "2026-04-06T07:00:00Z", "Cancelled"],
		]);
		const [series, special, cancelled] = parts.map(readable);
		assert.ok(series && special && cancelled);
		assert.equal(summaryOf(special), "Special");
		assert.match(cancelled.icalData, /^RECURRENCE-ID;TZID=Europe\/Amsterdam:/m);
		assert.deepEqual(await storedDates(series, "UTC"), [
			"2026-03-23T08:00:00Z",
			"2026-03-30T07:00:00Z",
			"2026-04-06T07:00:00Z",
			"2026-04-13T07:00:00Z",
		]);
	});

	it("finds the series of a date when only the date changed", async () => {
		const { google, read } = await signedIn();
		await google.addEvent(HOME, { id: "series", ...WEEKLY });
		const { cursor } = await read();
		await google.deleteEvent(HOME, "series_20260330T070000Z");
		await google.changeEvent(HOME, "series_20260406T070000Z", {
			location: "Upstairs",
		});

		assert.deepEqual(listed((await read(cursor)).parts), [
			["series", "", "Present"],
			["series", "2026-03-30T07:00:00Z", "Cancelled"],
			["series", "2026-04-06T07:00:00Z", "Present"],
		]);
	});

	it("brings a series that Google hides along with the date the person answered", async () => {
		const { google, read } = await signedIn();
		const invited = { ...WEEKLY, attendees: [{ email: PERSON }] };
		await google.addEvent(HOME, { id: "series", ...invited }, { hidden: true });
		const { cursor } = await read();
		await google.changeEvent(HOME, "series_20260330T070000Z", {
			attendees: [{ email: PERSON, responseStatus: "accepted" }],
		});

		for (const from of ["", cursor]) {
			assert.deepEqual(listed((await read(from)).parts), [
				["series", "", "Present"],
				["series", "2026-03-30T07:00:00Z", "Present"],
			]);
		}
	});

	for (const timeZone of [AUCKLAND, "America/Los_Angeles", "UTC"]) {
		it(`counts all-day dates from midnight in ${timeZone}`, async () => {
			const { google, read, partAt } = await signedIn(timeZone);
			await google.addEvent(HOME, { id: "days", ...DAYS });
			await google.changeEvent(HOME, "days_20260603", { summary: "Special" });

			const [series, special] = (await read()).parts;

			const dates = await storedDates(readable(series), timeZone);
			assert.equal(special?.at.recurrenceId, dates[2]);
			assert.deepEqual(await partAt("days", dates[2]), special);
			// Nobody changed this one yet, so no list has it.
			const last = readable(await partAt("days", dates[4]));
			assert.equal(last.at.recurrenceId, dates[4]);
			assert.match(last.icalData, /^DTSTART;VALUE=DATE:20260605\r$/m);
		});
	}
});

describe("a date of somebody else's series", () => {
	it("is an event of its own, also beside another one with the same UID", async () => {
		const { google, read, partAt } = await signedIn();
		await google.addEvent(HOME, THEIRS);
		await google.addEvent(HOME, {
			...THEIRS,
			originalStartTime: { dateTime: "2026-03-09T12:00:00Z" },
		});

		const { parts, cursor } = await read();
		assert.deepEqual(listed(parts), [
			["theirs_20260302T120000Z", "", "Present"],
			["theirs_20260309T120000Z", "", "Present"],
		]);
		assert.doesNotMatch(readable(parts[0]).icalData, /^RECURRENCE-ID/m);
		assert.deepEqual(await partAt("theirs_20260302T120000Z"), parts[0]);

		await google.deleteEvent(HOME, "theirs_20260302T120000Z");
		assert.deepEqual(listed((await read(cursor)).parts), [
			["theirs_20260302T120000Z", "", "Cancelled"],
		]);
	});

	it("stays when its series is deleted", async () => {
		const { google, read } = await signedIn();
		await google.addEvent(HOME, { id: "theirs", ...WEEKLY });
		await google.addEvent(HOME, THEIRS);
		const { cursor } = await read();

		await google.deleteEvent(HOME, "theirs");
		await google.changeEvent(HOME, "theirs_20260302T120000Z", {
			location: "Upstairs",
		});

		assert.deepEqual(listed((await read(cursor)).parts), [
			["theirs", "", "Cancelled"],
			["theirs_20260302T120000Z", "", "Present"],
		]);
	});

	it("is a date of the series once that comes too, and comes after it", async () => {
		const { google, read } = await signedIn();
		await google.addEvent(HOME, THEIRS);
		const { cursor } = await read();
		await google.addEvent(HOME, { id: "theirs", ...WEEKLY });

		// Only a read of the whole calendar has the date as well.
		assert.deepEqual(listed((await read(cursor)).parts), [
			["theirs", "", "Present"],
		]);
		assert.deepEqual(listed((await read()).parts), [
			["theirs", "", "Present"],
			["theirs", "2026-03-02T12:00:00Z", "Present"],
		]);
	});
});

describe("an event that can't be translated", () => {
	it("is reported, and the rest and the cursor still come", async () => {
		const { google, read, partAt } = await signedIn();
		await google.addEvent(HOME, { id: "strange", ...UNKNOWN_ZONE });
		await google.addEvent(HOME, { id: "event", ...NOON });

		const { parts, cursor } = await read();

		const [strange, event] = parts;
		assert.deepEqual(strange, {
			at: { calendarId: PERSON, eventId: "strange", recurrenceId: "" },
			state: "Unreadable",
			reason: 'Error: no such time zone for dtstart: "BST"',
		});
		assert.equal(readable(event).at.eventId, "event");
		assert.deepEqual(await partAt("strange"), strange);

		// A date of it is there too, so it never counts as deleted.
		const date = await partAt("strange", "2026-03-23T03:00:00Z");
		assert.equal(date?.state, "Unreadable");

		await google.deleteEvent(HOME, "strange");
		assert.deepEqual(listed((await read(cursor)).parts), [
			["strange", "", "Cancelled"],
		]);
		assert.equal((await partAt("strange"))?.state, "Cancelled");
	});
});

describe("reading one part", () => {
	it("gives a date that nobody changed yet, a cancelled one, and null for none", async () => {
		const { google, partAt } = await signedIn();
		await google.addEvent(HOME, { id: "series", ...WEEKLY });
		await google.deleteEvent(HOME, "series_20260406T070000Z");

		const date = readable(await partAt("series", "2026-03-30T07:00:00Z"));
		assert.deepEqual(listed([date]), [
			["series", "2026-03-30T07:00:00Z", "Present"],
		]);
		assert.equal(summaryOf(date), "Weekly");
		// A write goes to this event of Google's, and not to the series.
		assert.partialDeepStrictEqual(date.original, {
			id: "series_20260330T070000Z",
			etag: date.version,
		});
		const cancelled = await partAt("series", "2026-04-06T07:00:00Z");
		assert.equal(cancelled?.state, "Cancelled");
		assert.equal(await partAt("series", "2026-04-07T07:00:00Z"), null);
		assert.equal(await partAt("nothing"), null);
		assert.equal(await partAt("nothing", "2026-04-07T07:00:00Z"), null);
	});

	it("finds a date in the hour that comes twice, whichever Google took", async () => {
		const zone = { timeZone: AMSTERDAM };
		const series = {
			id: "nightly",
			iCalUID: "nightly@google.com",
			etag: '"1"',
			start: { dateTime: "2026-10-24T02:30:00+02:00", ...zone },
			end: { dateTime: "2026-10-24T02:45:00+02:00", ...zone },
			recurrence: ["RRULE:FREQ=DAILY;COUNT=3"],
		};
		// The stand-in picks the same one as remit, so these are made up.
		let slot = "";
		const { readPart } = googleCalendarReader(
			async <T>(_token: string, { path, query }: GoogleRequest) => {
				if (path.at(-1) !== "instances") return series as T;
				const date = {
					...series,
					id: "nightly_date",
					recurrence: undefined,
					recurringEventId: "nightly",
					originalStartTime: { dateTime: slot, ...zone },
				};
				return {
					items: query?.originalStart === slot ? [date] : [],
					...zone,
				} as T;
			},
		);
		const at = { calendarId: PERSON, eventId: "nightly" };
		const whole = await readPart("", { ...at, recurrenceId: "" });
		const [, recurrenceId = ""] = await storedDates(readable(whole), "UTC");

		for (slot of ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"]) {
			const date = readable(await readPart("", { ...at, recurrenceId }));
			assert.equal(date.at.recurrenceId, recurrenceId);
		}
	});

	it("doesn't take a calendar that is gone for an event that is gone", async () => {
		const { token, reader } = await signedIn();

		await assert.rejects(
			reader.readPart(token, {
				calendarId: "gone@example.com",
				eventId: "event",
				recurrenceId: "",
			}),
			/answered 404/,
		);
	});
});

describe("an invitation", () => {
	const from = {
		iCalUID: "abc@mail.example",
		organizer: { email: "host@example.org" },
		attendees: [{ email: PERSON }],
	};

	it("is found while Google hides it, in the person's own calendar", async () => {
		const { google, read, invitation } = await signedIn();
		await google.addEvent(
			HOME,
			{ id: "invited", ...NOON, ...from },
			{ hidden: true },
		);

		assert.deepEqual((await read()).parts, []);
		const found = readable(await invitation(from.iCalUID));
		assert.deepEqual(found.at, {
			calendarId: PERSON,
			eventId: "invited",
			recurrenceId: "",
		});
		assert.match(found.icalData, /^ORGANIZER:mailto:host@example\.org\r$/m);
		assert.equal(await invitation("other@mail.example"), null);
	});

	it("is found for one date, with its series and without", async () => {
		const { google, invitation } = await signedIn();
		await google.addEvent(
			HOME,
			{ id: "series", ...WEEKLY, ...from },
			{ hidden: true },
		);
		await google.addEvent(HOME, THEIRS, { hidden: true });

		const dates = [
			await invitation(from.iCalUID, "2026-03-30T07:00:00Z"),
			await invitation("theirs@example.org", "2026-03-02T12:00:00Z"),
		].map(readable);
		assert.deepEqual(listed(dates), [
			["series", "2026-03-30T07:00:00Z", "Present"],
			["theirs_20260302T120000Z", "", "Present"],
		]);
		for (const [uid, recurrenceId] of [
			["theirs@example.org", ""],
			["theirs@example.org", "2026-03-09T12:00:00Z"],
			[from.iCalUID, "2026-03-31T07:00:00Z"],
		] as const) {
			assert.equal(await invitation(uid, recurrenceId), null);
		}
	});

	it("counts as unreadable and not as absent when its date can't be read", async () => {
		const { google, invitation } = await signedIn();
		await google.addEvent(HOME, {
			...THEIRS,
			originalStartTime: { dateTime: "2026-03-02T12:00:00Z", timeZone: "BST" },
		});

		const found = await invitation(
			"theirs@example.org",
			"2026-03-02T12:00:00Z",
		);
		assert.ok(found);
		assert.deepEqual(listed([found]), [
			["theirs_20260302T120000Z", "", "Unreadable"],
		]);
	});
});
