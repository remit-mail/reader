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
import type { ProcessContext } from "../context.js";
import { processEvent } from "../processor.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { putChangeBack } from "./send-calendar-change.js";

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

const listed = async (): Promise<Record<string, unknown>[]> => {
	const { items } = await api(
		"CalendarChangeOperations_listOpenCalendarChanges",
		{},
	);
	return items as Record<string, unknown>[];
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

const writes = async (): Promise<string[]> =>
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

/** The change is over, and says why it didn't get there. */
const assertPutBack = async (
	eventId: string,
	reason: RegExp,
): Promise<CalendarChangeItem> => {
	const change = await openChange(eventId);
	assert.equal(change.state, CalendarChangeState.PutBack);
	assert.match(change.reason, reason);
	const before = await writes();
	await send();
	await read();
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
	const _HOUR = 3600;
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

	it("doesn't go over an event of somebody else with that id", async () => {
		await google.addEvent(HOME, { id: eventId, summary: "Theirs", ...NOON });
		await save();
		await send();

		await assertPutBack(eventId, /already at Google/);
		assert.equal((await atGoogle(eventId)).summary, "Theirs");
		assert.deepEqual(await writes(), []);
		assert.equal((await inRemit(eventId))?.summary, "Theirs");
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

	it("sends nothing once the calendar is turned off, and puts it back", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		beforeCommit = async () => {
			beforeCommit = nothing;
			await turn(false);
		};
		await send();

		assert.deepEqual(await writes(), []);
		assert.equal((await openChange(id)).state, "PutBack");
	});

	it("asks Google nothing more once the account was removed after the job read it", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		let asked = 0;
		beforeCommit = async () => {
			beforeCommit = nothing;
			const { accountId } = w.account;
			await w.client.account.markRemoved(accountId, Date.now());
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
});

describe("a change that is put back", () => {
	it("shows Google's version when both sides changed the event", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine", location: "Room 4" });
		await google.changeEvent(HOME, id, { summary: "Theirs" });
		await send();

		const change = await assertPutBack(id, /also changed at Google/);
		assert.deepEqual(await writes(), []);
		assert.equal((await inRemit(id))?.summary, "Theirs");
		assert.match(change.icalData, /Mine/);
		assert.match(change.baseIcalData, /Planning/);
	});

	it("doesn't keep one date of a series apart from it after that", async () => {
		const id = await arrived(DAILY);
		await update(id, { summary: "Mine" }, on(DAY_2));
		await google.changeEvent(HOME, id, { summary: "Theirs" });
		await send();
		await assertPutBack(id, /also changed/);
		await read();
		await google.changeEvent(HOME, id, { summary: "Renamed" });
		await read();

		assert.ok((await shown()).includes("09-02T09:00 Renamed"));
	});

	it("goes from the calendar when Google deleted the event", async () => {
		const id = await arrived();
		await update(id, { summary: "Mine" });
		await google.deleteEvent(HOME, id);
		await send();

		const change = await assertPutBack(id, /was deleted at Google/);
		assert.match(change.icalData, /Mine/);
		assert.equal(await inRemit(id), null);
	});

	it("brings a deleted event back when it changed at Google", async () => {
		const id = await arrived();
		await remove(id);
		await google.changeEvent(HOME, id, { summary: "Theirs" });
		await send();

		await assertPutBack(id, /also changed at Google/);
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

		const change = await assertPutBack(id, /not change it/);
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
		const isRefused = async (eventId: string): Promise<void> => {
			const change = await assertPutBack(eventId, /^Google said: /);
			assert.equal(change.attempt, undefined);
			assert.equal((await atGoogle(eventId)).attendees, undefined);
			assert.deepEqual(await mails(), []);
		};
		const refused = async (): Promise<string> => {
			const id = await create(guests(GUEST));
			await refuseGuests();
			await send();
			return id;
		};

		it("says why, and shows the event as Google has it", async () => {
			const id = await refused();

			await isRefused(id);
			assert.deepEqual(await writes(), ["POST 200", "PATCH 400"]);
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
			assert.doesNotMatch((await inRemit(id))?.icalData ?? "", /ATTENDEE/);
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

		it("invites nobody when Google stays too busy for them", async () => {
			const id = await create(guests(GUEST));
			await google.failNext({
				method: "PATCH",
				with: { status: 403, reason: "rateLimitExceeded" },
				times: DELIVERIES,
			});
			await sendUntilGivenUp();
			await assertPutBack(id, /didn't answer/);
			assert.deepEqual(await mails(), []);
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
		});
	});

	it("says that an event can't be read, also when it's a delete", async () => {
		const id = await arrived(DAILY);
		await remove(id);
		await google.changeEvent(HOME, id, UNKNOWN_ZONE);
		await send();

		await assertPutBack(id, /can't read this/);
		assert.deepEqual(await writes(), []);
		assert.equal((await shown()).length, 5);
	});

	describe("because Google doesn't answer", () => {
		const isAway = (times = DELIVERIES) =>
			google.failNext({ path: "/events", times, with: "LoseRequest" });

		it("shows what Google had", async () => {
			const id = await arrived({ attendees: [{ email: GUEST }] });
			await update(id, { summary: "Retro" });
			await isAway();
			await sendUntilGivenUp();

			const change = await assertPutBack(id, /^Google didn't answer\.$/);
			assert.deepEqual(await shown(), ["09-01T09:00 Planning"]);
			assert.match(change.icalData, /Retro/);
			assert.deepEqual(await mails(), []);
		});

		it("shows it after all when a read finds it at Google", async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			await google.failNext({ method: "PATCH", with: "LoseAnswer" });
			await assert.rejects(send(DELIVERIES));
			assert.deepEqual(await shown(), ["09-01T09:00 Planning"]);
			await read();

			assert.deepEqual(await shown(), ["09-01T09:00 Retro"]);
		});

		it("takes a new event out of view", async () => {
			const id = await create();
			await isAway();
			await sendUntilGivenUp();

			await assertPutBack(id, /didn't answer/);
			assert.deepEqual(await shown(), []);
		});

		it("makes a new event once when the person saves it again with its id", async () => {
			const eventId = "lunch1";
			await create({ eventId, ...guests(GUEST) });
			await google.failNext({ method: "POST", with: "LoseAnswer" });
			await assert.rejects(send(DELIVERIES));
			await create({ eventId, ...guests(GUEST) });
			await send();

			assert.equal(
				(await writes()).filter((w) => w.startsWith("POST")).length,
				1,
			);
			assert.deepEqual(await shown(), ["09-01T09:00 Lunch"]);
		});

		it("stays out of view when the person deleted it meanwhile", async () => {
			const id = await create();
			await google.failNext({ method: "POST", with: "LoseRequest" });
			await assert.rejects(send());
			await remove(id);
			await isAway();
			await sendUntilGivenUp();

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
			assert.equal((await openChange(id)).state, "PutBack");
		});

		it("brings a deleted date back without keeping it apart from its series", async () => {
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

		it("can be put back by a dead-letter queue", async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			const { client, log } = jobContext();
			await putChangeBack(client, lastJob(), log);
			const left = await openChange(id);
			assert.equal(left.state, "PutBack");

			await putChangeBack(client, lastJob(), log);
			assert.deepEqual(await openChange(id), left);
		});
	});
});

/** The event with this text, as the API stores it beside a change. */
const _eventWrite = async (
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

describe("a change without a sign-in or a calendar to send it", () => {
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
		it(`is put back at once when ${name}`, async () => {
			const id = await arrived();
			await update(id, { summary: "Retro" });
			await turnOff();
			await send();

			assert.equal((await openChange(id)).state, "PutBack");
			assert.equal((await inRemit(id))?.summary, "Planning");
			assert.deepEqual(await writes(), []);
		});
	}
});

it("is in the list until it arrived, and stays there when it was put back", async () => {
	const id = await arrived(DAILY);
	await update(id, { summary: "Mine" }, on(DAY_2));
	const [onItsWay] = await listed();
	assert.equal(onItsWay?.state, "Pending");
	await google.changeEvent(HOME, id, { summary: "Theirs" });
	await send();

	const [item, ...others] = await listed();
	assert.deepEqual(others, []);
	assert.equal(item?.calendarObjectId, idOf(id));
	assert.equal(item?.summary, "Mine");
	assert.equal(item?.start, "2026-09-02T11:00:00+02:00");
	assert.equal(item?.state, "PutBack");
	assert.match(String(item?.reason), /also changed at Google/);
});
