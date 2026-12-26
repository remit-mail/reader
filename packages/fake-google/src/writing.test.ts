import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GUEST, NOON, PERSON, signedIn, WEEKLY } from "./test-helpers.js";

const EVENTS = "/calendars/primary/events";
const HOME = { account: PERSON };
const ID = "abcde12345";
const attempt = (writeId: string) => ({
	extendedProperties: { private: { writeId } },
});

describe("a write", () => {
	it("makes an event with the caller's id, once", async () => {
		const { api } = await signedIn();
		const made = await api("POST", EVENTS, {
			id: ID,
			summary: "Lunch",
			...NOON,
		});
		assert.equal(made.status, 200);
		assert.equal(made.body.id, ID);
		assert.ok(made.body.iCalUID);
		assert.equal(made.body.organizer?.self, true);

		assert.equal((await api("POST", EVENTS, { id: ID, ...NOON })).status, 409);
		await api("DELETE", `${EVENTS}/${ID}`);
		assert.equal((await api("POST", EVENTS, { id: ID, ...NOON })).status, 409);
	});

	it("refuses an event that Google can't hold", async () => {
		const { api } = await signedIn();
		const { start, end } = NOON;
		const { timeZone: _, ...unzoned } = {
			...WEEKLY.start,
			dateTime: "2026-03-23T09:00:00Z",
		};
		for (const event of [
			{ id: "UPPER-CASE", start, end },
			{ start },
			{ start: end, end: start },
			{ start, end: { date: "2026-03-03" } },
			{ start: { ...start, date: "2026-03-02" }, end },
			{ start: { dateTime: "nonsense" }, end },
			{ start: { ...start, timeZone: "Mars/Base" }, end },
			{ start, end, attendees: [{ email: "nobody" }] },
			{ ...WEEKLY, recurrence: ["FREQ=WEEKLY"] },
			{ ...WEEKLY, start: unzoned },
		]) {
			const { status } = await api("POST", EVENTS, event);
			assert.equal(status, 400, JSON.stringify(event));
		}
	});

	it("goes in only on the version it names", async () => {
		const { google, api } = await signedIn();
		const event = await google.addEvent(HOME, { id: ID, ...NOON });
		const at = { "if-match": event.etag };
		const saved = await api("PATCH", `${EVENTS}/${ID}`, { summary: "A" }, at);
		assert.equal(saved.status, 200);
		assert.notEqual(saved.body.etag, event.etag);

		for (const [method, body] of [
			["PATCH", { summary: "B" }],
			["PUT", { summary: "B", ...NOON }],
			["DELETE", undefined],
		] as const) {
			const stale = await api(method, `${EVENTS}/${ID}`, body, at);
			assert.equal(stale.status, 412, method);
		}
		const now = await api("GET", `${EVENTS}/${ID}`);
		assert.deepEqual(now.body, saved.body);
	});

	it("lets one of two writes on a date of a series in", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: "series", ...WEEKLY });
		const path = `${EVENTS}/series_20260330T070000Z`;
		const at = { "if-match": (await api("GET", path)).body.etag };
		const answers = await Promise.all(
			["A", "B"].map((summary) => api("PATCH", path, { summary }, at)),
		);
		assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 412]);
	});

	it("keeps what a patch doesn't name, an attachment and a meeting too", async () => {
		const { google, api } = await signedIn();
		const attachments = [{ fileUrl: "https://files.example/plan" }];
		const conferenceData = { conferenceId: "aaa-bbbb-ccc" };
		await google.addEvent(HOME, {
			id: ID,
			description: "Old",
			attachments,
			conferenceData,
			extendedProperties: { private: { theirs: "1" } },
			...NOON,
		});
		const { body } = await api("PATCH", `${EVENTS}/${ID}`, {
			description: null,
			attachments: [],
			conferenceData: null,
			...attempt("w1"),
		});
		assert.equal(body.description, undefined);
		assert.deepEqual(body.attachments, attachments);
		assert.deepEqual(body.conferenceData, conferenceData);
		assert.deepEqual(body.extendedProperties?.private, {
			theirs: "1",
			writeId: "w1",
		});

		const put = await api("PUT", `${EVENTS}/${ID}`, {
			summary: "New",
			...NOON,
		});
		assert.equal(put.body.extendedProperties, undefined);
		assert.deepEqual(put.body.attachments, attachments);
		const cleared = await api(
			"PATCH",
			`${EVENTS}/${ID}?supportsAttachments=true&conferenceDataVersion=1`,
			{ attachments: [], conferenceData: null },
		);
		assert.deepEqual(cleared.body.attachments, []);
		assert.equal(cleared.body.conferenceData, undefined);
	});

	it("drops a private property with a long name and cuts a long value", async () => {
		const { api } = await signedIn();
		const { body } = await api("POST", EVENTS, {
			extendedProperties: {
				private: { ["k".repeat(45)]: "1", value: "v".repeat(1025) },
			},
			...NOON,
		});
		assert.deepEqual(body.extendedProperties?.private, {
			value: "v".repeat(1024),
		});
	});

	it("counts the sequence up when the time changes, never down", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: ID, ...NOON });
		const path = `${EVENTS}/${ID}`;
		const titled = await api("PATCH", path, { summary: "A" });
		assert.equal(titled.body.sequence, 0);
		const end = { dateTime: "2026-03-02T14:00:00Z" };
		assert.equal((await api("PATCH", path, { end })).body.sequence, 1);
		assert.equal((await api("PATCH", path, { sequence: 0 })).status, 400);
	});

	it("deletes once, and tells gone from never there", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: ID, ...NOON });
		const path = `${EVENTS}/${ID}`;
		assert.deepEqual(await api("DELETE", path), {
			status: 204,
			body: undefined,
		});
		assert.equal((await api("DELETE", path)).status, 410);
		assert.equal((await api("DELETE", `${EVENTS}/never`)).status, 404);
	});

	it("lets a guest answer, but not decide what the organiser decides", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, {
			id: ID,
			organizer: { email: GUEST },
			attendees: [{ email: PERSON }],
			...NOON,
		});
		const path = `${EVENTS}/${ID}`;
		const refused = await api("PATCH", path, { guestsCanModify: true });
		assert.equal(refused.status, 403);
		assert.match(JSON.stringify(refused.body), /forbiddenForNonOrganizer/);
		assert.equal((await api("PATCH", path, { summary: "Mine" })).status, 200);
	});
});

