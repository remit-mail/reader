import assert from "node:assert/strict";
import {
	after,
	afterEach,
	before,
	beforeEach,
	describe,
	it,
	mock,
} from "node:test";
import { handlers } from "@remit/backend/handlers";
import { prepareCalendarObject } from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
} from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import { AccountService, CalendarChangeState } from "@remit/domain-enums";
import { type RunningFakeGoogle, startFakeGoogle } from "@remit/fake-google";
import {
	type ListedProvider,
	RefreshTokenError,
	type RemoteWrite,
	type RemoteWriteResult,
} from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { googleProvider } from "@remit/provider-google";
import { putChange } from "../calendar-change.js";
import type { ProcessContext } from "../context.js";
import { processEvent } from "../processor.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { leaveChangeUnconfirmed } from "./send-calendar-change.js";

/**
 * A person's changes from the API to the stand-in for Google, over the real
 * store: what Google gets, whom it mails, and what remit shows after it.
 */

const OWN = "ada@example.com";
const GUEST = "guest@example.org";
const OTHER = "other@example.org";
const HOME = { account: OWN };
const AMSTERDAM = "Europe/Amsterdam";
const DAY_2 = "2026-09-02T09:00:00Z";
const DAY_3 = "2026-09-03T09:00:00Z";
const NOON = {
	start: { dateTime: "2026-09-01T09:00:00Z", timeZone: AMSTERDAM },
	end: { dateTime: "2026-09-01T10:00:00Z", timeZone: AMSTERDAM },
};
const UNKNOWN_ZONE = {
	start: { dateTime: "2026-09-01T09:00:00", timeZone: "BST" },
	end: { dateTime: "2026-09-01T10:00:00", timeZone: "BST" },
};
const DAILY = { ...NOON, recurrence: ["RRULE:FREQ=DAILY;COUNT=5"] };
const DELIVERIES = 3;

type Answer = Record<string, unknown> & { statusCode?: number };
type GoogleEvent = Awaited<ReturnType<RunningFakeGoogle["addEvent"]>>;

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let google: RunningFakeGoogle;
let calendar: CalendarCollectionItem;
let accessToken: string;
/** Around each write that leaves for the stand-in. An answer keeps it from leaving. */
let beforeWrite: (write: RemoteWrite) => Promise<RemoteWriteResult | undefined>;
let afterWrite: (result: RemoteWriteResult) => Promise<unknown>;
/** After each part that a read gets from the stand-in. */
let afterPart: () => Promise<unknown>;
/** Before each commit of a job, with what it is about to write. */
let beforeCommit: (writes: readonly CalendarWrite[]) => Promise<unknown>;
let tokens: ProcessContext["oauth"]["getAccessToken"];

before(async () => {
	store = await openStore();
});
after(() => store.close());

const nothing = async (): Promise<undefined> => undefined;

const provider = (): ListedProvider => {
	const listed = googleProvider({
		overrides: { calendarApi: `${google.origin}/calendar/v3` },
	});
	const { calendar } = listed.provider;
	assert.ok(calendar);
	const { readChanges, write } = calendar;
	calendar.readChanges = async function* (...request) {
		for await (const change of readChanges(...request)) {
			yield change;
			await afterPart();
		}
	};
	calendar.write = async (token, request) => {
		const result =
			(await beforeWrite(request)) ?? (await write(token, request));
		await afterWrite(result);
		return result;
	};
	return listed;
};

const jobContext = (): ProcessContext => {
	const { calendarStore } = w.client;
	return w.ctx({
		oauth: { getAccessToken: (request) => tokens(request) },
		client: {
			...w.client,
			providers: async () => [provider()],
			calendarStore: {
				repos: calendarStore.repos,
				commit: async (writes) => {
					await beforeCommit(writes);
					return calendarStore.commit(writes);
				},
			},
		},
	});
};

beforeEach(async () => {
	beforeWrite = nothing;
	afterWrite = nothing;
	afterPart = nothing;
	beforeCommit = nothing;
	google = await startFakeGoogle();
	await google.addAccount({ email: OWN, timeZone: AMSTERDAM });
	accessToken = await google.accessToken(OWN);
	tokens = async () => ({ accessToken, expiresAt: 0, grantedScopes: [] });
	w = await store.world();
	await w.client.account.update(w.account.accountId, {
		provider: "google",
		oauthRefreshTokenHash: await encryptRefreshToken(
			"refresh",
			w.client.secrets,
		),
		syncedServices: [AccountService.Mail, AccountService.Calendar],
	});
	const { accountConfigId, accountId } = w.account;
	await w.client.calendarStore.commit([
		{
			kind: "ConnectCalendar",
			calendar: {
				accountConfigId,
				accountId,
				remoteCalendarId: OWN,
				displayName: "Ada",
				color: "Cal2",
				timezone: AMSTERDAM,
				readOnly: false,
				subscriptionEnabled: true,
			},
		},
	]);
	calendar = await row();
	await read();
});

afterEach(() => google.close());

const row = async (): Promise<CalendarCollectionItem> => {
	const [found] = (
		await w.client.calendarCollection.listByAccountConfig(
			w.account.accountConfigId,
		)
	).filter(({ remoteCalendarId }) => remoteCalendarId === OWN);
	assert.ok(found);
	return found;
};

const deliver = (
	job: Parameters<typeof processEvent>[0],
	delivery = 1,
): Promise<void> =>
	processEvent(job, jobContext(), delivery, async () => DELIVERIES);

/** A read of the calendar, as when the person looks at it. */
const read = (): Promise<void> =>
	deliver({
		type: "SYNC_CALENDAR",
		eventId: "read",
		timestamp: Date.now(),
		accountId: w.account.accountId,
		accountConfigId: w.account.accountConfigId,
		calendarId: calendar.calendarId,
	});

const turn = (subscriptionEnabled: boolean) =>
	w.client.calendarCollection.update(
		w.account.accountConfigId,
		calendar.calendarId,
		{ subscriptionEnabled },
	);

const queuedOf = (type: string) =>
	w.queue.sent.filter(({ body }) => body.type === type);

const lastJob = (): PushCalendarChangeEvent => {
	const job = queuedOf("PUSH_CALENDAR_CHANGE").at(-1);
	assert.ok(job);
	return job.body as unknown as PushCalendarChangeEvent;
};

const send = (delivery = 1): Promise<void> => deliver(lastJob(), delivery);

/** The job of the last edit, until the queue would give up on it. */
const sendUntilGivenUp = async (): Promise<void> => {
	for (let delivery = 1; delivery <= DELIVERIES; delivery += 1) {
		await assert.rejects(send(delivery));
	}
};

const api = async (
	operation: keyof typeof handlers,
	request: Record<string, unknown>,
): Promise<Answer> => {
	const handle = handlers[operation] as unknown as (
		context: unknown,
		event: unknown,
	) => Promise<Answer>;
	const { accountConfigId } = w.account;
	const answer = await handle(
		{ request },
		{
			client: w.client,
			config: {},
			identity: { kind: "user", accountConfigId, sub: "ada", email: OWN },
		},
	);
	assert.ok((answer.statusCode ?? 200) < 300, JSON.stringify(answer));
	return answer;
};

const create = async (input: object = {}): Promise<string> => {
	const answer = await api("CalendarEventOperations_createCalendarEvent", {
		requestBody: {
			calendarId: calendar.calendarId,
			summary: "Lunch",
			start: "2026-09-01T09:00:00Z",
			end: "2026-09-01T10:00:00Z",
			...input,
		},
	});
	return String(answer.resourceName);
};

const onEvent =
	(
		operation:
			| "CalendarEventDetailOperations_updateCalendarEvent"
			| "CalendarEventDetailOperations_deleteCalendarEvent",
	) =>
	(eventId: string, requestBody = {}, query = {}): Promise<Answer> =>
		api(operation, {
			params: { calendarObjectId: idOf(eventId) },
			query: { calendarId: calendar.calendarId, ...query },
			headers: {},
			requestBody,
		});
const update = onEvent("CalendarEventDetailOperations_updateCalendarEvent");
const remove = onEvent("CalendarEventDetailOperations_deleteCalendarEvent");
const on = (recurrenceId: string, scope = "This") => ({ scope, recurrenceId });
const guests = (...emails: string[]) => ({
	attendees: emails.map((email) => ({ email, displayName: "" })),
});

const idOf = (eventId: string): string =>
	deriveCalendarObjectId(calendar.calendarId, eventId);

const inRemit = (eventId: string): Promise<CalendarObjectItem | null> =>
	w.client.calendarObject.findByResourceName(calendar.calendarId, eventId);

const changeOf = (eventId: string): Promise<CalendarChangeItem | null> =>
	w.client.calendarStore.repos.calendarChange.find(
		w.account.accountConfigId,
		idOf(eventId),
	);

const openChange = async (eventId: string): Promise<CalendarChangeItem> => {
	const change = await changeOf(eventId);
	assert.ok(change);
	return change;
};

const commit = async (...writes: CalendarWrite[]): Promise<void> => {
	await w.client.calendarStore.commit([
		{ kind: "RequireConnectedCalendar", calendar: await row() },
		...writes,
	]);
};

/** The person's answer to the change that waits for them. */
const answer = async (
	eventId: string,
	keep: "Mine" | "Theirs",
	changeId?: string,
): Promise<Answer> =>
	api("CalendarEventChangeOperations_resolveCalendarChange", {
		params: { calendarObjectId: idOf(eventId) },
		requestBody: {
			changeId: changeId ?? (await openChange(eventId)).changeId,
			keep,
		},
	});

/** Keeps the person's version, and runs the job of it. */
const keepMine = async (eventId: string): Promise<Answer> => {
	const answered = await answer(eventId, "Mine");
	await send();
	return answered;
};

