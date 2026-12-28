import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { handlers } from "@remit/backend/handlers";
import { waitingInvitationName } from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarSuggestionItem,
} from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	AccountService,
	CalendarInviteMethod,
	CalendarSuggestionSource,
	CalendarSuggestionState,
	ZoneCertainty,
} from "@remit/domain-enums";
import { type RunningFakeGoogle, startFakeGoogle } from "@remit/fake-google";
import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import { connectProvider } from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { googlePlugin } from "./provider.js";

/**
 * An answer to an invitation from the mail to the stand-in for Google, over the
 * real store: what Google gets, whom it mails, and what the person sees.
 */

const OWN = "ada@example.com";
const HOST = "host@example.org";
const HOME = { account: OWN };
const AMSTERDAM = "Europe/Amsterdam";
const UID = "planning@example.org";
const NOON = {
	start: { dateTime: "2027-09-01T09:00:00Z", timeZone: AMSTERDAM },
	end: { dateTime: "2027-09-01T10:00:00Z", timeZone: AMSTERDAM },
};
const LATER = {
	start: { dateTime: "2027-09-02T09:00:00Z", timeZone: AMSTERDAM },
	end: { dateTime: "2027-09-02T10:00:00Z", timeZone: AMSTERDAM },
};
const UNKNOWN_ZONE = {
	start: { dateTime: "2027-09-01T09:00:00", timeZone: "BST" },
	end: { dateTime: "2027-09-01T10:00:00", timeZone: "BST" },
};
const WEEKLY = "RRULE:FREQ=WEEKLY;COUNT=3";
const UNREADABLE = { ...UNKNOWN_ZONE, recurrence: [WEEKLY] };

const { Accepted, Declined, Pending, Tentative } = CalendarSuggestionState;

type Answer = Record<string, unknown> & { statusCode?: number };
type GoogleEvent = Awaited<ReturnType<RunningFakeGoogle["addEvent"]>>;

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let google: RunningFakeGoogle;
let calendar: CalendarCollectionItem;
let own: CalendarCollectionItem;
let accessToken: string;

before(async () => {
	store = await openStore(async () => [connectProvider(googlePlugin)]);
});
after(() => store.close());

const jobContext = (): ProcessContext =>
	w.ctx({
		oauth: {
			getAccessToken: async () => ({
				accessToken,
				expiresAt: 0,
				grantedScopes: [],
			}),
		},
		client: w.client,
	});

beforeEach(async () => {
	google = await startFakeGoogle();
	await google.addAccount({ email: OWN, timeZone: AMSTERDAM });
	accessToken = await google.accessToken(OWN);
	w = await store.world();
	const listed = connectProvider(googlePlugin, undefined, {
		calendarApi: `${google.origin}/calendar/v3`,
	});
	w.client = { ...w.client, providers: async () => [listed] };
	const { accountConfigId, accountId } = w.account;
	await w.client.account.update(accountId, {
		email: OWN,
		provider: "google",
		oauthRefreshTokenHash: await encryptRefreshToken(
			"refresh",
			w.client.secrets,
		),
		syncedServices: [AccountService.Mail, AccountService.Calendar],
	});
	own = await w.client.calendarCollection.create({
		accountConfigId,
		urlSegment: "default",
		displayName: "Calendar",
	});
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
	const connected = (
		await w.client.calendarCollection.listByAccountConfig(accountConfigId)
	).find(({ remoteCalendarId }) => remoteCalendarId === OWN);
	assert.ok(connected);
	calendar = connected;
	await read();
});

afterEach(() => google.close());

const deliver = (job: Parameters<typeof processEvent>[0]): Promise<void> =>
	processEvent(job, jobContext(), 1, async () => 3);

const read = (): Promise<void> =>
	deliver({
		type: "SYNC_CALENDAR",
		eventId: "read",
		timestamp: Date.now(),
		accountId: w.account.accountId,
		accountConfigId: w.account.accountConfigId,
		calendarId: calendar.calendarId,
	});

const jobs = () =>
	w.queue.sent
		.map(({ body }) => body)
		.filter(
			({ type }) => type === "PUSH_CALENDAR_CHANGE",
		) as unknown as PushCalendarChangeEvent[];

const send = async (): Promise<void> => {
	const job = jobs().at(-1);
	assert.ok(job);
	await deliver(job);
};