describe("a write that a test makes go wrong", () => {
	it("lands without an answer, and can be found by its id", async () => {
		const { google, api } = await signedIn();
		const event = await google.addEvent(HOME, { id: ID, ...NOON });
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });
		const write = () =>
			api(
				"PATCH",
				`${EVENTS}/${ID}?sendUpdates=all`,
				{ attendees: [{ email: GUEST }], ...attempt("w1") },
				{ "if-match": event.etag },
			);
		await assert.rejects(write());
		const now = await api("GET", `${EVENTS}/${ID}`);
		assert.equal(now.body.extendedProperties?.private?.writeId, "w1");
		assert.equal((await write()).status, 412);
		assert.equal((await google.messages()).length, 1);
		const writes = (await google.requests()).filter(
			({ method }) => method === "PATCH",
		);
		assert.deepEqual(
			writes.map(({ status }) => status),
			["LoseAnswer", 412],
		);
	});

	it("still says that it doesn't cover something", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, { id: ID, ...NOON });
		const path = `${EVENTS}/${ID}`;
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });
		const answer = { attendeesOmitted: true, attendees: [{ email: PERSON }] };
		assert.equal((await api("PATCH", path, answer)).status, 501);
		const meeting = { conferenceData: { createRequest: { requestId: "1" } } };
		const asked = `${path}?conferenceDataVersion=1`;
		assert.equal((await api("PATCH", asked, meeting)).status, 501);
		await google.changeEvent(HOME, ID, meeting);
		assert.equal((await api("PATCH", asked, { summary: "A" })).status, 200);
		assert.equal((await fetch(`${google.origin}//`)).status, 501);
		assert.equal((await api("GET", `${path}?maxAttendees=1`)).status, 501);
		await assert.rejects(google.deleteEvent(HOME, "never"), /Not Found/);
	});

	it("does nothing when the request itself gets lost, or Google refuses", async () => {
		const { google, api } = await signedIn();
		const event = await google.addEvent(HOME, { id: ID, ...NOON });
		await google.failNext({ path: ID, with: "LoseRequest" });
		await assert.rejects(api("DELETE", `${EVENTS}/${ID}`));
		await google.failNext({
			times: 2,
			with: { status: 403, reason: "rateLimitExceeded" },
		});
		for (const status of [403, 403, 200]) {
			assert.equal((await api("GET", `${EVENTS}/${ID}`)).status, status);
		}
		assert.equal((await api("GET", `${EVENTS}/${ID}`)).body.etag, event.etag);
	});
});