const waiting = async (): Promise<Record<string, unknown>[]> => {
	const { items } = await api(
		"CalendarChangeOperations_listOpenCalendarChanges",
		{},
	);
	return items as Record<string, unknown>[];
};

/** The person's version of an event, as its question shows it. */
const versionInQuestion = async (eventId: string): Promise<string> => {
	const { change } = await api(
		"CalendarEventDetailOperations_getCalendarEvent",
		{
			params: { calendarObjectId: idOf(eventId) },
			query: { calendarId: calendar.calendarId },
		},
	);
	return String((change as { icalData?: string }).icalData);
};

/** What the calendar shows: each start with its title. */
const shown = async (): Promise<string[]> =>
	(
		await w.client.calendarStore.repos.calendarEventIndex.listByStartRange(
			calendar.calendarId,
			"2026-08-01T00:00:00.000Z",
			"2026-10-31T00:00:00.000Z",
		)
	).map(({ startAt, summary }) => `${startAt.slice(5, 16)} ${summary}`);

const atGoogle = async (eventId: string): Promise<GoogleEvent> => {
	const response = await fetch(
		`${google.origin}/calendar/v3/calendars/${OWN}/events/${eventId}`,
		{ headers: { authorization: `Bearer ${accessToken}` } },
	);
	return (await response.json()) as GoogleEvent;
};

const writes = async (): Promise<unknown[]> =>
	(await google.requests())
		.filter(({ method }) => method !== "GET")
		.map(({ method, status }) => `${method} ${status}`);

const mails = async (): Promise<string[]> =>
	(await google.messages()).map(({ kind, to }) => `${kind} ${to}`);

/** An event that somebody made at Google and that remit has. */
const arrived = async (event: object = {}): Promise<string> => {
	const { id } = await google.addEvent(HOME, {
		summary: "Planning",
		...NOON,
		...event,
	});
	await read();
	return id;
};

const assertDone = async (eventId: string): Promise<void> => {
	assert.equal(await changeOf(eventId), null);
	const { body } = queuedOf("SYNC_CALENDAR").at(-1) ?? {};
	assert.equal(body?.calendarId, calendar.calendarId);
};

const assertAsked = async (
	eventId: string,
	state: CalendarChangeItem["state"],
	reason: RegExp,
): Promise<CalendarChangeItem> => {
	const change = await openChange(eventId);
	assert.equal(change.state, state);
	assert.match(change.reason, reason);
	const before = await writes();
	await send();
	assert.deepEqual(await writes(), before);
	return change;
};

describe("a change that reaches Google", () => {
	it("makes a new event once, and invites its guests once", async () => {
		const id = await create(guests(GUEST));
		await send();

		assert.deepEqual(await writes(), ["POST 200", "PATCH 200"]);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
		await assertDone(id);
		const event = await atGoogle(id);
		assert.equal((await inRemit(id))?.icalUid, event.iCalUID);
		await send();
		assert.equal((await writes()).length, 2);
	});

	it("sends only what the person changed, and takes over the rest", async () => {
		const id = await arrived({
			location: "Room 1",
			attendees: [{ email: GUEST }],
			attachments: [{ fileUrl: "https://files.example/plan" }],
		});
		await update(id, { summary: "Retro", ...guests(GUEST, "new@example.org") });
		await google.changeEvent(HOME, id, {
			location: "Room 2",
			attendees: [
				{ email: GUEST, responseStatus: "accepted" },
				{ email: OTHER },
			],
		});
		await send();

		const event = await atGoogle(id);
		assert.equal(event.summary, "Retro");
		assert.equal(event.location, "Room 2");
		assert.equal(event.attachments?.length, 1);
		assert.equal(event.organizer?.email, OWN);
		assert.deepEqual(
			event.attendees?.map(({ email, responseStatus }) => [
				email,
				responseStatus,
			]),
			[
				[GUEST, "accepted"],
				[OTHER, "needsAction"],
				["new@example.org", "needsAction"],
			],
		);
		assert.match((await inRemit(id))?.icalData ?? "", /LOCATION:Room 2/);
		await assertDone(id);
	});

	it("writes nothing when Google has the new value already", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await google.changeEvent(HOME, id, { summary: "Retro" });
		await send();

		assert.deepEqual(await writes(), []);
		await assertDone(id);
	});

	it("deletes an event once", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await remove(id);
		// An answer of a guest is no change of the event.
		await google.changeEvent(HOME, id, {
			attendees: [{ email: GUEST, responseStatus: "accepted" }],
		});
		await send();
		await read();

		assert.equal((await atGoogle(id)).status, "cancelled");
		assert.deepEqual(await mails(), [`Cancellation ${GUEST}`]);
		await assertDone(id);
		assert.deepEqual(await shown(), []);
	});

	it("deletes and changes one date alone", async () => {
		const id = await arrived(DAILY);
		const { etag } = await atGoogle(id);
		await remove(id, {}, on(DAY_2));
		await send();
		await assertDone(id);
		await update(id, { summary: "Retro" }, on(DAY_3));
		await send();
		await assertDone(id);

		assert.deepEqual(await writes(), ["PATCH 200", "PATCH 200"]);
		assert.equal((await atGoogle(id)).etag, etag);
		const dates = [
			"09-01T09:00 Planning",
			"09-03T09:00 Retro",
			"09-04T09:00 Planning",
			"09-05T09:00 Planning",
		];
		assert.deepEqual(await shown(), dates);
		await read();
		assert.deepEqual(await shown(), dates);
	});

	it("cuts every rule of a series when its later dates are deleted", async () => {
		const id = await arrived({
			...NOON,
			recurrence: ["RRULE:FREQ=DAILY;COUNT=5", "RRULE:FREQ=WEEKLY;COUNT=4"],
		});
		await remove(id, {}, on(DAY_3, "Following"));
		const kept = await shown();
		await send();

		const { status, recurrence } = await atGoogle(id);
		assert.equal(status, "confirmed");
		assert.equal(recurrence?.length, 2);
		assert.deepEqual(await shown(), kept);
		assert.deepEqual(kept, ["09-01T09:00 Planning", "09-02T09:00 Planning"]);
	});

	it("moves a series in one write, and reads the calendar in full after it", async () => {
		const id = await arrived(DAILY);
		await google.changeEvent(HOME, `${id}_20260902T090000Z`, {
			summary: "Later",
		});
		await read();
		await update(id, {
			start: "2026-09-01T11:00:00Z",
			end: "2026-09-01T12:00:00Z",
		});
		await send();

		assert.deepEqual(await writes(), ["PATCH 200"]);
		assert.equal((await row()).syncCursor, "");
		await assertDone(id);
	});

	it("doesn't read the calendar in full after a new series", async () => {
		await create({ recurrenceRule: "FREQ=DAILY;COUNT=3" });
		await send();

		assert.notEqual((await row()).syncCursor, "");
	});

	it("deletes nothing without a delete of the person", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		const change = await openChange(id);
		await commit(
			{
				kind: "DeleteObject",
				accountConfigId: change.accountConfigId,
				calendarId: change.calendarId,
				calendarObjectId: change.calendarObjectId,
			},
			putChange({
				...change,
				attempt: {
					writeId: "delete",
					version: (await atGoogle(id)).etag,
					icalData: "",
					sentAgain: false,
				},
			}),
		);

		await send();

		const { status, summary } = await atGoogle(id);
		assert.deepEqual([status, summary], ["confirmed", "Retro"]);
	});
});

