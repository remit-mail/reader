/** The read of a Google calendar and its reports of changes, against the stand-in for Google. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { publicHandlers } from "@remit/backend/handlers";
import { type ApiConfig, serveApi } from "@remit/backend/serve";
import type { CalendarCollectionItem } from "@remit/data-ports";
import type { SyncCalendarEvent } from "@remit/data-ports/calendar-events";
import { AccountService } from "@remit/domain-enums";
import { type RunningFakeGoogle, startFakeGoogle } from "@remit/fake-google";
import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import {
	connectProvider,
	type ListedProvider,
} from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { googlePlugin } from "./provider.js";

const PERSON = "ada@example.com";
const DAY_1 = "2026-09-01T09:00:00Z";
const DAY_2 = "2026-09-02T09:00:00Z";
const own = { account: PERSON };

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let google: RunningFakeGoogle;
let listed: ListedProvider;
let ctx: ProcessContext;
let calendar: CalendarCollectionItem;

before(async () => {
	store = await openStore(async () => [listed]);
});
after(() => store.close());

const run = (job: SyncCalendarEvent) =>
	processEvent(job, ctx, 1, async () => 3);

const job = (calendarId?: string): SyncCalendarEvent => ({
	type: "SYNC_CALENDAR",
	eventId: "read",
	timestamp: Date.now(),
	accountId: w.account.accountId,
	accountConfigId: w.account.accountConfigId,
	...(calendarId && { calendarId }),
});

beforeEach(async () => {
	google = await startFakeGoogle();
	await google.addAccount({ email: PERSON, timeZone: "Europe/Amsterdam" });
	const accessToken = await google.accessToken(PERSON);
	listed = connectProvider(
		googlePlugin,
		{
			clientId: google.client.id,
			clientSecret: google.client.secret,
			redirectUri: "https://remit.example/api/accounts/oauth/google/callback",
			services: [AccountService.Calendar],
		},
		{ calendarApi: `${google.origin}/calendar/v3` },
	);
	w = await store.world();
	const { accountId, accountConfigId } = w.account;
	await w.client.account.update(accountId, {
		provider: "google",
		oauthRefreshTokenHash: await encryptRefreshToken(
			"refresh",
			w.client.secrets,
		),
		syncedServices: [AccountService.Calendar],
	});
	ctx = w.ctx({
		oauth: {
			getAccessToken: async () => ({
				accessToken,
				expiresAt: 0,
				grantedScopes: [],
			}),
		},
	});
	await run(job());
	const [connected] =
		await w.client.calendarCollection.listByAccountConfig(accountConfigId);
	assert.ok(connected);
	calendar = connected;
	w.queue.sent.length = 0;
});
afterEach(() => google.close());

const summaries = async (): Promise<string[]> =>
	(await w.client.calendarObject.listByCalendar(calendar.calendarId))
		.map(({ summary }) => summary ?? "")
		.sort();

/** Serves the address that Google calls, without a login. */
const serveReports = async () => {
	const { handleFetch } = serveApi({ handlers: {}, publicHandlers });
	const providers = async () => [listed];
	const server = createServer(async (request, response) => {
		const { status } = await handleFetch(
			new Request(
				`https://remit.example${request.url?.replace(/^\/api/, "")}`,
				{
					method: request.method,
					headers: request.headers as Record<string, string>,
				},
			),
			{
				config: { providers, corsAllowedOrigins: [] } as unknown as ApiConfig,
				client: async () => w.client,
				identity: async () => ({ kind: "anonymous" }),
				operator: async () => false,
				peopleDirectory: async () => null,
				connectedApps: async () => null,
			},
			"report",
		);
		response.writeHead(status).end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	await google.routeReports(
		"https://remit.example",
		`http://127.0.0.1:${port}`,
	);
	return server;
};

it("starts one read for each change that Google reports", async (t) => {
	const server = await serveReports();
	t.after(() => server.close());
	/** What came of each report, once all have their answer. */
	const reported = async () => {
		for (;;) {
			const reports = await google.reports();
			if (reports.every(({ outcome }) => outcome !== "Sending")) {
				return reports.map(({ state, outcome }) => [state, outcome]);
			}
			await setTimeout(5);
		}
	};
	const add = (summary: string) =>
		google.addEvent(own, {
			summary,
			start: { dateTime: DAY_1 },
			end: { dateTime: DAY_2 },
		});
	const runQueued = async (count: number) => {
		const jobs = w.queue.sent.splice(0);
		assert.equal(jobs.length, count);
		for (const { body } of jobs) {
			await run(body as unknown as SyncCalendarEvent);
		}
	};
	const read = () => run(job(calendar.calendarId));

	// Of two jobs at once, the slower one fails and runs again.
	const both = await Promise.allSettled([read(), read()]);
	assert.ok(both.some(({ status }) => status === "fulfilled"));
	assert.deepEqual(await reported(), [["sync", 204]]);
	await runQueued(0);

	await add("Heard");
	assert.deepEqual((await reported()).slice(1), [["exists", 204]]);
	await runQueued(1);
	assert.deepEqual(await summaries(), ["Heard"]);

	await google.loseNextReport();
	await add("Lost");
	await reported();
	await runQueued(0);
	await add("Next");
	await reported();
	await runQueued(1);
	assert.deepEqual(await summaries(), ["Heard", "Lost", "Next"]);

	await w.client.calendarCollection.update(
		calendar.accountConfigId,
		calendar.calendarId,
		{ subscriptionEnabled: false },
	);
	await add("Off");
	assert.deepEqual((await reported()).at(-1), ["exists", 204]);
	await runQueued(0);

	const writes = (await google.requests()).filter(
		({ method }) => method !== "GET",
	);
	assert.ok(writes.every(({ path }) => path.endsWith("/events/watch")));
});

it("brings Google's calendar in, and writes nothing there", async () => {
	const { id } = await google.addEvent(own, {
		summary: "Standup",
		start: { dateTime: DAY_1, timeZone: "Europe/Amsterdam" },
		end: { dateTime: "2026-09-01T09:15:00Z", timeZone: "Europe/Amsterdam" },
		recurrence: ["RRULE:FREQ=DAILY;COUNT=3"],
	});
	const read = () => run(job(calendar.calendarId));

	await read();
	await google.deleteEvent(own, `${id}_20260902T090000Z`);
	await read();
	await google.changeEvent(own, id, { summary: "Daily standup" });
	await read();

	const shown =
		await w.client.calendarStore.repos.calendarEventIndex.listByStartRange(
			calendar.calendarId,
			"2026-01-01T00:00:00.000Z",
			"2027-12-31T00:00:00.000Z",
		);
	assert.deepEqual(
		shown.map(({ startAt, summary }) => `${startAt.slice(0, 16)} ${summary}`),
		["2026-09-01T09:00 Daily standup", "2026-09-03T09:00 Daily standup"],
	);
	assert.ok(
		await w.client.calendarObject.findByResourceName(calendar.calendarId, id),
	);
	const writes = (await google.requests()).filter(
		({ method, path }) => method !== "GET" && !path.endsWith("/events/watch"),
	);
	assert.deepEqual(writes, []);
});
