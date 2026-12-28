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
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
} from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import { AccountService, CalendarChangeState } from "@remit/domain-enums";
import { type RunningFakeGoogle, startFakeGoogle } from "@remit/fake-google";
import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import {
	connectProvider,
	type ListedProvider,
	RefreshTokenError,
} from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { googlePlugin } from "./provider.js";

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
const DAILY = { ...NOON, recurrence: ["RRULE:FREQ=DAILY;COUNT=5"] };
const DELIVERIES = 3;

type Answer = Record<string, unknown> & { statusCode?: number };
type GoogleEvent = Awaited<ReturnType<RunningFakeGoogle["addEvent"]>>;

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let google: RunningFakeGoogle;
let calendar: CalendarCollectionItem;
let accessToken: string;
/** Runs right before a job's save goes to the stand-in. */
let beforeSave: () => Promise<unknown>;
let tokens: ProcessContext["oauth"]["getAccessToken"];

before(async () => {
	store = await openStore(async () => [connectProvider(googlePlugin)]);
});
after(() => store.close());

const nothing = async (): Promise<undefined> => undefined;

const provider = (): ListedProvider => {
	const listed = connectProvider(googlePlugin, undefined, {
		calendarApi: `${google.origin}/calendar/v3`,
	});
	const { calendar } = listed.provider;
	assert.ok(calendar);
	const { save } = calendar;
	calendar.save = async (...request) => {
		await beforeSave();
		return save(...request);
	};
	return listed;
};

const jobContext = (): ProcessContext =>
	w.ctx({
		oauth: { getAccessToken: (request) => tokens(request) },
		client: { ...w.client, providers: async () => [provider()] },
	});