describe("the messages to guests", () => {
	const sent = (messages: { to: string; kind: string }[]) =>
		messages.map(({ to, kind }) => `${kind} ${to}`);

	it("go out for each write that asks for them", async () => {
		const { google, api } = await signedIn();
		const path = `${EVENTS}/${ID}?sendUpdates=all`;
		const other = "other@example.org";
		await api("POST", `${EVENTS}?sendUpdates=all`, { id: ID, ...NOON });
		await api("PATCH", path, {
			attendees: [{ email: GUEST }, { email: other }],
		});
		await api("PATCH", path, attempt("w2"));
		await api("PATCH", path, { reminders: { useDefault: false } });
		await api("PATCH", path, { attendees: [{ email: GUEST }] });
		await api("PATCH", `${EVENTS}/${ID}?sendUpdates=none`, { summary: "A" });
		await google.changeEvent(HOME, ID, { summary: "B" });
		await api("DELETE", path);
		assert.deepEqual(sent(await google.messages()), [
			`Invitation ${GUEST}`,
			`Invitation ${other}`,
			`Cancellation ${other}`,
			`Update ${GUEST}`,
			`Cancellation ${GUEST}`,
		]);
	});

	it("go only to people outside Google unless the write says all", async () => {
		const { google, api } = await signedIn();
		await google.addAccount({ email: "inside@example.com" });
		await api("POST", EVENTS, {
			attendees: [{ email: "inside@example.com" }, { email: GUEST }],
			...NOON,
		});
		assert.deepEqual(sent(await google.messages()), [`Invitation ${GUEST}`]);
	});

	it("tell the organiser of somebody else's event the answer, and nothing else", async () => {
		const { google, api } = await signedIn();
		await google.addEvent(HOME, {
			id: ID,
			organizer: { email: "host@example.org" },
			attendees: [{ email: PERSON }, { email: GUEST }],
			...NOON,
		});
		const path = `${EVENTS}/${ID}?sendUpdates=all`;
		await api("PATCH", path, { summary: "Only mine" });
		await api("PATCH", path, {
			attendees: [
				{ email: PERSON, responseStatus: "tentative" },
				{ email: GUEST },
			],
		});
		assert.deepEqual(sent(await google.messages()), [
			"Answer host@example.org",
		]);
	});
});

it("looks at a request only when it is let go", async () => {
	const { google, api } = await signedIn();
	const { id } = await google.addEvent(HOME, { summary: "Before", ...NOON });
	await google.slowDown(60_000);
	const read = api("GET", `${EVENTS}/${id}`);
	await google.changeEvent(HOME, id, { summary: "After" });
	await google.slowDown(0);
	assert.equal((await read).body.summary, "After");
});