const api = (
	operation: keyof typeof handlers,
	request: Record<string, unknown>,
): Promise<Answer> => {
	const handle = handlers[operation] as unknown as (
		context: unknown,
		event: unknown,
	) => Promise<Answer>;
	const { accountConfigId } = w.account;
	return handle(
		{ request },
		{
			client: w.client,
			config: {},
			identity: { kind: "user", accountConfigId, sub: "ada", email: OWN },
		},
	);
};

const invitation = ({ start = NOON.start, end = NOON.end, rule = "" } = {}) => {
	const at = (dateTime: string) => dateTime.replace(/[-:]/g, "");
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example//Test//EN",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		`UID:${UID}`,
		"DTSTAMP:20260801T000000Z",
		`DTSTART:${at(start.dateTime)}`,
		`DTEND:${at(end.dateTime)}`,
		...(rule ? [rule] : []),
		"SUMMARY:Planning",
		`ORGANIZER:mailto:${HOST}`,
		`ATTENDEE;PARTSTAT=ACCEPTED:mailto:${HOST}`,
		`ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${OWN}`,
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
};

/** A mail with an invitation came in. */
const mailed = async (
	icalData = invitation(),
	sequence = 0,
	method: CalendarSuggestionItem["method"] = CalendarInviteMethod.Request,
): Promise<string> => {
	const inbox = await w.folder(`INBOX-${sequence}`);
	const { messageId } = await w.message(inbox);
	const { suggestionId } = await w.client.calendarSuggestion.put({
		accountConfigId: w.account.accountConfigId,
		messageId,
		bodyPartId: "part-1",
		icalUid: UID,
		sequence,
		method,
		source: CalendarSuggestionSource.IcalendarPart,
		summary: "Planning",
		dtStart: NOON.start.dateTime,
		dtEnd: NOON.end.dateTime,
		endsAtUtc: NOON.end.dateTime,
		allDay: false,
		location: "",
		organizer: HOST,
		zoneCertainty: ZoneCertainty.Explicit,
		icalData,
	});
	return suggestionId;
};

const invited = (event: object = {}, hidden = false): Promise<GoogleEvent> =>
	google.addEvent(
		HOME,
		{
			summary: "Planning",
			iCalUID: UID,
			organizer: { email: HOST },
			attendees: [
				{ email: HOST, responseStatus: "accepted", organizer: true },
				{ email: OWN, responseStatus: "needsAction" },
			],
			...NOON,
			...event,
		},
		{ hidden },
	);

const onCard =
	(verb: "accept" | "decline" | "reopen") =>
	(suggestionId: string, requestBody = {}): Promise<Answer> =>
		api(
			`CalendarSuggestionActionOperations_${verb}CalendarSuggestion` as keyof typeof handlers,
			{ params: { suggestionId }, requestBody },
		);
const accept = (
	suggestionId: string,
	body: object = {},
	calendarId = calendar.calendarId,
) => onCard("accept")(suggestionId, { calendarId, ...body });
const decline = onCard("decline");
const takeBack = onCard("reopen");

/** What the person does with the event itself, in the calendar. */
const onEvent = async (
	verb: "update" | "delete",
	{ id }: { id: string },
	requestBody = {},
	query = {},
): Promise<void> => {
	const { calendarId } = calendar;
	const answer = await api(
		`CalendarEventDetailOperations_${verb}CalendarEvent`,
		{
			params: { calendarObjectId: deriveCalendarObjectId(calendarId, id) },
			query: { calendarId, ...query },
			headers: {},
			requestBody,
		},
	);
	assert.ok((answer.statusCode ?? 200) < 300, JSON.stringify(answer));
};
const SECOND_DATE = { scope: "This", recurrenceId: "2027-09-08T09:00:00Z" };

const cardOf = (suggestionId: string): Promise<CalendarSuggestionItem> =>
	w.client.calendarSuggestion.get(w.account.accountConfigId, suggestionId);

/** What the card says when the person opens the mail again. */
const shownOn = async (suggestionId: string) => {
	const { messageId } = await cardOf(suggestionId);
	const { items } = (await api(
		"MessageCalendarSuggestionOperations_listMessageCalendarSuggestions",
		{ params: { messageId } },
	)) as unknown as {
		items: { state: string; answersIn?: string }[];
	};
	const [card] = items;
	assert.ok(card);
	return card;
};

const inRemit = (
	{ id }: { id: string },
	{ calendarId } = calendar,
): Promise<CalendarObjectItem | null> =>
	w.client.calendarObject.findByResourceName(calendarId, id);