describe("an answer that gets lost", () => {
	/** Each kind of write, with what Google holds and mails after exactly one. */
	const kinds: [
		string,
		{
			make: () => Promise<string>;
			lost: { method: string; path?: string };
			mailed: string[];
			writesInAll: number;
		},
	][] = [
		[
			"a new event",
			{
				make: () => create(guests(GUEST)),
				lost: { method: "POST" },
				mailed: [`Invitation ${GUEST}`],
				writesInAll: 2,
			},
		],
		[
			"the guests of a new event",
			{
				make: () => create(guests(GUEST)),
				lost: { method: "PATCH" },
				mailed: [`Invitation ${GUEST}`],
				writesInAll: 2,
			},
		],
		[
			"a changed event",
			{
				make: async () => {
					const id = await arrived({ attendees: [{ email: GUEST }] });
					await update(id, { summary: "Retro" });
					return id;
				},
				lost: { method: "PATCH" },
				mailed: [`Update ${GUEST}`],
				writesInAll: 1,
			},
		],
		[
			"one date",
			{
				make: async () => {
					const id = await arrived({ ...DAILY, attendees: [{ email: GUEST }] });
					await update(id, { summary: "Retro" }, on(DAY_2));
					return id;
				},
				lost: { method: "PATCH" },
				mailed: [`Update ${GUEST}`],
				writesInAll: 1,
			},
		],
		[
			"a delete",
			{
				make: async () => {
					const id = await arrived({ attendees: [{ email: GUEST }] });
					await remove(id);
					return id;
				},
				lost: { method: "PATCH" },
				mailed: [`Cancellation ${GUEST}`],
				writesInAll: 1,
			},
		],
		[
			"a deleted date",
			{
				make: async () => {
					const id = await arrived({ ...DAILY, attendees: [{ email: GUEST }] });
					await remove(id, {}, on(DAY_2));
					return id;
				},
				lost: { method: "PATCH" },
				mailed: [`Cancellation ${GUEST}`],
				writesInAll: 1,
			},
		],
	];

	for (const [name, { make, lost, mailed, writesInAll }] of kinds) {
		it(`ends with one write and one mail for ${name} that landed`, async () => {
			const id = await make();
			await google.failNext({ ...lost, with: "LoseAnswer" });
			await assert.rejects(send());
			await send(2);

			assert.equal((await writes()).length, writesInAll);
			assert.deepEqual(await mails(), mailed);
			await assertDone(id);
		});

		it(`ends with one write and one mail for ${name} that never arrived`, async () => {
			const id = await make();
			await google.failNext({ ...lost, with: "LoseRequest" });
			await assert.rejects(send());
			await send(2);

			assert.equal((await writes()).length, writesInAll + 1);
			assert.deepEqual(await mails(), mailed);
			await assertDone(id);
		});
	}

	it("isn't sent again when somebody at Google put the old value back", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });
		await assert.rejects(send());
		await google.changeEvent(HOME, id, { summary: "Planning" });
		await send(2);

		assert.equal((await writes()).length, 1);
		assert.deepEqual(await mails(), [`Update ${GUEST}`]);
		assert.equal((await inRemit(id))?.summary, "Planning");
		await assertDone(id);
	});

	it("asks the person when nobody can tell if it landed", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: "LoseRequest" });
		await assert.rejects(send());
		await google.changeEvent(HOME, id, { location: "Room 2" });
		await send(2);

		const change = await assertAsked(
			id,
			CalendarChangeState.Conflict,
			/answer got lost/,
		);
		assert.match(change.icalData, /Retro/);
		assert.equal((await inRemit(id))?.summary, "Planning");
		assert.match((await inRemit(id))?.icalData ?? "", /Room 2/);
		assert.deepEqual(await mails(), []);
	});

	it("asks too when only the repeat of it is known not to have landed", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: "LoseRequest" });
		await assert.rejects(send());
		beforeWrite = async () => {
			beforeWrite = nothing;
			await google.changeEvent(HOME, id, { location: "Room 2" });
		};
		await send(2);

		await assertAsked(id, CalendarChangeState.Conflict, /answer got lost/);
		assert.deepEqual(await writes(), ["PATCH LoseRequest", "PATCH 412"]);
	});

	it("goes on with a newer edit once the older one is settled", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Retro" });
		const first = lastJob();
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });
		await assert.rejects(send());
		await update(id, { location: "Room 4" });
		await deliver(first, 2);

		assert.deepEqual(await writes(), ["PATCH LoseAnswer", "PATCH 200"]);
		const { summary, location } = await atGoogle(id);
		assert.deepEqual([summary, location], ["Retro", "Room 4"]);
		await assertDone(id);
	});

	it("doesn't repeat a save that the person's delete overtakes", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await google.changeEvent(HOME, id, { location: "Room 2" });
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: "LoseRequest" });
		await assert.rejects(send(DELIVERIES));
		await read();
		await remove(id);
		await send();

		assert.deepEqual(await writes(), ["PATCH LoseRequest", "PATCH 200"]);
		assert.deepEqual(await mails(), [`Cancellation ${GUEST}`]);
		await assertDone(id);
	});

	it("deletes a new event that the person deleted meanwhile", async () => {
		const id = await create(guests(GUEST));
		await google.failNext({ method: "POST", with: "LoseAnswer" });
		await assert.rejects(send());
		await remove(id);
		await send();

		assert.equal((await atGoogle(id)).status, "cancelled");
		assert.deepEqual(await mails(), []);
		await assertDone(id);
	});
});

