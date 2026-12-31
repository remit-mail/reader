/**
 * An Outlook calendar in remit, from the API to the stand-in for Microsoft and
 * back, over the real store.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
	after,
	afterEach,
	before,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import { setTimeout } from "node:timers/promises";
import { handlers, publicHandlers } from "@remit/backend/handlers";
import { type ApiConfig, serveApi } from "@remit/backend/serve";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
} from "@remit/data-ports";
import type {
	PushCalendarChangeEvent,
	SyncCalendarEvent,
} from "@remit/data-ports/calendar-events";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	AccountService,
	CalendarInviteMethod,
	CalendarSuggestionSource,
	CalendarSuggestionState,
	ZoneCertainty,
} from "@remit/domain-enums";
import {
	type EventFacts,
	type RunningFakeMicrosoft,
	startFakeMicrosoft,
} from "@remit/fake-microsoft";
import { occurrenceOf } from "@remit/fake-microsoft/client";
import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import { noopLogger } from "@remit/logger";
import {
	connectProvider,
	createAccessTokenService,
	type ListedProvider,
} from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { microsoftPlugin } from "./provider.js";

const OWN = "ada@example.com";
/** What the person signed in with, and gets invitations on. */
const ALIAS = "ada.alias@example.com";
const HOST = "host@example.org";
const GUEST = "guest@example.org";
const HOME = { account: OWN };
const TEAM = { account: OWN, calendar: "team" };
const REMIT = "https://remit.example";
const ZONE = "W. Europe Standard Time";
const UID = "planning@example.org";
const NINE: EventFacts = {
	subject: "Planning",
	start: { dateTime: "2027-09-01T09:00:00", timeZone: ZONE },
	end: { dateTime: "2027-09-01T10:00:00", timeZone: ZONE },
};
const DAILY: EventFacts = {
	...NINE,
	recurrence: {
		pattern: { type: "daily", interval: 1 },
		range: {
			type: "numbered",
			startDate: "2027-09-01",
			numberOfOccurrences: 4,
		},
	},
};
const DAY_2 = "2027-09-02T07:00:00Z";
const DAY_3 = "2027-09-03T07:00:00Z";
const { Accepted, Declined, Pending } = CalendarSuggestionState;

type Answer = Record<string, unknown> & { statusCode?: number };

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let microsoft: RunningFakeMicrosoft;
let listed: ListedProvider;
let ctx: ProcessContext;
let calendar: CalendarCollectionItem;

before(async () => {
	store = await openStore(async () => [listed]);
});
after(() => store.close());
afterEach(() => microsoft.close());

const signInAtMicrosoft = async () => {
	const { signIn } = listed.provider;
	const services = [AccountService.Calendar];
	const page = await fetch(
		signIn.authorizationUrl({ state: "state", services, email: OWN }),
		{ redirect: "manual" },
	);
	const back = new URL(page.headers.get("location") ?? "");
	return signIn.redeem(back.searchParams.get("code") ?? "", services);
};

beforeEach(async () => {
	microsoft = await startFakeMicrosoft();
	await microsoft.addAccount({ email: OWN });
	await microsoft.addCalendar(OWN, { id: "team", name: "Team" });
	const signIn = `${microsoft.origin}/common/oauth2/v2.0`;
	listed = connectProvider(
		microsoftPlugin,
		{
			clientId: microsoft.client.id,
			clientSecret: microsoft.client.secret,
			redirectUri: `${REMIT}/api/accounts/oauth/microsoft/callback`,
			services: [AccountService.Mail, AccountService.Calendar],
		},
		{
			authorizationEndpoint: `${signIn}/authorize`,
			tokenEndpoint: `${signIn}/token`,
			graphApi: `${microsoft.origin}/v1.0`,
		},
	);
	const { refreshToken } = await signInAtMicrosoft();
	assert.ok(refreshToken);
	w = await store.world();
	await w.client.account.update(w.account.accountId, {
		email: ALIAS,
		provider: "microsoft",
		oauthRefreshTokenHash: await encryptRefreshToken(
			refreshToken,
			w.client.secrets,
		),
		syncedServices: [AccountService.Mail, AccountService.Calendar],
	});
	ctx = w.ctx({
		oauth: createAccessTokenService(async () => [listed], noopLogger),
	});
	await readList();
	calendar = await row();
	await read();
	w.queue.sent.length = 0;
});