const STAND_IN = { id: waitingInvitationName(UID) };

const changes = (): Promise<CalendarChangeItem[]> =>
	w.client.calendarStore.repos.calendarChange.list(w.account.accountConfigId);

const answerAtGoogle = async ({ id }: { id: string }): Promise<unknown> => {
	const response = await fetch(
		`${google.origin}/calendar/v3/calendars/${OWN}/events/${id}`,
		{ headers: { authorization: `Bearer ${accessToken}` } },
	);
	const { attendees, status } = (await response.json()) as GoogleEvent;
	const mine = attendees?.find(({ email }) => email === OWN);
	return `${status} ${mine?.responseStatus}`;
};

const writes = async (): Promise<string[]> =>
	(await google.requests())
		.filter(({ method }) => method !== "GET")
		.map(({ method, status }) => `${method} ${status}`);

const mails = async (): Promise<string[]> =>
	(await google.messages()).map(({ kind, to }) => `${kind} ${to}`);

/** What the calendar draws, over all calendars. */
const drawn = async (): Promise<string[]> => {
	const { items } = (await api("CalendarEventOperations_listCalendarEvents", {
		query: {
			from: "2027-09-01T00:00:00Z",
			to: "2027-09-04T00:00:00Z",
		},
	})) as unknown as { items: { start: string; summary: string }[] };
	return items.map(({ start, summary }) => `${start.slice(5, 10)} ${summary}`);
};

const refused = (answer: Answer): unknown => [
	answer.statusCode,
	(answer.body as { code: string }).code,
];

const assertAnswered = async (
	event: { id: string },
	suggestionId: string,
	state: string,
): Promise<void> => {
	const pending = (await changes()).filter(({ state }) => state === "Pending");
	assert.deepEqual(pending, []);
	assert.equal(await inRemit(STAND_IN), null);
	const card = await cardOf(suggestionId);
	assert.equal(card.state, state);
	assert.equal(
		card.acceptedCalendarObjectId,
		deriveCalendarObjectId(calendar.calendarId, event.id),
	);
	assert.deepEqual(await drawn(), ["09-01 Planning"]);
};