describe("a new event that is saved again with its own id", () => {
	const HOUR = 3600;
	const FIRST = guests(GUEST);
	let eventId: string;
	let isBroken: { queue: boolean; undo: boolean; answer: boolean };
	let hold: () => Promise<unknown>;

	beforeEach(() => {
		eventId = crypto.randomUUID().replaceAll("-", "");
		isBroken = { queue: false, undo: false, answer: false };
		hold = nothing;
		const { calendarStore, queues } = w.client;
		let commits = 0;
		w.client.calendarStore = {
			repos: calendarStore.repos,
			commit: async (writes) => {
				commits += 1;
				if (isBroken.undo && commits > 1) throw new Error("no database");
				const report = await calendarStore.commit(writes);
				await hold();
				if (isBroken.answer) throw new Error("stopped");
				return report;
			},
		};
		w.client.queues = {
			...queues,
			calendar: {
				send: async (message) => {
					if (isBroken.queue) throw new Error("no queue");
					await queues.calendar.send(message);
				},
			},
		};
	});
	afterEach(() => mock.timers.reset());

	const save = (input: object = {}) => create({ eventId, ...FIRST, ...input });
	const works = () => {
		isBroken = { queue: false, undo: false, answer: false };
	};

	const assertOnce = async (summary: string, others: string[] = []) => {
		const event = await atGoogle(eventId);
		assert.deepEqual([event.status, event.summary], ["confirmed", summary]);
		const made = (await writes()).filter((write) =>
			/^POST (200|LoseAnswer)/.test(String(write)),
		);
		assert.equal(made.length, 1);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`, ...others]);
		await read();
		assert.deepEqual(await shown(), [`09-01T09:00 ${summary}`]);
		await assertDone(eventId);
	};

	/**
	 * What the first try can come to, and what another text then mails after the
	 * invitation. The app only knows that it got no answer.
	 */
	const tries: [string, () => Promise<unknown>, string[]][] = [
		["whose answer got lost", save, []],
		[
			"that Google already has",
			async () => {
				await save();
				await send();
			},
			[`Update ${GUEST}`],
		],
		[
			"that Google already has without its guests",
			async () => {
				await save();
				await google.failNext({ method: "PATCH", with: "LoseRequest" });
				await assert.rejects(send());
			},
			[`Update ${GUEST}`],
		],
		[
			"whose answer from Google got lost",
			async () => {
				await save();
				await google.failNext({ method: "POST", with: "LoseAnswer" });
				await assert.rejects(send());
			},
			[],
		],
		[
			"that stopped before it was queued",
			async () => {
				isBroken.answer = true;
				await assert.rejects(save());
				assert.ok(await changeOf(eventId));
			},
			[],
		],
		[
			"that the queue didn't take",
			async () => {
				isBroken.queue = true;
				await assert.rejects(save());
				assert.equal(await changeOf(eventId), null);
			},
			[],
		],
		[
			"where the queue and then the database failed",
			async () => {
				isBroken.queue = true;
				isBroken.undo = true;
				await assert.rejects(save());
				assert.ok(await changeOf(eventId));
			},
			[],
		],
	];
	for (const [name, first, mailsOfDinner] of tries) {
		for (const summary of ["Lunch", "Dinner"]) {
			it(`is one event with one invitation after a try ${name}, as ${summary}`, async () => {
				await first();
				works();
				assert.equal(await save({ summary }), eventId);
				await send();

				await assertOnce(summary, summary === "Dinner" ? mailsOfDinner : []);
			});
		}
	}

	it("is one event when the second try comes while the first one still runs", async () => {
		for (const summary of ["Lunch", "Dinner"]) {
			eventId = crypto.randomUUID().replaceAll("-", "");
			hold = async () => {
				hold = nothing;
				await save({ summary });
				await send();
			};
			await save();
			await send();

			assert.equal((await atGoogle(eventId)).summary, summary);
			await assertDone(eventId);
		}
		assert.equal((await writes()).length, 4);
		assert.equal((await mails()).length, 2);
	});

	it("keeps an answer of a guest, and mails nobody for the same text", async () => {
		await save();
		await send();
		await google.changeEvent(HOME, eventId, {
			attendees: [{ email: GUEST, responseStatus: "accepted" }],
		});
		for (const input of [{}, { attendees: undefined }]) {
			await save(input);
			await send();
		}

		await assertOnce("Lunch");
		const { attendees } = await atGoogle(eventId);
		assert.deepEqual(
			attendees?.map(({ responseStatus }) => responseStatus),
			["accepted"],
		);
		await save({ attendees: [] });
		await send();
		assert.deepEqual((await mails()).slice(1), [`Cancellation ${GUEST}`]);
	});

	it("is known at Google when remit lost it, and waits for the person with another text", async () => {
		await save();
		await send();
		for (const summary of ["Lunch", "Dinner"]) {
			await commit({
				kind: "DeleteObject",
				accountConfigId: w.account.accountConfigId,
				calendarId: calendar.calendarId,
				calendarObjectId: idOf(eventId),
			});
			const before = await writes();
			await save({ summary });
			await send();
			assert.deepEqual(await writes(), before);
			if (summary === "Lunch") await assertDone(eventId);
		}

		const { icalData } = await assertAsked(
			eventId,
			CalendarChangeState.Conflict,
			/can't tell/,
		);
		assert.match(icalData, /SUMMARY:Dinner/);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
	});

	it("doesn't go over an event of somebody else with that id", async () => {
		await google.addEvent(HOME, { id: eventId, summary: "Theirs", ...NOON });
		await save();
		await send();

		await assertAsked(
			eventId,
			CalendarChangeState.Conflict,
			/already at Google/,
		);
		assert.equal((await atGoogle(eventId)).summary, "Theirs");
		assert.deepEqual(await writes(), []);
		await keepMine(eventId);
		assert.equal((await atGoogle(eventId)).summary, "Lunch");
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
	});

	describe("after it was deleted", () => {
		/** Both clocks go on, as when the person comes back later. */
		const pass = async (seconds: number) => {
			const now = Date.now() + seconds * 1000;
			mock.timers.reset();
			mock.timers.enable({ apis: ["Date"], now });
			accessToken = await google.accessToken(OWN);
		};
		const deleted = async (byThem = false) => {
			await save();
			await send();
			if (byThem) {
				await google.deleteEvent(HOME, eventId);
				await read();
			} else {
				await remove(eventId);
				await send();
			}
			assert.equal(await inRemit(eventId), null);
		};
		const assertBack = async (summary: string) => {
			const event = await atGoogle(eventId);
			assert.deepEqual([event.status, event.summary], ["confirmed", summary]);
			assert.deepEqual(
				event.attendees?.map(({ email }) => email),
				[GUEST],
			);
			const invited = (await mails()).filter((mail) =>
				mail.startsWith("Invitation"),
			);
			assert.equal(invited.length, 2);
			await read();
			assert.deepEqual(await shown(), [`09-01T09:00 ${summary}`]);
			await assertDone(eventId);
		};

		for (const byThem of [false, true]) {
			it(`is made again when ${byThem ? "somebody at Google" : "the person"} did that`, async () => {
				await deleted(byThem);
				await pass(HOUR);
				await save({ summary: "Dinner" });
				await send();
				await assertBack("Dinner");
			});
		}

		for (const lost of ["LoseAnswer", "LoseRequest"] as const) {
			it(`is made again once after a ${lost}, with the last text`, async () => {
				await deleted();
				await pass(HOUR);
				await save();
				await google.failNext({ method: "PUT", with: lost });
				await assert.rejects(send());
				await save({ summary: "Dinner" });
				await send();
				await assertBack("Dinner");
			});
		}

		for (const at of [1, 2]) {
			it(`is made again once when another job runs before write ${at}`, async () => {
				await deleted();
				await pass(HOUR);
				await save();
				let left = 0;
				beforeWrite = async () => {
					left += 1;
					if (left === at) await send();
					return undefined;
				};
				await send();
				await assertBack("Lunch");
			});
		}

		it("stays deleted when the person deletes it while its answer is lost", async () => {
			for (const lost of ["LoseAnswer", "LoseRequest"] as const) {
				eventId = crypto.randomUUID().replaceAll("-", "");
				await deleted();
				const before = await mails();
				await pass(HOUR);
				await save();
				await google.failNext({ method: "PUT", with: lost });
				await assert.rejects(send());
				await remove(eventId);
				await send();

				assert.equal((await atGoogle(eventId)).status, "cancelled");
				// The lost one goes out again first, or a late copy could still land.
				assert.deepEqual((await writes()).slice(-2), [
					lost === "LoseAnswer" ? "PUT LoseAnswer" : "PUT 200",
					"PATCH 200",
				]);
				assert.deepEqual(await mails(), before);
				await assertDone(eventId);
			}
		});

		const asks = async () => {
			const before = [await writes(), await mails()];
			await send();
			const { icalData } = await assertAsked(
				eventId,
				CalendarChangeState.Conflict,
				/You had changed it here/,
			);
			assert.match(icalData, /SUMMARY:Lunch/);
			assert.equal((await inRemit(eventId))?.summary, "Lunch");
			assert.deepEqual([await writes(), await mails()], before);
		};

		it("waits for the person when the two are only minutes apart", async () => {
			await deleted();
			await pass(60);
			await save();
			await asks();
		});

		it("waits for the person when it is a series", async () => {
			await deleted();
			await pass(HOUR);
			await save({ recurrenceRule: "FREQ=DAILY;COUNT=3" });
			await asks();
		});

		for (const lost of ["LoseAnswer", "LoseRequest"] as const) {
			it(`is made again once when the person keeps it after a ${lost}`, async () => {
				await deleted();
				await pass(HOUR);
				await save();
				await google.failNext({ method: "PUT", with: lost });
				await assert.rejects(send(DELIVERIES));
				assert.equal((await openChange(eventId)).state, "Unconfirmed");
				const answered = await keepMine(eventId);

				assert.equal(answered.resourceName, eventId);
				await assertBack("Lunch");
			});

			it(`is deleted again when the person drops it after a ${lost}`, async () => {
				await deleted();
				const before = await mails();
				await pass(HOUR);
				await save();
				await google.failNext({ method: "PUT", with: lost });
				await assert.rejects(send(DELIVERIES));
				await answer(eventId, "Theirs");
				await send();
				await read();

				assert.equal((await atGoogle(eventId)).status, "cancelled");
				assert.deepEqual(await shown(), []);
				assert.deepEqual(await mails(), before);
				await assertDone(eventId);
			});
		}

		for (const [name, seconds, input] of [
			["minutes after the delete", 60, {}],
			["as a series", HOUR, { recurrenceRule: "FREQ=DAILY;COUNT=3" }],
		] as const) {
			it(`gets a new id when the person keeps one that was made ${name}`, async () => {
				await deleted();
				await pass(seconds);
				await save(input);
				await asks();
				const before = await mails();
				const made = String((await keepMine(eventId)).resourceName);

				assert.notEqual(made, eventId);
				assert.equal((await atGoogle(eventId)).status, "cancelled");
				assert.equal((await atGoogle(made)).status, "confirmed");
				assert.deepEqual(await mails(), [...before, `Invitation ${GUEST}`]);
				assert.equal(await changeOf(eventId), null);
				await assertDone(made);
				await read();
				assert.equal((await shown()).length, name === "as a series" ? 3 : 1);
			});
		}

		it("isn't made again from a database that was put back to before the delete", async () => {
			await save();
			const object = await inRemit(eventId);
			const change = await openChange(eventId);
			assert.ok(object);
			await send();
			await update(eventId, { location: "Room 2" });
			await send();
			await remove(eventId);
			await send();
			// The change comes back with the time that it was made at.
			await pass((change.createdAt - Date.now()) / 1000);
			await commit(
				await eventWrite(change, object.icalData),
				putChange(change),
			);
			await pass(HOUR);
			await asks();
		});
	});
});

describe("something that happens in the middle of a job", () => {
	it("starts again when the event changed at Google", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Retro" });
		beforeWrite = async () => {
			beforeWrite = nothing;
			await google.changeEvent(HOME, id, { location: "Room 2" });
		};
		await send();

		assert.deepEqual(await writes(), ["PATCH 412", "PATCH 200"]);
		assert.deepEqual(await mails(), [`Update ${GUEST}`]);
		const { summary, location } = await atGoogle(id);
		assert.deepEqual([summary, location], ["Retro", "Room 2"]);
		await assertDone(id);
	});

	it("sends nothing of an edit that is taken back", async () => {
		const id = await arrived();
		const before = await inRemit(id);
		assert.ok(before);
		await update(id, { summary: "Retro" });
		beforeCommit = async () => {
			beforeCommit = nothing;
			const { accountConfigId, calendarObjectId } = await openChange(id);
			await commit({ kind: "DeleteChange", accountConfigId, calendarObjectId });
		};
		await send();

		assert.deepEqual(await writes(), []);
	});

	it("lets a read of the calendar go on that is under way", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		const { subscriptionFetchedAt, syncCursor } = await row();
		await send();

		const after = await row();
		assert.equal(after.subscriptionFetchedAt, subscriptionFetchedAt);
		assert.equal(after.syncCursor, syncCursor);
	});

	it("sends an edit once that is made while one full read overtakes another", async () => {
		for (let count = 0; count < 250; count += 1) {
			await google.addEvent(HOME, { summary: "Planning", ...NOON });
		}
		const id = await arrived();
		await google.expireCursors(HOME);
		let parts = 0;
		afterPart = async () => {
			parts += 1;
			if (parts !== 150) return;
			await update(id, { summary: "Retro" });
			await read();
			parts = 150;
		};
		await assert.rejects(read(), CalendarOvertakenError);
		assert.ok(parts < 250, `${parts} parts`);

		for (const { body } of queuedOf("PUSH_CALENDAR_CHANGE")) {
			await deliver(body as unknown as PushCalendarChangeEvent);
		}
		await read();

		assert.deepEqual(await writes(), ["PATCH 200"]);
		assert.equal((await atGoogle(id)).summary, "Retro");
		assert.equal((await inRemit(id))?.summary, "Retro");
		assert.equal(await changeOf(id), null);
		assert.notEqual((await row()).syncCursor, "");
	});

	// Google can't check a version for an event that is new.
	for (const [name, hold] of [
		["leaves with", { before: 1, after: 0 }],
		["has made", { before: 0, after: 1 }],
		["invites the guests of", { before: 2, after: 0 }],
		["has invited the guests of", { before: 0, after: 2 }],
	] as const) {
		it(`makes one event when another job runs while one ${name} it`, async () => {
			const id = await create(guests(GUEST));
			let left = 0;
			let answered = 0;
			let isHeld = false;
			const meanwhile = async (isNow: boolean) => {
				if (!isNow || isHeld) return undefined;
				isHeld = true;
				await send();
				return undefined;
			};
			beforeWrite = () => meanwhile(++left === hold.before);
			afterWrite = () => meanwhile(++answered === hold.after);
			await send();

			assert.ok(isHeld);
			const made = (await writes()).filter((write) => write === "POST 200");
			assert.equal(made.length, 1);
			assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
			await assertDone(id);
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
		});
	}

	it("doesn't bring a new event back that was deleted before a late job made it", async () => {
		const id = await create(guests(GUEST));
		beforeWrite = async () => {
			beforeWrite = nothing;
			await send();
			await remove(id);
			await send();
			return undefined;
		};
		await send();

		assert.equal((await atGoogle(id)).status, "cancelled");
		assert.deepEqual(await mails(), [
			`Invitation ${GUEST}`,
			`Cancellation ${GUEST}`,
		]);
		await assertDone(id);
		assert.deepEqual(await shown(), []);
	});

	it("sends nothing once the calendar is turned off", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		beforeCommit = async () => {
			beforeCommit = nothing;
			await turn(false);
		};
		await send();

		assert.deepEqual(await writes(), []);
		assert.equal((await openChange(id)).state, "Pending");
	});

	it("asks Google nothing more once the account was removed after the job read it", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		const { changeId } = await openChange(id);
		let asked = 0;
		beforeCommit = async () => {
			beforeCommit = nothing;
			const { accountId } = w.account;
			await w.client.account.markRemoved(accountId, Date.now(), [changeId]);
			asked = (await google.requests()).length;
		};
		await send();
		await send();

		assert.equal((await google.requests()).length, asked);
		assert.deepEqual(await writes(), []);
		assert.equal((await atGoogle(id)).summary, "Planning");
	});

	it("doesn't repeat a write that Google keeps turning down", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		let count = 0;
		beforeWrite = async () => {
			count += 1;
			return { kind: "Stale" };
		};

		await assert.rejects(send(), /doesn't show what it answered/);
		assert.equal(count, 1);
	});

	it("gives other jobs their turn when the event keeps changing at Google", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		let count = 0;
		beforeWrite = async () => {
			count += 1;
			await google.changeEvent(HOME, id, { location: `Room ${count}` });
			return undefined;
		};

		await assert.rejects(send(), /kept changing/);
		assert.ok(count > 1);
		assert.equal((await openChange(id)).state, "Pending");

		beforeWrite = nothing;
		await send(2);
		assert.equal((await atGoogle(id)).summary, "Retro");
		await assertDone(id);
	});

	it("sends an edit that comes while the one before it is under way", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		beforeWrite = async () => {
			beforeWrite = nothing;
			await update(id, { location: "Room 4" });
		};
		await send();

		assert.deepEqual(await writes(), ["PATCH 200", "PATCH 200"]);
		const { summary, location } = await atGoogle(id);
		assert.deepEqual([summary, location], ["Retro", "Room 4"]);
		await assertDone(id);
		assert.match((await inRemit(id))?.icalData ?? "", /Room 4/);
	});

	for (const [name, make, mailed] of [
		[
			"a changed event",
			async () => {
				const id = await arrived({ attendees: [{ email: GUEST }] });
				await update(id, { summary: "Retro" });
				return id;
			},
			`Update ${GUEST}`,
		],
		["a new event", () => create(guests(GUEST)), `Invitation ${GUEST}`],
		[
			"a delete",
			async () => {
				const id = await arrived({ attendees: [{ email: GUEST }] });
				await remove(id);
				return id;
			},
			`Cancellation ${GUEST}`,
		],
	] as const) {
		it(`mails the guests once when two jobs send ${name}`, async () => {
			const id = await make();
			beforeWrite = async () => {
				beforeWrite = nothing;
				await send();
			};
			await send();

			assert.deepEqual(await mails(), [mailed]);
			await assertDone(id);
		});

		it(`mails the guests once when two jobs start ${name} together`, async () => {
			const id = await make();
			await Promise.all([send(), send()]);

			assert.deepEqual(await mails(), [mailed]);
			await assertDone(id);
		});
	}

	it("stores nothing more once the calendar is turned off", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		afterWrite = async () => {
			afterWrite = nothing;
			await turn(false);
		};
		await send();
		assert.ok((await openChange(id)).attempt);

		await turn(true);
		await read();
		await send();

		assert.deepEqual(await writes(), ["PATCH 200"]);
		await assertDone(id);
	});
});

describe("a change that waits for the person", () => {
	it("shows Google's version when both sides changed the event", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine", location: "Room 4" });
		await google.changeEvent(HOME, id, { summary: "Theirs" });
		await send();

		const change = await assertAsked(
			id,
			CalendarChangeState.Conflict,
			/also changed at Google/,
		);
		assert.deepEqual(await writes(), []);
		assert.equal((await inRemit(id))?.summary, "Theirs");
		assert.match(change.icalData, /Mine/);
		assert.match(change.baseIcalData, /Planning/);
	});

	it("doesn't keep one date of a series apart from it after asking", async () => {
		const id = await arrived(DAILY);
		await update(id, { summary: "Mine" }, on(DAY_2));
		await google.changeEvent(HOME, id, { summary: "Theirs" });
		await send();
		await assertAsked(id, CalendarChangeState.Conflict, /also changed/);
		await read();
		await google.changeEvent(HOME, id, { summary: "Renamed" });
		await read();

		assert.ok((await shown()).includes("09-02T09:00 Renamed"));
	});

	it("keeps the person's version when Google deleted the event", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine" });
		await google.deleteEvent(HOME, id);
		await send();

		const change = await assertAsked(
			id,
			CalendarChangeState.Conflict,
			/had changed it here/,
		);
		assert.equal(change.baseIcalData, "");
		assert.equal((await inRemit(id))?.summary, "Mine");
	});

	it("brings a deleted event back when it changed at Google", async () => {
		const id = await arrived();
		await remove(id);
		await google.changeEvent(HOME, id, { summary: "Theirs" });
		await send();

		await assertAsked(id, CalendarChangeState.Conflict, /Google's version/);
		assert.deepEqual(await writes(), []);
		assert.deepEqual(await shown(), ["09-01T09:00 Theirs"]);
	});

	it("keeps the reason when Google refuses", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine" });
		await google.failNext({
			method: "PATCH",
			with: { status: 403, reason: "requiredAccessLevel" },
		});
		await send();

		const change = await assertAsked(
			id,
			CalendarChangeState.Refused,
			/not change it/,
		);
		assert.match(change.icalData, /Mine/);
		assert.equal((await inRemit(id))?.summary, "Planning");
	});

	it("cuts a long reason to what fits", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine" });
		beforeWrite = async () => ({ kind: "Refused", reason: "x".repeat(600) });
		await send();

		assert.equal((await openChange(id)).reason.length, 512);
	});

	it("doesn't hold a refusal of the older edit against the newer one", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine" });
		await google.failNext({
			method: "PATCH",
			with: { status: 400, reason: "invalid" },
		});
		beforeWrite = async () => {
			beforeWrite = nothing;
			await update(id, { summary: "Better" });
		};
		await send();

		assert.equal((await atGoogle(id)).summary, "Better");
		await assertDone(id);
	});

	describe("because Google takes a new event and refuses its guests", () => {
		const refuseGuests = () =>
			google.failNext({
				method: "PATCH",
				with: { status: 400, reason: "invalid" },
			});
		const isRefused = async (eventId: string): Promise<CalendarChangeItem> => {
			const change = await assertAsked(
				eventId,
				CalendarChangeState.Refused,
				/^Google said: /,
			);
			assert.equal(change.attempt, undefined);
			assert.match(await versionInQuestion(eventId), /ATTENDEE.*mailto:guest/);
			assert.equal((await atGoogle(eventId)).attendees, undefined);
			assert.deepEqual(await mails(), []);
			return change;
		};
		const refused = async (): Promise<string> => {
			const id = await create(guests(GUEST));
			await refuseGuests();
			await send();
			return id;
		};

		it("says why, and shows the event as Google has it", async () => {
			const id = await refused();

			const { changeId } = await isRefused(id);
			assert.deepEqual(await writes(), ["POST 200", "PATCH 400"]);
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
			assert.doesNotMatch((await inRemit(id))?.icalData ?? "", /ATTENDEE/);
			await read();
			assert.equal((await isRefused(id)).changeId, changeId);
		});

		it("invites them once to the same event when the person keeps them", async () => {
			const id = await refused();
			await refuseGuests();
			await keepMine(id);
			await isRefused(id);
			await keepMine(id);

			assert.deepEqual(await writes(), [
				"POST 200",
				"PATCH 400",
				"PATCH 400",
				"PATCH 200",
			]);
			assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
			await assertDone(id);
			await read();
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
		});

		it("keeps the event without them when the person drops them", async () => {
			const id = await refused();
			await answer(id, "Theirs");
			await read();

			assert.equal(await changeOf(id), null);
			assert.deepEqual(await writes(), ["POST 200", "PATCH 400"]);
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
			assert.deepEqual(await mails(), []);
		});

		it("says why too when the answer about the event got lost", async () => {
			const id = await create(guests(GUEST));
			await google.failNext({ method: "POST", with: "LoseAnswer" });
			await assert.rejects(send());
			await refuseGuests();
			await send(2);

			await isRefused(id);
			assert.deepEqual(await writes(), ["POST LoseAnswer", "PATCH 400"]);
		});

		it("still invites them when only a repeat of the event was refused", async () => {
			const id = await create(guests(GUEST));
			beforeWrite = async (request) => {
				beforeWrite = nothing;
				await provider().provider.calendar?.write(accessToken, request);
				return { kind: "Refused", reason: "Google said: no" };
			};
			await send();

			assert.deepEqual(await writes(), ["POST 200", "PATCH 200"]);
			assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
			await assertDone(id);
		});

		it("sends them again when their answer got lost and an older job's was no", async () => {
			const id = await create(guests(GUEST));
			beforeWrite = async () => {
				beforeWrite = nothing;
				await google.failNext({ method: "PATCH", with: "LoseRequest" });
				await assert.rejects(send(2));
				return { kind: "Refused", reason: "Google said: no" };
			};
			await send();

			assert.deepEqual(await writes(), [
				"POST 200",
				"PATCH LoseRequest",
				"PATCH 200",
			]);
			assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
			await assertDone(id);
		});

		it("can't tell while Google is only too busy for them", async () => {
			const id = await create(guests(GUEST));
			await google.failNext({
				method: "PATCH",
				with: { status: 403, reason: "rateLimitExceeded" },
				times: DELIVERIES,
			});
			await sendUntilGivenUp();
			await assertAsked(id, CalendarChangeState.Unconfirmed, /didn't answer/);

			await keepMine(id);
			assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
			assert.equal((await writes()).filter((w) => w === "POST 200").length, 1);
			await assertDone(id);
		});
	});

	it("asks about an event that can't be read, also when it's a delete", async () => {
		const id = await arrived(DAILY);
		await remove(id);
		await google.changeEvent(HOME, id, UNKNOWN_ZONE);
		await send();

		await assertAsked(id, CalendarChangeState.Unconfirmed, /can't read this/);
		assert.deepEqual(await writes(), []);
		assert.equal((await shown()).length, 5);
	});

	describe("because Google doesn't answer", () => {
		const isAway = (times = DELIVERIES) =>
			google.failNext({ path: "/events", times, with: "LoseRequest" });

		it("shows what Google had, and goes out once when it's sent again", async () => {
			const id = await arrived({ attendees: [{ email: GUEST }] });
			await update(id, { summary: "Retro" });
			await isAway();
			await sendUntilGivenUp();

			const change = await assertAsked(
				id,
				CalendarChangeState.Unconfirmed,
				/^Google didn't answer\.$/,
			);
			assert.deepEqual(await shown(), ["09-01T09:00 Planning"]);
			assert.match(change.icalData, /Retro/);

			await keepMine(id);
			assert.deepEqual(await writes(), ["PATCH 200"]);
			assert.deepEqual(await mails(), [`Update ${GUEST}`]);
			await assertDone(id);
			assert.deepEqual(await shown(), ["09-01T09:00 Retro"]);
		});

		it("isn't written a second time when only the answers got lost", async () => {
			const id = await arrived({ attendees: [{ email: GUEST }] });
			await update(id, { summary: "Retro" });
			await google.failNext({ method: "PATCH", with: "LoseAnswer" });
			await assert.rejects(send());
			await isAway(2);
			await assert.rejects(send(2));
			await assert.rejects(send(3));
			await google.changeEvent(HOME, id, { summary: "Planning" });
			assert.equal((await openChange(id)).state, "Unconfirmed");

			await keepMine(id);
			assert.equal((await writes()).length, 1);
			assert.deepEqual(await mails(), [`Update ${GUEST}`]);
			await assertDone(id);
		});

		it("is done by itself when a read finds it at Google", async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			await google.failNext({ method: "PATCH", with: "LoseAnswer" });
			await assert.rejects(send(DELIVERIES));
			assert.equal((await openChange(id)).state, "Unconfirmed");
			await read();

			assert.equal(await changeOf(id), null);
			assert.deepEqual(await shown(), ["09-01T09:00 Retro"]);
		});

		it("still waits with its guests when a read finds only the event", async () => {
			const id = await create(guests(GUEST));
			await google.failNext({ method: "POST", with: "LoseAnswer" });
			await assert.rejects(send(DELIVERIES));
			await read();

			const { state, baseIcalData, attempt } = await openChange(id);
			assert.equal(state, "Unconfirmed");
			assert.match(baseIcalData, /SUMMARY:Lunch/);
			assert.equal(attempt, undefined);

			await keepMine(id);
			assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
			await assertDone(id);
		});

		it("keeps a new event in view", async () => {
			const id = await create();
			await isAway();
			await sendUntilGivenUp();

			await assertAsked(id, CalendarChangeState.Unconfirmed, /didn't answer/);
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
		});

		it("keeps a new event in view that the person deleted meanwhile", async () => {
			const id = await create();
			await google.failNext({ method: "POST", with: "LoseRequest" });
			await assert.rejects(send());
			await remove(id);
			await isAway();
			await sendUntilGivenUp();

			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
			await keepMine(id);
			await assertDone(id);
			assert.deepEqual(await shown(), []);
			assert.deepEqual(await mails(), []);
		});

		it("brings a deleted series back, with its own dates after a read", async () => {
			const id = await arrived({
				...DAILY,
				recurrence: ["RRULE:FREQ=DAILY;COUNT=2"],
			});
			await google.changeEvent(HOME, `${id}_20260902T090000Z`, {
				summary: "Later",
			});
			await read();
			await remove(id);
			await isAway();
			await sendUntilGivenUp();
			assert.ok(await inRemit(id));
			await read();

			assert.deepEqual(await shown(), [
				"09-01T09:00 Planning",
				"09-02T09:00 Later",
			]);
			assert.equal((await openChange(id)).state, "Unconfirmed");
		});

		it("leaves a date to the person without keeping it apart from its series", async () => {
			const id = await arrived(DAILY);
			await remove(id, {}, on(DAY_2));
			await isAway();
			await sendUntilGivenUp();
			assert.ok((await shown()).includes("09-02T09:00 Planning"));
			await read();
			await google.changeEvent(HOME, id, { summary: "Renamed" });
			await read();

			assert.ok((await shown()).includes("09-02T09:00 Renamed"));
		});

		it("leaves a newer edit alone, which has tries of its own", async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			const first = lastJob();
			await update(id, { summary: "Better" });
			await isAway();
			await assert.rejects(deliver(first, DELIVERIES));

			assert.equal((await openChange(id)).state, "Pending");
		});

		it("can be left to the person by a dead-letter queue", async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			const { client, log } = jobContext();
			await leaveChangeUnconfirmed(client, lastJob(), log);
			const left = await openChange(id);
			assert.equal(left.state, "Unconfirmed");

			await leaveChangeUnconfirmed(client, lastJob(), log);
			assert.deepEqual(await openChange(id), left);
		});
	});
});

/** The event with this text, as the API stores it beside a change. */
const eventWrite = async (
	{ accountConfigId, calendarId, resourceName }: CalendarChangeItem,
	icalData: string,
): Promise<CalendarWrite> => {
	const event = { accountConfigId, calendarId, resourceName, icalData };
	const prepared = await prepareCalendarObject(calendar, event);
	assert.ok(prepared.ok);
	return prepared.value;
};

describe("a calendar where somebody else uses remit too", () => {
	/** Their remit has an account of its own, and signs its writes with it. */
	const theyRename = async (eventId: string, summary: string) => {
		const { calendar: theirs } = provider().provider;
		const at = { calendarId: OWN, eventId, recurrenceId: "" };
		const read = await theirs?.readPart(accessToken, at);
		assert.ok(theirs && read?.state === "Present");
		const written = await theirs.write(accessToken, {
			kind: "Save",
			writer: "them",
			writeId: `rename to ${summary}`,
			read,
			icalData: read.icalData.replace(/SUMMARY:.*/, `SUMMARY:${summary}`),
			changed: [{ kind: "Summary" }],
		});
		assert.equal(written.kind, "Written");
	};

	it("keeps a change of theirs beside one of the person", async () => {
		const id = await arrived();
		await update(id, { location: "Room 4" });
		await theyRename(id, "Theirs");
		await send();

		const { summary, location } = await atGoogle(id);
		assert.deepEqual([summary, location], ["Theirs", "Room 4"]);
		await assertDone(id);
	});

	it("still finds the person's own write after one of theirs", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });
		await assert.rejects(send());
		await theyRename(id, "Planning");
		await send(2);

		assert.equal((await writes()).length, 2);
		assert.equal((await atGoogle(id)).summary, "Planning");
		await assertDone(id);
	});
});

describe("a change that waits for a sign-in or a calendar", () => {
	for (const [name, turnOff] of [
		[
			"the sign-in ended",
			async () => {
				tokens = async () => {
					throw new RefreshTokenError({
						kind: "reauth-required",
						code: "invalid_grant",
					});
				};
			},
		],
		["the calendar is off", () => turn(false)],
		[
			"the account doesn't sync its calendar",
			() =>
				w.client.account.update(w.account.accountId, {
					syncedServices: [AccountService.Mail],
				}),
		],
	] as const) {
		it(`stays pending and uses up no tries while ${name}`, async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			await turnOff();
			await send(DELIVERIES);
			const { client, log } = jobContext();
			await leaveChangeUnconfirmed(client, lastJob(), log);

			assert.equal((await openChange(id)).state, "Pending");
			assert.deepEqual(await writes(), []);
		});
	}
});

describe("a database that was put back to an earlier moment", () => {
	/** Puts the event and its change back as they were. */
	const putBack = async (eventId: string) => {
		const object = await inRemit(eventId);
		const change = await openChange(eventId);
		assert.ok(object);
		return async () => {
			await commit(
				await eventWrite(change, object.icalData),
				putChange(change),
			);
		};
	};

	it("sends no change a second time, also when the old value is back", async () => {
		for (const patch of [{}, { summary: "Planning" }]) {
			const id = await arrived({ attendees: [{ email: GUEST }] });
			await update(id, { summary: "Retro" });
			const restore = await putBack(id);
			await send();
			await google.changeEvent(HOME, id, patch);
			const before = await writes();
			await restore();
			await send();

			assert.deepEqual(await writes(), before);
			await assertDone(id);
		}
		assert.equal((await mails()).length, 2);
	});

	it("asks when a later change reached Google, and the old value is back", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Retro" });
		const restore = await putBack(id);
		await send();
		await update(id, { location: "Room 4" });
		await send();
		await google.changeEvent(HOME, id, { summary: "Planning" });
		await restore();
		await send();

		await assertAsked(id, CalendarChangeState.Conflict, /can't tell/);
		assert.equal((await mails()).length, 2);
	});

	for (const [name, event, query, date] of [
		["an event", {}, {}, ""],
		["one date", DAILY, on(DAY_2), "_20260902T090000Z"],
	] as const) {
		it(`doesn't delete ${name} again that somebody at Google brought back`, async () => {
			const id = await arrived({ ...event, attendees: [{ email: GUEST }] });
			const before = await shown();
			const object = await inRemit(id);
			assert.ok(object);
			await remove(id, {}, query);
			const change = await openChange(id);
			await send();
			await google.changeEvent(HOME, `${id}${date}`, { status: "confirmed" });
			await commit(
				await eventWrite(change, object.icalData),
				putChange(change),
			);
			await send();

			assert.equal((await atGoogle(`${id}${date}`)).status, "confirmed");
			assert.deepEqual(await mails(), [`Cancellation ${GUEST}`]);
			await assertDone(id);
			assert.deepEqual(await shown(), before);
		});
	}

	it("makes no second event, and invites nobody twice", async () => {
		const id = await create(guests(GUEST));
		const restore = await putBack(id);
		await send();
		await restore();
		await send();

		assert.equal((await writes()).length, 2);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
		await assertDone(id);
	});
});