const run = (job: Parameters<typeof processEvent>[0]) =>
	processEvent(job, ctx, 1);

const job = (calendarId?: string): SyncCalendarEvent => ({
	type: "SYNC_CALENDAR",
	eventId: "read",
	timestamp: Date.now(),
	accountId: w.account.accountId,
	accountConfigId: w.account.accountConfigId,
	...(calendarId && { calendarId }),
});
const readList = () => run(job());
const read = () => run(job(calendar.calendarId));

const row = async (remoteCalendarId = "main") => {
	const rows = await w.client.calendarCollection.listByAccountConfig(
		w.account.accountConfigId,
	);
	const found = rows.find((one) => one.remoteCalendarId === remoteCalendarId);
	assert.ok(found);
	return found;
};

const turn = async (remoteCalendarId: string, subscriptionEnabled: boolean) => {
	const { accountConfigId, calendarId } = await row(remoteCalendarId);
	await w.client.calendarCollection.update(accountConfigId, calendarId, {
		subscriptionEnabled,
	});
};

const lastPush = (): PushCalendarChangeEvent => {
	const last = w.queue.sent
		.filter(({ body }) => body.type === "PUSH_CALENDAR_CHANGE")
		.at(-1);
	assert.ok(last);
	return last.body as unknown as PushCalendarChangeEvent;
};
const send = () => run(lastPush());

const api = async (
	operation: string,
	request: Record<string, unknown>,
): Promise<Answer> => {
	const handle = handlers[operation as keyof typeof handlers] as unknown as (
		context: unknown,
		event: unknown,
	) => Promise<Answer>;
	const { accountConfigId } = w.account;
	const answer = await handle(
		{ request },
		{
			client: w.client,
			config: {},
			identity: { kind: "user", accountConfigId, sub: "ada", email: ALIAS },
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
			start: "2027-09-01T07:00:00Z",
			end: "2027-09-01T08:00:00Z",
			attendees: [{ email: GUEST, displayName: "" }],
			...input,
		},
	});
	return String(answer.resourceName);
};

const onEvent =
	(verb: "update" | "delete") =>
	(eventId: string, requestBody = {}, query = {}) =>
		api(`CalendarEventDetailOperations_${verb}CalendarEvent`, {
			params: {
				calendarObjectId: deriveCalendarObjectId(calendar.calendarId, eventId),
			},
			query: { calendarId: calendar.calendarId, ...query },
			headers: {},
			requestBody,
		});
const update = onEvent("update");
const remove = onEvent("delete");
const on = (recurrenceId: string) => ({ scope: "This", recurrenceId });

const inRemit = (eventId: string): Promise<CalendarObjectItem | null> =>
	w.client.calendarObject.findByResourceName(calendar.calendarId, eventId);

const changes = (): Promise<CalendarChangeItem[]> =>
	w.client.calendarStore.repos.calendarChange.list(w.account.accountConfigId);

/** What the calendar shows: each start with its title. */
const shown = async (): Promise<string[]> =>
	(
		await w.client.calendarStore.repos.calendarEventIndex.listByStartRange(
			calendar.calendarId,
			"2027-08-01T00:00:00.000Z",
			"2027-10-31T00:00:00.000Z",
		)
	).map(({ startAt, summary }) => `${startAt.slice(5, 16)} ${summary}`);

const titles = async () =>
	(await microsoft.events(HOME)).map(({ subject }) => subject);

const writes = async (): Promise<string[]> =>
	(await microsoft.requests())
		.filter(
			({ method, path }) => method !== "GET" && !/subscript|token/.test(path),
		)
		.map(({ method, status }) => `${method} ${status}`);

const mails = async (): Promise<string[]> =>
	(await microsoft.messages()).map(({ kind, to }) => `${kind} ${to}`);

/** An event that somebody made in Outlook and that remit has. */
const arrived = async (event: EventFacts = {}): Promise<string> => {
	const { id } = await microsoft.addEvent(HOME, { ...NINE, ...event });
	await read();
	return id;
};