describe("an answer to an invitation whose event is in the calendar", () => {
	for (const [state, run, given] of [
		[Accepted, (id: string) => accept(id), "accepted"],
		[Tentative, (id: string) => accept(id, { answer: Tentative }), "tentative"],
		[Declined, (id: string) => decline(id), "declined"],
	] as const) {
		it(`tells the organizer once: ${given}`, async () => {
			const event = await invited();
			await read();
			const card = await mailed();
			assert.equal((await shownOn(card)).answersIn, calendar.calendarId);

			assert.equal((await run(card)).state, state);
			await send();

			assert.equal(await answerAtGoogle(event), `confirmed ${given}`);
			assert.deepEqual(await mails(), [`Answer ${HOST}`]);
			assert.deepEqual(await changes(), []);
			assert.equal((await cardOf(card)).state, state);
			await run(card);
			await send();
			assert.deepEqual(await mails(), [`Answer ${HOST}`]);
			assert.deepEqual(await changes(), []);
		});
	}

	it("asks again when Google refuses the answer, and not for one date", async () => {
		const event = await invited({ recurrence: [WEEKLY] });
		await read();
		const card = await mailed(invitation({ rule: WEEKLY }));
		const refuse = () =>
			google.failNext({
				method: "PATCH",
				with: { status: 403, reason: "requiredAccessLevel" },
			});
		await accept(card);
		await refuse();
		await send();

		assert.equal((await cardOf(card)).state, Pending);
		assert.equal((await cardOf(card)).acceptedCalendarObjectId, "");
		assert.deepEqual(await mails(), []);

		await accept(card);
		await send();
		await onEvent("delete", event, {}, SECOND_DATE);
		await refuse();
		await send();
		assert.equal((await changes())[0]?.state, "PutBack");
		assert.equal((await cardOf(card)).state, Accepted);
		assert.deepEqual(await mails(), [`Answer ${HOST}`]);
	});

	it("shows the answer that the person gave at Google at the same moment", async () => {
		const event = await invited();
		await read();
		const card = await mailed();
		await accept(card);
		await google.changeEvent(HOME, event.id, {
			attendees: [
				{ email: HOST, responseStatus: "accepted", organizer: true },
				{ email: OWN, responseStatus: "declined" },
			],
		});
		await send();

		assert.equal((await changes())[0]?.state, "PutBack");
		assert.equal((await cardOf(card)).state, Declined);
		assert.equal(await answerAtGoogle(event), "confirmed declined");
	});

	it("goes through again after the organizer moved the event", async () => {
		const event = await invited();
		await read();
		await accept(await mailed());
		await send();
		await google.changeEvent(HOME, event.id, {
			...LATER,
			attendees: [
				{ email: HOST, responseStatus: "accepted", organizer: true },
				{ email: OWN, responseStatus: "needsAction" },
			],
		});
		// Remit hasn't read that yet, so its event still says accepted.
		await accept(await mailed(invitation(LATER), 1));
		await send();

		assert.equal(await answerAtGoogle(event), "confirmed accepted");
		assert.equal((await mails()).length, 2);
		await read();
		assert.deepEqual(await drawn(), ["09-02 Planning"]);
	});

	it("goes to no other calendar, and corrects nothing", async () => {
		await invited();
		await read();
		const card = await mailed();

		assert.deepEqual(refused(await accept(card, {}, own.calendarId)), [
			400,
			"answer_in_connected_calendar",
		]);
		assert.deepEqual(
			refused(await accept(card, { event: { summary: "Mine" } })),
			[400, "not_organizer"],
		);
		assert.equal((await cardOf(card)).state, Pending);
		assert.deepEqual(await changes(), []);
	});

	it("waits for another change of the event", async () => {
		const event = await invited({ recurrence: [WEEKLY] });
		await read();
		await onEvent("update", event, { answer: "Declined" }, SECOND_DATE);
		const card = await mailed(invitation({ rule: WEEKLY }));
		const before = await changes();

		for (const answer of [accept, decline]) {
			assert.deepEqual(refused(await answer(card)), [409, "change_open"]);
		}
		assert.deepEqual(await changes(), before);
		assert.equal((await cardOf(card)).state, Pending);
		await send();
		await accept(card);
		await send();
		assert.equal(await answerAtGoogle(event), "confirmed accepted");
	});

	it("doesn't bring back an event that the person deletes", async () => {
		const event = await invited();
		await read();
		const card = await mailed();
		await onEvent("delete", event);

		assert.deepEqual(refused(await accept(card)), [409, "change_open"]);
		assert.deepEqual(refused(await decline(card)), [409, "change_open"]);
		assert.equal((await changes())[0]?.kind, "Delete");
	});

	it("is taken back without deleting the event", async () => {
		const event = await invited();
		await read();
		const card = await mailed();
		await accept(card);
		await send();

		assert.equal((await takeBack(card)).state, Pending);
		await send();
		await read();

		assert.equal(await answerAtGoogle(event), "confirmed needsAction");
		assert.ok(await inRemit(event));
		assert.deepEqual(await writes(), ["PATCH 200", "PATCH 200"]);
		assert.deepEqual(await drawn(), ["09-01 Planning"]);
	});
});

describe("an answer that the person gave at Google since", () => {
	it("stays when the one on the card is taken back", async () => {
		const event = await invited();
		await read();
		const card = await mailed();
		await accept(card);
		await send();
		await google.changeEvent(HOME, event.id, {
			attendees: [
				{ email: HOST, responseStatus: "accepted", organizer: true },
				{ email: OWN, responseStatus: "declined" },
			],
		});
		await read();

		assert.equal((await takeBack(card)).state, Pending);

		assert.equal(await answerAtGoogle(event), "confirmed declined");
		assert.deepEqual(await changes(), []);
	});
});