describe("the person's answer", () => {
	const conflict = async (event: object = {}, query = {}): Promise<string> => {
		const id = await arrived({ location: "Room 1", ...event });
		await update(id, { summary: "Mine" }, query);
		await google.changeEvent(HOME, dateOf(id, query), {
			summary: "Theirs",
			location: "Room 2",
		});
		await send();
		return id;
	};
	const dateOf = (id: string, query: object): string =>
		"recurrenceId" in query ? `${id}_20260902T090000Z` : id;

	for (const [name, event, query, about] of [
		["an event", {}, {}, ""],
		["one date", DAILY, on(DAY_2), " This is about this date only."],
		["a series", DAILY, {}, " This is about every date."],
	] as const) {
		it(`sends the person's version of ${name}, with what only Google changed`, async () => {
			const id = await conflict(
				{ ...event, attendees: [{ email: GUEST }] },
				query,
			);
			const { reason } = await openChange(id);
			assert.equal(reason, `This event also changed at Google.${about}`);
			const version = await versionInQuestion(id);
			assert.match(version, /SUMMARY:Mine/);
			assert.match(version, /LOCATION:Room 2/);

			await answer(id, "Mine");
			assert.match((await inRemit(id))?.icalData ?? "", /SUMMARY:Mine/);
			await send();

			const { summary, location } = await atGoogle(dateOf(id, query));
			assert.deepEqual([summary, location], ["Mine", "Room 2"]);
			assert.deepEqual(await mails(), [`Update ${GUEST}`]);
			await assertDone(id);
			await read();
			const dates = (await shown()).filter((date) => date.endsWith("Mine"));
			assert.equal(dates.length, name === "a series" ? 5 : 1);
		});

		it(`drops the person's version of ${name}`, async () => {
			const id = await conflict(event, query);
			const before = await shown();
			await answer(id, "Theirs");

			assert.equal(await changeOf(id), null);
			await read();
			assert.deepEqual(await shown(), before);
			assert.ok(before.some((date) => date.endsWith("Theirs")));
			assert.deepEqual(await writes(), []);
		});
	}

	it("counts once, also when it comes late", async () => {
		const id = await conflict();
		const { changeId } = await openChange(id);
		await answer(id, "Mine");
		for (const keep of ["Mine", "Theirs"] as const) {
			await assert.rejects(answer(id, keep, changeId), /change_replaced/);
		}
		await send();
		await assert.rejects(answer(id, "Theirs", changeId), /change_replaced/);
		assert.equal((await atGoogle(id)).summary, "Mine");
		assert.deepEqual(await writes(), ["PATCH 200"]);
	});

	it("doesn't land on a version that came in after the person looked", async () => {
		const id = await conflict({ attendees: [{ email: GUEST }] });
		const { changeId } = await openChange(id);
		await google.changeEvent(HOME, id, {
			attendees: [{ email: GUEST, responseStatus: "accepted" }],
		});
		await read();
		assert.equal((await openChange(id)).changeId, changeId);

		await google.changeEvent(HOME, id, { summary: "Newer" });
		await read();
		await assert.rejects(answer(id, "Mine", changeId), /change_replaced/);
		await keepMine(id);
		assert.equal((await atGoogle(id)).summary, "Mine");
	});

	describe("about an answer to somebody else's invitation", () => {
		const own = async (id: string) =>
			(await atGoogle(id)).attendees?.find(({ email }) => email === OWN)
				?.responseStatus;
		const accepted = async (): Promise<string> => {
			const id = await arrived({
				organizer: { email: OTHER },
				attendees: [{ email: OTHER }, { email: OWN }],
			});
			await update(id, { answer: "Accepted" });
			await google.failNext({
				path: "/events",
				with: "LoseRequest",
				times: DELIVERIES,
			});
			await sendUntilGivenUp();
			return id;
		};

		it("makes no copy of an event that was called off after the person looked", async () => {
			const id = await accepted();
			const { changeId } = await openChange(id);
			await google.deleteEvent(HOME, id);
			await read();

			assert.equal((await openChange(id)).baseIcalData, "");
			await assert.rejects(answer(id, "Mine", changeId), /change_replaced/);
			assert.deepEqual(await writes(), []);

			const asked = (await openChange(id)).changeId;
			await google.changeEvent(HOME, id, { status: "confirmed" });
			await read();
			assert.notEqual((await openChange(id)).baseIcalData, "");
			await assert.rejects(answer(id, "Theirs", asked), /change_replaced/);
		});

		it("doesn't go over an answer that the person gave at Google after it", async () => {
			const id = await accepted();
			const { changeId } = await openChange(id);
			await google.changeEvent(HOME, id, {
				attendees: [
					{ email: OTHER },
					{ email: OWN, responseStatus: "declined" },
				],
			});
			await read();

			await assert.rejects(answer(id, "Mine", changeId), /change_replaced/);
			assert.equal(await own(id), "declined");
			await keepMine(id);
			assert.equal(await own(id), "accepted");
			await assertDone(id);
		});
	});

	it("asks again when Google's version changes while the answer is on its way", async () => {
		const id = await conflict();
		await answer(id, "Mine");
		await google.changeEvent(HOME, id, { summary: "Newer" });
		await send();

		await assertAsked(id, CalendarChangeState.Conflict, /also changed/);
		assert.equal((await inRemit(id))?.summary, "Newer");
		assert.deepEqual(await writes(), []);
	});

	it("keeps the first change when the person edits on after it", async () => {
		const id = await conflict();
		await answer(id, "Mine");
		await update(id, { location: "Room 9" });
		await send();

		const { summary, location } = await atGoogle(id);
		assert.deepEqual([summary, location], ["Mine", "Room 9"]);
		assert.deepEqual(await writes(), ["PATCH 200"]);
	});

	describe("about an event that Google deleted", () => {
		const deleted = async (event: object = {}, query = {}) => {
			const id = await arrived({ attendees: [{ email: GUEST }], ...event });
			await update(id, { summary: "Mine" }, query);
			await google.deleteEvent(HOME, dateOf(id, query));
			await send();
			const change = await openChange(id);
			assert.equal(change.state, "Conflict");
			assert.match(change.reason, /^You had changed it here\./);
			assert.equal(change.baseIcalData, "");
			return id;
		};

		it("makes a new one, once", async () => {
			const id = await deleted();
			const before = (await mails()).length;
			const made = String((await answer(id, "Mine")).resourceName);
			assert.notEqual(made, id);
			assert.equal(await inRemit(id), null);
			await send();
			await send();

			assert.equal((await atGoogle(made)).summary, "Mine");
			assert.deepEqual(await writes(), ["POST 200", "PATCH 200"]);
			assert.deepEqual((await mails()).slice(before), [`Invitation ${GUEST}`]);
			await assertDone(made);
			await read();
			assert.deepEqual(await shown(), ["09-01T09:00 Mine"]);
		});

		it("makes one date of a series an event of its own", async () => {
			const id = await deleted(DAILY, on(DAY_2));
			const made = String((await keepMine(id)).resourceName);

			const { summary, recurrence } = await atGoogle(made);
			assert.deepEqual([summary, recurrence], ["Mine", undefined]);
			await assertDone(made);
			await read();
			assert.deepEqual(await shown(), [
				"09-01T09:00 Planning",
				"09-02T09:00 Mine",
				"09-03T09:00 Planning",
				"09-04T09:00 Planning",
				"09-05T09:00 Planning",
			]);
		});

		it("invites nobody to a copy of somebody else's event", async () => {
			const id = await arrived({
				organizer: { email: OTHER },
				attendees: [{ email: OTHER }, { email: GUEST }, { email: OWN }],
			});
			await update(id, { answer: "Accepted" });
			await google.deleteEvent(HOME, id);
			await send();
			const before = await mails();
			const made = String((await keepMine(id)).resourceName);

			assert.equal((await atGoogle(made)).attendees, undefined);
			assert.deepEqual(await mails(), before);
		});

		it("doesn't make a series again that would lose a changed date", async () => {
			const id = await arrived(DAILY);
			await google.changeEvent(HOME, `${id}_20260902T090000Z`, {
				summary: "Later",
			});
			await read();
			await update(id, { location: "Room 4" });
			await google.deleteEvent(HOME, id);
			await send();
			const before = await shown();

			await assert.rejects(answer(id, "Mine"), /series_has_changed_dates/);
			assert.deepEqual(await shown(), before);
			assert.ok(await changeOf(id));
		});

		it("takes it off the calendar when the person drops it", async () => {
			const id = await deleted();
			const answered = await answer(id, "Theirs");

			assert.equal(answered.statusCode, 204);
			assert.deepEqual(await shown(), []);
			assert.equal(await changeOf(id), null);
			assert.deepEqual(await writes(), []);
		});

		for (const [keep, left] of [
			["Mine", ["09-02T09:00 Mine"]],
			["Theirs", []],
		] as const) {
			it(`takes a series off too that went with one date of it, for ${keep}`, async () => {
				const id = await arrived(DAILY);
				await update(id, { summary: "Mine" }, on(DAY_2));
				await google.deleteEvent(HOME, id);
				await send();
				await read();
				await answer(id, keep);
				await send();
				await read();

				assert.deepEqual(await shown(), left);
			});
		}

		it("makes it again when it went after a change that didn't get there", async () => {
			const id = await arrived();
			await update(id, { summary: "Mine" });
			await google.failNext({ method: "PATCH", with: "LoseRequest" });
			await assert.rejects(send(DELIVERIES));
			await google.deleteEvent(HOME, id);
			await read();
			const made = String((await keepMine(id)).resourceName);

			assert.notEqual(made, id);
			assert.equal((await atGoogle(made)).summary, "Mine");
			assert.deepEqual(await shown(), ["09-01T09:00 Mine"]);
		});

		it("is asked with that reason when a read finds it", async () => {
			const id = await conflict(DAILY);
			await google.deleteEvent(HOME, id);
			await read();

			const { state, reason, baseIcalData } = await openChange(id);
			assert.deepEqual(
				[state, reason, baseIcalData],
				["Conflict", "You had changed it here. This is about every date.", ""],
			);
			assert.equal((await shown()).length, 5);
		});
	});

	describe("about a delete", () => {
		for (const [name, event, query] of [
			["an event", {}, {}],
			["one date", DAILY, on(DAY_2)],
		] as const) {
			const changedMeanwhile = async () => {
				const id = await arrived({ ...event, attendees: [{ email: GUEST }] });
				await remove(id, {}, query);
				await google.changeEvent(HOME, dateOf(id, query), {
					summary: "Theirs",
				});
				await send();
				await assertAsked(
					id,
					CalendarChangeState.Conflict,
					/^You see Google's/,
				);
				return id;
			};

			it(`deletes ${name} that changed at Google when the person says so`, async () => {
				const id = await changedMeanwhile();
				await keepMine(id);

				assert.equal((await atGoogle(dateOf(id, query))).status, "cancelled");
				assert.deepEqual(await mails(), [`Cancellation ${GUEST}`]);
				await assertDone(id);
				await read();
				assert.equal((await shown()).length, name === "an event" ? 0 : 4);
			});

			it(`keeps ${name} that changed at Google when the person says so`, async () => {
				const id = await changedMeanwhile();
				await answer(id, "Theirs");
				await read();

				assert.deepEqual(await writes(), []);
				assert.ok((await shown()).some((date) => date.endsWith("Theirs")));
				assert.equal(await changeOf(id), null);
			});

			it(`never repeats the delete of ${name} that the person took back`, async () => {
				const id = await arrived({ ...event, attendees: [{ email: GUEST }] });
				const before = await shown();
				await remove(id, {}, query);
				await google.failNext({ method: "PATCH", with: "LoseRequest" });
				await assert.rejects(send(DELIVERIES));
				assert.match(
					(await openChange(id)).reason,
					/^Google didn't answer when you deleted it\./,
				);
				await read();
				await answer(id, "Theirs");
				await send();

				assert.deepEqual(await writes(), ["PATCH LoseRequest"]);
				await assertDone(id);
				await read();
				assert.deepEqual(await shown(), before);
				assert.deepEqual(await mails(), []);
				// The date goes along with its series again.
				await google.changeEvent(HOME, id, { summary: "Renamed" });
				await read();
				const renamed = before.map((date) =>
					date.replace("Planning", "Renamed"),
				);
				assert.deepEqual(await shown(), renamed);
			});

			it(`still has ${name} when the delete had arrived that the person took back`, async () => {
				const id = await arrived({ ...event, attendees: [{ email: GUEST }] });
				const before = await shown();
				await remove(id, {}, query);
				await google.failNext({ method: "PATCH", with: "LoseAnswer" });
				await assert.rejects(send(DELIVERIES));
				await answer(id, "Theirs");
				await send();

				await assertAsked(id, CalendarChangeState.Conflict, /did arrive/);
				await read();
				assert.deepEqual(await shown(), before);
				const made = String((await keepMine(id)).resourceName);
				await assertDone(made);
				await read();
				assert.deepEqual(await shown(), before);
				assert.deepEqual(await mails(), [
					`Cancellation ${GUEST}`,
					`Invitation ${GUEST}`,
				]);
			});
		}
	});

	describe("about a change that didn't get there", () => {
		it("drops a changed event", async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			await google.failNext({ method: "PATCH", with: "LoseRequest" });
			await assert.rejects(send(DELIVERIES));
			await answer(id, "Theirs");
			await read();

			assert.equal(await changeOf(id), null);
			assert.deepEqual(await shown(), ["09-01T09:00 Planning"]);
		});

		it("drops a new event that Google never had", async () => {
			const id = await create(guests(GUEST));
			await google.failNext({
				path: "/events",
				with: "LoseRequest",
				times: DELIVERIES,
			});
			await sendUntilGivenUp();
			const { reason } = await openChange(id);
			assert.equal(reason, "Google didn't answer. Only you can see it.");
			const { statusCode } = await answer(id, "Theirs");

			assert.equal(statusCode, 204);
			assert.equal(await changeOf(id), null);
			assert.deepEqual(await shown(), []);
			assert.deepEqual(await writes(), []);
		});

		it("takes a new event back out that had arrived, and mails nobody", async () => {
			const id = await create(guests(GUEST));
			await google.failNext({ method: "POST", with: "LoseAnswer" });
			await assert.rejects(send(DELIVERIES));
			await answer(id, "Theirs");
			await send();
			await read();

			assert.equal((await atGoogle(id)).status, "cancelled");
			assert.deepEqual(await shown(), []);
			assert.deepEqual(await mails(), []);
			await assertDone(id);
		});

		it("keeps a new event whose delete didn't get there", async () => {
			const id = await create();
			await google.failNext({ method: "POST", with: "LoseRequest" });
			await assert.rejects(send());
			await remove(id);
			await google.failNext({
				path: "/events",
				with: "LoseRequest",
				times: DELIVERIES,
			});
			await sendUntilGivenUp();
			await answer(id, "Theirs");
			await send();

			assert.equal((await atGoogle(id)).summary, "Lunch");
			await assertDone(id);
			await read();
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
		});

		it("asks before it goes over a change of Google's in the same place", async () => {
			const id = await arrived();
			await update(id, { summary: "Mine" });
			await google.failNext({
				path: "/events",
				with: "LoseRequest",
				times: DELIVERIES,
			});
			await sendUntilGivenUp();
			await google.changeEvent(HOME, id, { summary: "Theirs" });
			await keepMine(id);

			await assertAsked(id, CalendarChangeState.Conflict, /also changed/);
			assert.deepEqual(await writes(), []);
			await keepMine(id);
			assert.equal((await atGoogle(id)).summary, "Mine");
		});
	});

	it("goes on top of what the calendar shows, also after Google refused it", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine" });
		await google.failNext({
			method: "PATCH",
			with: { status: 403, reason: "requiredAccessLevel" },
		});
		await send();
		const { state, attempt } = await openChange(id);
		assert.deepEqual([state, attempt], ["Refused", undefined]);
		await google.changeEvent(HOME, id, { summary: "Theirs", location: "Hall" });
		await read();
		assert.equal((await inRemit(id))?.summary, "Theirs");
		await keepMine(id);

		const { summary, location } = await atGoogle(id);
		assert.deepEqual([summary, location], ["Mine", "Hall"]);
		await assertDone(id);
	});

	it("sends a change again that nobody can tell about, and says what that can do", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: "LoseRequest" });
		await assert.rejects(send());
		await google.changeEvent(HOME, id, { location: "Room 2" });
		await send(2);
		assert.equal(
			(await openChange(id)).reason,
			"Google's answer got lost, so Remit can't tell if your change arrived. If you keep yours, your guests may get a second mail.",
		);
		await keepMine(id);

		const { summary, location } = await atGoogle(id);
		assert.deepEqual([summary, location], ["Retro", "Room 2"]);
		assert.deepEqual(await mails(), [`Update ${GUEST}`]);
		await assertDone(id);
	});

	it("drops a change that Google refused, also in a calendar that can't be changed", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine" });
		await google.failNext({
			method: "PATCH",
			with: { status: 403, reason: "requiredAccessLevel" },
		});
		await send();
		const { accountConfigId } = w.account;
		await commit({
			kind: "UpdateCollection",
			accountConfigId,
			calendarId: calendar.calendarId,
			patch: { readOnly: true },
		});

		await assert.rejects(answer(id, "Mine"), /read_only_calendar/);
		await answer(id, "Theirs");
		assert.equal(await changeOf(id), null);
		assert.deepEqual(await shown(), ["09-01T09:00 Planning"]);
	});

	it("makes a kept event once, also when the database was put back after it", async () => {
		const id = await arrived({ attendees: [{ email: GUEST }] });
		await update(id, { summary: "Mine" });
		await google.deleteEvent(HOME, id);
		await send();
		const object = await inRemit(id);
		const change = await openChange(id);
		assert.ok(object);
		const made = String((await keepMine(id)).resourceName);
		const [sent, mailed] = [await writes(), await mails()];

		await commit(await eventWrite(change, object.icalData), putChange(change));
		const again = await answer(id, "Mine");
		await send();
		assert.equal(again.resourceName, made);
		assert.deepEqual([await writes(), await mails()], [sent, mailed]);
		assert.deepEqual(await shown(), ["09-01T09:00 Mine"]);
	});

	it("is in the list with its next date, and not while its calendar is off", async () => {
		const id = await conflict(DAILY, on(DAY_2));
		const [item, ...others] = await waiting();
		assert.deepEqual(others, []);
		assert.equal(item?.calendarObjectId, idOf(id));
		assert.equal(item?.summary, "Theirs");
		assert.equal(item?.start, "2026-09-02T11:00:00+02:00");
		const { change } = item as { change: Record<string, unknown> };
		assert.equal(change.state, "Conflict");
		assert.equal(change.atProvider, true);
		assert.equal("icalData" in change, false);

		await turn(false);
		assert.deepEqual(await waiting(), []);
		await turn(true);
		await answer(id, "Mine");
		assert.deepEqual(await waiting(), []);
	});

	for (const [name, count, start] of [
		["is over", 5, "2026-01-05"],
		["goes on", 0, new Date().toISOString().slice(0, 10)],
	] as const) {
		it(`shows the right date of a whole series that ${name}`, async () => {
			const id = await conflict({
				start: { dateTime: "2026-01-01T09:00:00Z", timeZone: "UTC" },
				end: { dateTime: "2026-01-01T23:00:00Z", timeZone: "UTC" },
				recurrence: [`RRULE:FREQ=DAILY${count ? `;COUNT=${count}` : ""}`],
			});
			const [item] = await waiting();
			assert.equal(item?.calendarObjectId, idOf(id));
			const date = String(item?.start).slice(0, 10);
			if (count) assert.equal(date, start);
			else assert.ok(date >= start);
		});
	}
});