describe("an Outlook calendar", () => {
	it("shows what somebody does in Outlook, and writes nothing there", async () => {
		const id = await arrived(DAILY);
		await microsoft.deleteEvent(HOME, occurrenceOf(id, "2027-09-02"));
		await microsoft.changeEvent(HOME, occurrenceOf(id, "2027-09-03"), {
			start: { dateTime: "2027-09-03T15:00:00", timeZone: ZONE },
			end: { dateTime: "2027-09-03T16:00:00", timeZone: ZONE },
		});
		const single = await arrived({ subject: "Gone" });
		assert.deepEqual(await shown(), [
			"09-01T07:00 Planning",
			"09-01T07:00 Gone",
			"09-03T13:00 Planning",
			"09-04T07:00 Planning",
		]);

		await microsoft.deleteEvent(HOME, single);
		await microsoft.changeEvent(HOME, id, { subject: "Standup" });
		await read();

		assert.deepEqual(await shown(), [
			"09-01T07:00 Standup",
			"09-03T13:00 Standup",
			"09-04T07:00 Standup",
		]);
		assert.deepEqual(await writes(), []);
	});

	it("keeps what it has when a read breaks off", async (t) => {
		const id = await arrived();
		await microsoft.deleteEvent(HOME, id);
		for (let count = 0; count < 101; count += 1) {
			await microsoft.addEvent(HOME, NINE);
		}
		const { fetch } = globalThis;
		t.mock.method(
			globalThis,
			"fetch",
			async (...asked: Parameters<typeof fetch>) => {
				if (String(asked[0]).includes("skip=100")) throw new Error("cut off");
				return fetch(...asked);
			},
		);

		await assert.rejects(read(), /cut off/);

		assert.ok(await inRemit(id));
		t.mock.restoreAll();
		await read();
		assert.equal(await inRemit(id), null);
		assert.equal((await shown()).length, 101);
	});

	it("stays the same one when the person gets another address", async () => {
		const id = await arrived({
			attendees: [{ emailAddress: { address: GUEST } }],
		});
		await w.client.calendarCollection.update(
			calendar.accountConfigId,
			calendar.calendarId,
			{ displayName: "Mine" },
		);
		await microsoft.moveTo(OWN, "ada@example.net");
		await readList();
		await read();

		const now = await row();
		assert.deepEqual(
			[now.calendarId, now.displayName, now.remoteAddress],
			[calendar.calendarId, "Mine", "ada@example.net"],
		);
		assert.match(
			(await inRemit(id))?.icalData ?? "",
			/ORGANIZER[^\r]*:mailto:ada@example\.net/,
		);
		await update(id, { summary: "Retro" });
		await send();
		assert.deepEqual(await titles(), ["Retro"]);
	});
});