describe("an answer that is there before its event", () => {
	for (const hidden of [true, false]) {
		it(`finds an invitation that Google ${hidden ? "hides" : "just got"}`, async () => {
			const event = await invited({}, hidden);
			const card = await mailed();

			await accept(card);
			assert.deepEqual(await drawn(), ["09-01 Planning"]);
			await send();

			assert.equal(await answerAtGoogle(event), "confirmed accepted");
			assert.deepEqual(await mails(), [`Answer ${HOST}`]);
			await assertAnswered(event, card, Accepted);
			await read();
			await assertAnswered(event, card, Accepted);
		});
	}

	it("can be given again after one that never got to Google", async () => {
		const event = await invited({}, true);
		const card = await mailed();
		const turn = (subscriptionEnabled: boolean) =>
			w.client.calendarCollection.update(
				w.account.accountConfigId,
				calendar.calendarId,
				{ subscriptionEnabled },
			);
		await accept(card);
		await turn(false);
		await send();
		assert.equal((await changes())[0]?.state, "PutBack");
		await turn(true);

		await accept(card);
		await send();

		await assertAnswered(event, card, Accepted);
		assert.deepEqual(await mails(), [`Answer ${HOST}`]);
	});

	it("tells the organizer once when Google's answer gets lost", async () => {
		const event = await invited({}, true);
		const card = await mailed();
		await accept(card);
		await google.failNext({ method: "PATCH", with: "LoseAnswer" });
		await assert.rejects(send());
		await send();

		assert.deepEqual(await mails(), [`Answer ${HOST}`]);
		await assertAnswered(event, card, Accepted);
	});

	it("goes out as the last one when the person answers again meanwhile", async (t) => {
		const event = await invited({}, true);
		const card = await mailed();
		await accept(card);
		const [first] = jobs();
		assert.ok(first);
		const { fetch } = globalThis;
		// Right before the first answer leaves for Google.
		t.mock.method(
			globalThis,
			"fetch",
			async (...asked: Parameters<typeof fetch>) => {
				if (asked[1]?.method === "PATCH" && jobs().length === 1)
					await onEvent("update", STAND_IN, { answer: "Declined" });
				return fetch(...asked);
			},
		);
		await deliver(first);
		await send();

		assert.equal(await answerAtGoogle(event), "confirmed declined");
		await assertAnswered(event, card, Declined);
	});

	it("goes to Google after all when the event comes in later", async () => {
		const card = await mailed();
		await accept(card);
		await send();
		const event = await invited();
		await read();
		assert.deepEqual(await drawn(), ["09-01 Planning"]);

		await accept(card);
		await send();

		assert.equal(await answerAtGoogle(event), "confirmed accepted");
		await assertAnswered(event, card, Accepted);
	});

	it("is taken back before it left", async () => {
		const event = await invited({}, true);
		const card = await mailed();
		await accept(card);

		assert.equal((await takeBack(card)).state, Pending);
		await send();

		assert.deepEqual(await writes(), []);
		assert.equal(await answerAtGoogle(event), "confirmed needsAction");
		assert.deepEqual(await changes(), []);
		assert.deepEqual(await drawn(), []);
	});

	it("is taken back at Google when the job sends it at that moment", async (t) => {
		const event = await invited({}, true);
		const card = await mailed();
		await accept(card);
		const { calendarChange } = w.client.calendarStore.repos;
		const list = calendarChange.list.bind(calendarChange);
		t.mock.method(
			calendarChange,
			"list",
			async (...asked: Parameters<typeof list>) => {
				const read = await list(...asked);
				await send();
				return read;
			},
			{ times: 1 },
		);

		assert.equal((await takeBack(card)).state, Pending);
		await send();

		assert.equal(await answerAtGoogle(event), "confirmed needsAction");
		assert.deepEqual(await changes(), []);
	});

	it("goes out once when its job can't be queued and the person tries again", async () => {
		const event = await invited({}, true);
		const card = await mailed();
		w.refuseSends(new Error("the queue is down"));
		await assert.rejects(accept(card), /queue is down/);
		w.refuseSends(undefined);
		await accept(card);
		await send();

		assert.deepEqual(await mails(), [`Answer ${HOST}`]);
		await assertAnswered(event, card, Accepted);
	});

	for (const [name, event, reason] of [
		["Google doesn't have", null, /doesn't have this invitation/],
		["Remit can't read", UNREADABLE, /can't read this event/],
		[
			"doesn't name the person",
			{ attendees: [{ email: HOST, organizer: true }] },
			/aren't on the guest list/,
		],
	] as const) {
		it(`goes in remit's own calendar for an invitation that ${name}`, async () => {
			if (event) await invited(event, true);
			const card = await mailed();
			await accept(card);
			await send();

			const told = await shownOn(card);
			assert.equal(told.state, Pending);
			assert.equal(told.answersIn, undefined);
			const [change] = await changes();
			assert.equal(change?.state, "PutBack");
			assert.match(change.reason, reason);
			assert.deepEqual(await writes(), []);
			google.expireCursors(HOME);
			await read();
			assert.deepEqual(await drawn(), []);

			await accept(card, {}, own.calendarId);

			assert.equal((await shownOn(card)).state, Accepted);
			assert.equal(await inRemit(STAND_IN), null);
			assert.deepEqual(await drawn(), ["09-01 Planning"]);
			await takeBack(card);
			assert.deepEqual(await drawn(), []);
		});
	}
});