beforeEach(async () => {
	beforeSave = nothing;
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
				remoteAddress: OWN,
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

/** The changes on their way and those that were put back, as the app reads them. */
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

/** The event is as Google has it, and nothing sends the change again. */
const assertPutBack = async (
	eventId: string,
	reason: RegExp,
): Promise<void> => {
	const change = await openChange(eventId);
	assert.equal(change.state, CalendarChangeState.PutBack);
	assert.match(change.reason, reason);
	const before = await writes();
	await send();
	assert.deepEqual(await writes(), before);
	await read();
	const event = await atGoogle(eventId);
	const isThere = event.id !== undefined && event.status !== "cancelled";
	assert.equal(
		(await inRemit(eventId))?.summary,
		isThere ? event.summary : undefined,
	);
};

describe("a change that reaches Google", () => {
	it("makes a new event once, and invites its guests once", async () => {
		const id = await create(guests(GUEST));
		await send();
		await send();

		assert.deepEqual(await writes(), ["POST 200"]);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
		await assertDone(id);
		assert.equal((await inRemit(id))?.icalUid, (await atGoogle(id)).iCalUID);
	});

	it("sends only what the person changed, and takes over the rest", async () => {
		const id = await arrived({
			location: "Room 1",
			attendees: [{ email: GUEST }],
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

		await assertDone(id);
		const event = await atGoogle(id);
		assert.deepEqual([event.summary, event.location], ["Retro", "Room 2"]);
		assert.deepEqual(
			event.attendees?.map(
				({ email, responseStatus }) => `${email} ${responseStatus}`,
			),
			[
				`${GUEST} accepted`,
				`${OTHER} needsAction`,
				"new@example.org needsAction",
			],
		);
		assert.match((await inRemit(id))?.icalData ?? "", /^LOCATION:Room 2\r$/m);
	});

	it("deletes an event, and deletes and changes one date alone", async () => {
		const [gone, daily] = [await arrived(), await arrived(DAILY)];
		await remove(gone);
		await send();
		await remove(daily, {}, on(DAY_2));
		await send();
		await update(daily, { summary: "Later" }, on(DAY_3));
		await send();
		await read();

		assert.equal((await atGoogle(gone)).status, "cancelled");
		assert.deepEqual(await shown(), [
			"09-01T09:00 Planning",
			"09-03T09:00 Later",
			"09-04T09:00 Planning",
			"09-05T09:00 Planning",
		]);
	});

	it("moves a series in one write, and reads the calendar in full after it", async () => {
		const id = await arrived(DAILY);
		await update(
			id,
			{ start: "2026-09-01T12:00:00Z", end: "2026-09-01T13:00:00Z" },
			{ scope: "All" },
		);
		await send();

		assert.deepEqual(await writes(), ["PATCH 200"]);
		assert.equal((await row()).syncCursor, "");
		await read();
		assert.equal((await shown())[0], "09-01T12:00 Planning");
	});

	it("sends the last answer about an event whose first edit is still on its way", async () => {
		const id = await arrived();
		await update(id, { summary: "First" });
		const first = lastJob();
		beforeSave = async () => {
			beforeSave = nothing;
			await google.changeEvent(HOME, id, { location: "Room 2" });
			await update(id, { description: "Second" });
			await assert.rejects(send(), /earlier change/);
		};
		await deliver(first);
		assert.equal((await openChange(id)).state, "Pending");
		await send(2);

		await assertDone(id);
		const { summary, description, location } = await atGoogle(id);
		assert.deepEqual(
			[summary, description, location],
			["First", "Second", "Room 2"],
		);
	});

	it("deletes the whole event while a change of one date is on its way", async () => {
		const id = await arrived(DAILY);
		await update(id, { summary: "Later" }, on(DAY_2));
		const first = lastJob();
		beforeSave = async () => {
			beforeSave = nothing;
			await remove(id);
		};
		await deliver(first);
		await send();

		await assertDone(id);
		assert.equal((await atGoogle(id)).status, "cancelled");
	});

	it("goes out again when its job was lost", async () => {
		const id = await arrived();
		w.queue.sent.length = 0;
		await update(id, { summary: "Retro" });
		await read();
		assert.equal(queuedOf("PUSH_CALENDAR_CHANGE").length, 1);
		const now = Date.now() + 11 * 60_000;
		mock.timers.enable({ apis: ["Date"], now });
		try {
			await read();
		} finally {
			mock.timers.reset();
		}
		assert.equal(queuedOf("PUSH_CALENDAR_CHANGE").length, 2);
		await send();
		await assertDone(id);
	});
});

describe("an answer that gets lost", () => {
	const made = {
		"a new event": () => create(guests(GUEST)),
		"a save": async () => {
			const id = await arrived({ attendees: [{ email: GUEST }] });
			await update(id, {
				start: "2026-09-01T11:00:00Z",
				end: "2026-09-01T12:00:00Z",
			});
			return id;
		},
		"a delete": async () => {
			const id = await arrived({ attendees: [{ email: GUEST }] });
			await remove(id);
			return id;
		},
		"a delete of one date": async () => {
			const id = await arrived({ ...DAILY, attendees: [{ email: GUEST }] });
			await remove(id, {}, on(DAY_2));
			return id;
		},
	};
	for (const [what, make] of Object.entries(made)) {
		for (const lost of ["LoseAnswer", "LoseRequest"] as const) {
			it(`of ${what} sends nothing twice after a ${lost}`, async () => {
				const id = await make();
				const method = what === "a new event" ? "POST" : "PATCH";
				await google.failNext({ method, with: lost });
				await assert.rejects(send());
				await send(2);

				assert.deepEqual(await writes(), [`${method} ${lost}`]);
				assert.equal((await mails()).length, lost === "LoseAnswer" ? 1 : 0);
				if (lost === "LoseAnswer") await assertDone(id);
				else await assertPutBack(id, /didn't answer|isn't at Google/);
			});
		}
	}

	it("of a new event still sends what the person changed since", async () => {
		const id = await create(guests(GUEST));
		await google.failNext({ method: "POST", with: "LoseAnswer" });
		await assert.rejects(send());
		const first = lastJob();
		await update(id, { summary: "Retro" });

		await deliver(first, 2);
		await send();

		assert.equal((await atGoogle(id)).summary, "Retro");
		assert.deepEqual(await writes(), ["POST LoseAnswer", "PATCH 200"]);
		await assertDone(id);
	});

	it("doesn't undo what somebody at Google did since", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });
		await assert.rejects(send());
		await google.changeEvent(HOME, id, { summary: "Planning" });
		await send(2);
		assert.deepEqual(await writes(), ["PATCH LoseAnswer"]);
		await assertPutBack(id, /didn't answer/);
	});
});

describe("a change that is put back", () => {
	it("because somebody at Google changed the same thing first", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await google.changeEvent(HOME, id, { summary: "Theirs" });
		await send();
		await assertPutBack(id, /also changed at Google/);
	});

	it("because somebody at Google deleted the event", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await google.changeEvent(HOME, id, { status: "cancelled" });
		await send();
		await assertPutBack(id, /isn't at Google/);
	});

	it("because Google refuses it, and gives way to the next edit", async () => {
		const id = await arrived();
		await google.failNext({
			method: "PATCH",
			with: { status: 400, reason: "invalid" },
		});
		await update(id, { summary: "Retro" });
		await send();
		await assertPutBack(id, /Google said/);
		const [{ change, summary } = {}] = await listed();
		assert.deepEqual(
			[(change as { state: string }).state, summary],
			["PutBack", "Planning"],
		);
		await update(id, { summary: "Again" });
		await send();
		await assertDone(id);
	});

	it("also when it was a delete, or a new event", async () => {
		const id = await arrived();
		await google.failNext({
			method: "PATCH",
			with: { status: 400, reason: "invalid" },
		});
		await remove(id);
		await send();
		await assertPutBack(id, /Google said/);
		await google.failNext({
			method: "POST",
			with: { status: 400, reason: "invalid" },
		});
		const fresh = await create();
		await send();
		await assertPutBack(fresh, /Google said/);
		assert.deepEqual(
			(await listed()).map(({ summary }) => summary),
			["Planning", "Lunch"],
		);
	});

	it("says nothing of a new event that the person deleted again", async () => {
		const id = await create();
		await google.failNext({ method: "POST", with: "LoseRequest" });
		await assert.rejects(send());
		const first = lastJob();
		await remove(id);
		assert.deepEqual(await listed(), []);
		await deliver(first, 2);
		await send();
		await assertDone(id);
	});

	it("because the sign-in ended, or the calendar is off", async () => {
		const [one, other] = [await arrived(), await arrived()];
		await update(one, { summary: "Retro" });
		tokens = async () => {
			throw new RefreshTokenError({
				kind: "reauth-required",
				code: "invalid_grant",
			});
		};
		await send();
		assert.match((await openChange(one)).reason, /sign-in .* ended/);
		tokens = async () => ({ accessToken, expiresAt: 0, grantedScopes: [] });
		await w.client.account.update(w.account.accountId, {
			oauthRefreshTokenHash: await encryptRefreshToken(
				"refresh",
				w.client.secrets,
			),
		});
		await update(other, { summary: "Retro" });
		await turn(false);
		await send();
		assert.match((await openChange(other)).reason, /turned off/);
		assert.deepEqual(await writes(), []);
		assert.equal((await inRemit(other))?.summary, "Planning");
	});

	it("only after every try, when Google surely did nothing", async () => {
		const busy = { status: 429, reason: "rateLimitExceeded" };
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await google.failNext({ method: "PATCH", with: busy });
		await assert.rejects(send(1));
		await send(2);
		await assertDone(id);
		await update(id, { summary: "Again" });
		for (let delivery = 1; delivery <= DELIVERIES; delivery += 1) {
			await google.failNext({ method: "PATCH", with: busy });
			await assert.rejects(send(delivery));
		}
		await assertPutBack(id, /didn't answer/);
	});

	it("shows what Google changed while it was on its way", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await google.changeEvent(HOME, id, {
			location: "Room 2",
			summary: "Theirs",
		});
		await read();
		assert.equal((await inRemit(id))?.summary, "Retro");
		await turn(false);
		await send();
		assert.equal((await inRemit(id))?.summary, "Theirs");
	});
});