describe("a change that goes to Outlook", () => {
	it("makes a new event once, also when a read comes in between", async (t) => {
		const id = await create();
		const { fetch } = globalThis;
		let isMade = false;
		t.mock.method(
			globalThis,
			"fetch",
			async (...asked: Parameters<typeof fetch>) => {
				const answer = await fetch(...asked);
				if (asked[1]?.method === "POST" && !isMade) {
					isMade = true;
					await read();
				}
				return answer;
			},
		);
		await send();
		await send();
		await read();

		assert.deepEqual(await writes(), ["POST 201"]);
		assert.deepEqual(await mails(), [`Invitation ${GUEST}`]);
		assert.deepEqual(await shown(), ["09-01T07:00 Lunch"]);
		assert.ok(await inRemit(id));
		assert.deepEqual(await changes(), []);
	});

	it("changes and deletes an event, and one date alone", async () => {
		const [gone, daily] = [await arrived(), await arrived(DAILY)];
		await remove(gone);
		await send();
		await remove(daily, {}, on(DAY_2));
		await send();
		await update(daily, { summary: "Later" }, on(DAY_3));
		await send();
		await update(daily, { location: "Room 1" }, { scope: "All" });
		await send();
		await read();

		assert.deepEqual(await changes(), []);
		assert.deepEqual(await shown(), [
			"09-01T07:00 Planning",
			"09-03T07:00 Later",
			"09-04T07:00 Planning",
		]);
		const [series] = await microsoft.events(HOME);
		assert.equal(series?.location?.displayName, "Room 1");
	});

	it("moves a series", async () => {
		const id = await arrived(DAILY);
		await update(
			id,
			{ start: "2027-09-01T12:00:00Z", end: "2027-09-01T13:00:00Z" },
			{ scope: "All" },
		);
		await send();
		await read();
		assert.deepEqual(await writes(), ["PATCH 200"]);
		assert.equal((await shown())[0], "09-01T12:00 Planning");
	});

	for (const [what, change] of [
		[
			"another time",
			(id: string) =>
				update(
					id,
					{ start: "2027-09-01T12:00:00Z", end: "2027-09-01T13:00:00Z" },
					{ scope: "All" },
				),
		],
		[
			"an earlier end",
			(id: string) =>
				remove(
					id,
					{},
					{ scope: "Following", recurrenceId: "2027-09-04T07:00:00Z" },
				),
		],
	] as const) {
		it(`doesn't give a series ${what} when one of its dates was deleted or moved`, async () => {
			for (const isMoved of [false, true]) {
				const id = await arrived({
					...DAILY,
					attendees: [{ emailAddress: { address: GUEST } }],
				});
				const date = occurrenceOf(id, "2027-09-02");
				if (isMoved) {
					await microsoft.changeEvent(HOME, date, {
						start: { dateTime: "2027-09-02T15:00:00", timeZone: ZONE },
						end: { dateTime: "2027-09-02T16:00:00", timeZone: ZONE },
					});
				} else await microsoft.deleteEvent(HOME, date);
				await read();
				const before = await shown();

				await change(id);
				await send();
				await read();

				const [put] = await changes();
				assert.match(put?.reason ?? "", /undo the dates of this series/);
				assert.deepEqual(await shown(), before);
				await microsoft.deleteEvent(HOME, id);
				await read();
			}
			assert.deepEqual([await writes(), await mails()], [[], []]);
		});
	}

	for (const lost of ["LoseAnswer", "LoseRequest"] as const) {
		for (const [what, method, make] of [
			["a new event", "POST", () => create()],
			[
				"a save",
				"PATCH",
				async () => {
					const id = await arrived({
						attendees: [{ emailAddress: { address: GUEST } }],
					});
					await update(id, { location: "Room 2" });
					return id;
				},
			],
			[
				"a delete of one date",
				"DELETE",
				async () => {
					const id = await arrived({
						...DAILY,
						attendees: [{ emailAddress: { address: GUEST } }],
					});
					await remove(id, {}, on(DAY_2));
					return id;
				},
			],
		] as const) {
			it(`sends ${what} once after a ${lost}`, async () => {
				await make();
				await microsoft.failNext({ method, with: lost });
				await send();

				assert.deepEqual(await writes(), [`${method} ${lost}`]);
				assert.equal((await mails()).length, lost === "LoseAnswer" ? 1 : 0);
				const [change] = await changes();
				if (lost === "LoseAnswer") assert.equal(change, undefined);
				else assert.match(change?.reason ?? "", /didn't answer/);
			});
		}
	}

	it("is put back when Microsoft refuses it, or somebody was first", async () => {
		const id = await arrived();
		await update(id, { summary: "Retro" });
		await microsoft.failNext({
			method: "PATCH",
			with: { status: 403, reason: "ErrorAccessDenied" },
		});
		await send();
		assert.equal((await changes())[0]?.state, "PutBack");
		assert.match((await changes())[0]?.reason ?? "", /doesn't let you change/);
		assert.deepEqual(await shown(), ["09-01T07:00 Planning"]);

		await update(id, { summary: "Mine" });
		await microsoft.changeEvent(HOME, id, { subject: "Theirs" });
		await send();
		assert.match((await changes())[0]?.reason ?? "", /also changed/);
		assert.deepEqual(await shown(), ["09-01T07:00 Theirs"]);
		assert.deepEqual(await titles(), ["Theirs"]);
	});
});

describe("an answer to an invitation in the mail", () => {
	/** A mail to the alias of the person came in. */
	const mailed = async (): Promise<string> => {
		const inbox = await w.folder("INBOX");
		const { messageId } = await w.message(inbox);
		const { suggestionId } = await w.client.calendarSuggestion.put({
			accountConfigId: w.account.accountConfigId,
			messageId,
			bodyPartId: "part-1",
			icalUid: UID,
			sequence: 0,
			method: CalendarInviteMethod.Request,
			source: CalendarSuggestionSource.IcalendarPart,
			summary: "Planning",
			dtStart: "2027-09-01T07:00:00Z",
			dtEnd: "2027-09-01T08:00:00Z",
			endsAtUtc: "2027-09-01T08:00:00Z",
			allDay: false,
			location: "",
			organizer: HOST,
			zoneCertainty: ZoneCertainty.Explicit,
			icalData: [
				"BEGIN:VCALENDAR",
				"VERSION:2.0",
				"PRODID:-//Example//Test//EN",
				"METHOD:REQUEST",
				"BEGIN:VEVENT",
				`UID:${UID}`,
				"DTSTAMP:20270801T000000Z",
				"DTSTART:20270901T070000Z",
				"DTEND:20270901T080000Z",
				"SUMMARY:Planning",
				`ORGANIZER:mailto:${HOST}`,
				`ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${ALIAS}`,
				"END:VEVENT",
				"END:VCALENDAR",
				"",
			].join("\r\n"),
		});
		return suggestionId;
	};
	const invited = () =>
		microsoft.addEvent(HOME, {
			...NINE,
			iCalUId: UID,
			organizer: { emailAddress: { address: HOST } },
			attendees: [{ emailAddress: { address: ALIAS } }],
		});
	const answer = (verb: "accept" | "decline", suggestionId: string) =>
		api(`CalendarSuggestionActionOperations_${verb}CalendarSuggestion`, {
			params: { suggestionId },
			requestBody: verb === "accept" ? { calendarId: calendar.calendarId } : {},
		});
	const stateOf = async (suggestionId: string) =>
		(
			await w.client.calendarSuggestion.get(
				w.account.accountConfigId,
				suggestionId,
			)
		).state;

	for (const isRead of [true, false]) {
		it(`goes out once ${isRead ? "for" : "before remit has"} the event`, async () => {
			const { id } = await invited();
			if (isRead) await read();
			const card = await mailed();

			await answer("accept", card);
			await send();
			await read();

			const event = await microsoft.event(HOME, id);
			assert.equal(event.responseStatus?.response, "accepted");
			assert.deepEqual(await mails(), [`Answer ${HOST}`]);
			assert.equal(await stateOf(card), Accepted);
			assert.deepEqual(await changes(), []);
			assert.deepEqual(await shown(), ["09-01T07:00 Planning"]);
		});

		for (const lost of [false, true]) {
			it(`that is a no stays one when Outlook takes the event away${lost ? ", also after a lost answer" : ""}, ${isRead ? "with" : "without"} the event in remit`, async () => {
				await microsoft.removeDeclined(true);
				await invited();
				if (isRead) await read();
				const card = await mailed();

				await answer("decline", card);
				if (lost) {
					await microsoft.failNext({ path: "decline", with: "LoseAnswer" });
				}
				await send();
				await read();

				assert.deepEqual(await mails(), [`Answer ${HOST}`]);
				assert.equal(await stateOf(card), Declined);
				assert.deepEqual(await changes(), []);
				assert.deepEqual(await shown(), []);
			});
		}
	}

	it("is refused when Outlook doesn't have the event, and no mail goes out", async () => {
		const card = await mailed();
		await answer("accept", card);
		await send();

		assert.match(
			(await changes())[0]?.reason ?? "",
			/doesn't have this invitation/,
		);
		assert.equal(await stateOf(card), Pending);
		assert.deepEqual(await mails(), []);
	});
});

describe("the reports of changes in Outlook", () => {
	/** Serves the address that Microsoft calls, without a login. */
	const serveReports = async (t: TestContext) => {
		const { handleFetch } = serveApi({ handlers: {}, publicHandlers });
		const config = { providers: async () => [listed], corsAllowedOrigins: [] };
		const server = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk);
			const answer = await handleFetch(
				new Request(`${REMIT}${request.url?.replace(/^\/api/, "")}`, {
					method: request.method,
					headers: request.headers as Record<string, string>,
					body: Buffer.concat(chunks),
				}),
				{
					config: config as unknown as ApiConfig,
					client: async () => w.client,
					identity: async () => ({ kind: "anonymous" }),
					operator: async () => false,
					connectedApps: async () => null,
					deleteSignIn: null,
				},
				"report",
			);
			response
				.writeHead(answer.status, Object.fromEntries(answer.headers))
				.end(Buffer.from(await answer.arrayBuffer()));
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => server.close());
		const { port } = server.address() as AddressInfo;
		await microsoft.routeReports(REMIT, `http://127.0.0.1:${port}`);
	};
	const reported = async () => {
		for (;;) {
			const reports = await microsoft.reports();
			if (reports.every(({ outcome }) => outcome !== "Sending")) {
				return reports.map(({ kind, outcome }) => `${kind} ${outcome}`);
			}
			await setTimeout(5);
		}
	};
	/** As after the day that a refusal keeps. */
	const askAgain = async () => {
		for (const id of ["main", "team"]) {
			const { accountConfigId, calendarId } = await row(id);
			await w.client.calendarStore.commit([
				{
					kind: "UpdateCollection",
					accountConfigId,
					calendarId,
					patch: { watchedUntil: 0 },
				},
			]);
		}
	};

	it("start a read of the calendars that are on, also with the main one off", async (t) => {
		await serveReports(t);
		await turn("main", false);
		const team = await row("team");
		await run(job(team.calendarId));
		await askAgain();
		await readList();
		assert.deepEqual((await reported()).at(-1), "AddressCheck 200");
		w.queue.sent.length = 0;

		await microsoft.addEvent(TEAM, NINE);

		assert.deepEqual((await reported()).at(-1), "Change 204");
		const queued = w.queue.sent.map(({ body }) => body.calendarId);
		assert.ok(queued.includes(team.calendarId));
		assert.ok(!queued.includes(calendar.calendarId));

		// It asks no second time while they last.
		const asked = (await microsoft.reports()).length;
		await readList();
		assert.equal((await microsoft.reports()).length, asked);
	});

	it("aren't there for a server that Microsoft can't reach, and every read goes on", async () => {
		// The first list of calendars asked already.
		assert.deepEqual(await reported(), ["AddressCheck NoRoute"]);
		const { watchedUntil } = await row();
		const hours = (watchedUntil - Date.now()) / 3_600_000;
		assert.ok(hours > 23 && hours <= 24, String(hours));

		await arrived();
		await readList();

		assert.deepEqual(await shown(), ["09-01T07:00 Planning"]);
		assert.equal((await microsoft.reports()).length, 1);
	});

	describe("while the app is closed", () => {
		const MINUTE = 60_000;
		const HOUR = 60 * MINUTE;
		/** Microsoft's token lasts an hour, so this is in its last quarter. */
		const TO_WARNING = 46 * MINUTE;

		/** Moves the clock of both sides, and lets Microsoft send what is due. */
		const later = async (t: TestContext, milliseconds: number) => {
			t.mock.timers.setTime(Date.now() + milliseconds);
			await microsoft.passTime(0);
			await reported();
		};
		const queued = () =>
			w.queue.sent
				.splice(0)
				.map(({ body }) => body as unknown as SyncCalendarEvent);
		/** Runs what waits, and tells what it was. */
		const work = async () => {
			const jobs = queued();
			for (const one of jobs) await run(one);
			return jobs.map(({ onlyRenews, calendarId }) => {
				if (onlyRenews) return "Renewal";
				return calendarId ? "Calendar" : "List";
			});
		};
		const theRenewal = () => {
			const [renewal, ...more] = queued();
			assert.ok(renewal?.onlyRenews);
			assert.deepEqual(more, []);
			return renewal;
		};
		/** Somebody adds an event in Outlook. Whether it gets in by itself. */
		const arrivesByItself = async () => {
			const before = (await shown()).length;
			await microsoft.addEvent(HOME, NINE);
			await reported();
			await work();
			return (await shown()).length === before + 1;
		};
		const atMicrosoft = async (method: "GET" | "DELETE", id = "") => {
			const token = await microsoft.accessToken(OWN);
			const answer = await fetch(
				`${microsoft.origin}/v1.0/subscriptions/${id}`.replace(/\/$/, ""),
				{ method, headers: { authorization: `Bearer ${token}` } },
			);
			assert.ok(answer.ok);
			return answer;
		};
		/** The ids of what remit asked for and Microsoft still has. */
		const requests = async () => {
			const { value } = (await (await atMicrosoft("GET")).json()) as {
				value: { id: string }[];
			};
			return value.map(({ id }) => id);
		};
		const readsOfEvents = async () =>
			(await microsoft.requests()).filter(({ path }) => /events/.test(path))
				.length;
		const start = async (t: TestContext) => {
			await serveReports(t);
			t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
			await askAgain();
			await readList();
			await work();
		};

		it("go on for nine days, and until then nothing is read", async (t) => {
			await start(t);
			const [request] = await requests();
			const reads = await readsOfEvents();
			for (let passed = 0; passed < 9 * 24 * HOUR; passed += TO_WARNING) {
				await later(t, TO_WARNING);
				assert.deepEqual(await work(), ["Renewal"]);
			}

			assert.equal(await readsOfEvents(), reads);
			assert.deepEqual(await requests(), [request]);
			assert.equal(await arrivesByItself(), true);
		});

		it("renew in place when a change comes in and it is time to ask", async (t) => {
			await start(t);
			const [request] = await requests();
			await askAgain();

			assert.equal(await arrivesByItself(), true);

			assert.deepEqual(await requests(), [request]);
			assert.ok((await row()).watchedUntil > Date.now());
			await later(t, TO_WARNING);
			assert.deepEqual(await work(), ["Renewal"]);
		});

		for (const starter of ["warning", "change"] as const) {
			it(`go on when the renewal after a ${starter} fails once`, async (t) => {
				await start(t);
				if (starter === "warning") await later(t, TO_WARNING);
				else {
					await askAgain();
					await microsoft.addEvent(HOME, NINE);
					await reported();
				}
				const { watchedUntil } = await row();
				const info = t.mock.method(ctx.log, "info");
				const [renewal, ...others] = queued();
				assert.ok(renewal?.watchId);
				await microsoft.failNext({
					method: "PATCH",
					path: "subscriptions",
					with: { status: 503, reason: "ServiceUnavailable" },
				});

				await assert.rejects(run(renewal), /503/);
				assert.equal((await row()).watchedUntil, watchedUntil);

				for (const one of [renewal, ...others]) await run(one);
				assert.ok((await row()).watchedUntil > watchedUntil);
				const lines = info.mock.calls.filter(({ arguments: logged }) =>
					logged.includes("Renewed the reports of changes"),
				);
				assert.equal(lines.length, 1);
				await later(t, 30 * MINUTE);
				assert.equal(await arrivesByItself(), true);
			});
		}

		it("start anew when Microsoft doesn't have the request any more", async (t) => {
			await start(t);
			await later(t, TO_WARNING);
			const renewal = theRenewal();
			const [request = ""] = await requests();
			await atMicrosoft("DELETE", request);

			await run(renewal);

			const now = await requests();
			assert.equal(now.length, 1);
			assert.notDeepEqual(now, [request]);
			assert.equal(await arrivesByItself(), true);
		});

		it("start again with the first look after two hours, once a warning got lost", async (t) => {
			await start(t);
			await later(t, 1.5 * HOUR);
			assert.equal(await arrivesByItself(), false);
			await readList();
			assert.equal(await arrivesByItself(), false);

			await later(t, HOUR);
			await readList();
			await read();
			assert.equal(await arrivesByItself(), true);
		});

		it("start again with the first look after two hours, once there is a new client secret", async (t) => {
			await start(t);
			const { client } = listed;
			assert.ok(client);
			const clientSecret = "another";
			listed = { ...listed, client: { ...client, clientSecret } };
			assert.equal(await arrivesByItself(), false);
			assert.equal((await reported()).at(-1), "Change 401");
			await later(t, TO_WARNING);
			assert.equal((await reported()).at(-1), "Warning 401");
			assert.deepEqual(await work(), []);

			await later(t, 1.5 * HOUR);
			await readList();
			await read();
			assert.equal(await arrivesByItself(), true);
		});

		it("keep one request when a look and a renewal run side by side", async (t) => {
			await start(t);
			for (let round = 0; round < 10; round += 1) {
				await later(t, TO_WARNING);
				const renewal = theRenewal();
				await askAgain();

				const ended = await Promise.allSettled([
					run(renewal),
					readList(),
					readList(),
				]);
				// The queue brings a failed job back.
				if (ended.some(({ status }) => status === "rejected")) {
					await run(renewal);
				}

				queued();
				assert.equal((await requests()).length, 1);
				assert.equal(await arrivesByItself(), true);
			}
		});

		it("end by themselves once every calendar is off", async (t) => {
			await start(t);
			await turn("main", false);
			await turn("team", false);
			await later(t, TO_WARNING);

			assert.equal((await reported()).at(-1), "Warning 204");
			assert.deepEqual(queued(), []);
		});
	});
});
