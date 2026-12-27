/**
 * Google ends a sign-in, and the person signs in again: what waited in between
 * goes out once, and a job from before leaves the new sign-in alone. It runs
 * against the stand-in for Google, over the real store.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
	requestCalendarRefresh,
	requestCalendarSync,
} from "@remit/backend/calendar-refresh";
import { handlers } from "@remit/backend/handlers";
import { connectAccount, toAccountSignIn } from "@remit/backend/sign-in";
import type { AccountItem, CalendarCollectionItem } from "@remit/data-ports";
import { AccountService, AccountSignInState } from "@remit/domain-enums";
import { type RunningFakeGoogle, startFakeGoogle } from "@remit/fake-google";
import { noopLogger } from "@remit/logger";
import {
	type AccountServiceName,
	connectProvider,
	createAccessTokenService,
	type ListedProvider,
} from "@remit/mail-oauth-service";
import { googlePlugin } from "@remit/provider-google";
import type { ProcessContext } from "../context.js";
import type { WorkerEvent } from "../events.js";
import { processEvent } from "../processor.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";

const PERSON = "ada@example.com";
const GUEST = "guest@example.org";
const DELIVERIES = 3;
const LUNCH = {
	summary: "Lunch",
	start: { dateTime: "2026-09-01T09:00:00Z" },
	end: { dateTime: "2026-09-01T10:00:00Z" },
	attendees: [{ email: GUEST }],
};

let google: RunningFakeGoogle;
let listed: ListedProvider;
let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let oauth: ProcessContext["oauth"];
/** Before each call to Google for another access token. */
let beforeRefresh: () => Promise<unknown>;
const nothing = async (): Promise<void> => {};

before(async () => {
	store = await openStore(async () => [listed]);
});
after(() => store.close());

beforeEach(async () => {
	google = await startFakeGoogle();
	await google.addAccount({ email: PERSON });
	const { imap, smtp } = await google.mailServers();
	listed = connectProvider(
		googlePlugin,
		{
			clientId: google.client.id,
			clientSecret: google.client.secret,
			redirectUri: "https://remit.example/callback",
			services: [AccountService.Mail, AccountService.Calendar],
		},
		{
			authorizationEndpoint: `${google.origin}/o/oauth2/v2/auth`,
			tokenEndpoint: `${google.origin}/token`,
			calendarApi: `${google.origin}/calendar/v3`,
			imapServer: imap,
			smtpServer: smtp,
		},
	);
	const { signIn } = listed.provider;
	const { refresh } = signIn;
	beforeRefresh = nothing;
	signIn.refresh = async (...args) => {
		await beforeRefresh();
		return refresh(...args);
	};
	oauth = createAccessTokenService(async () => [listed], noopLogger);
	w = await store.world(undefined, {
		email: PERSON,
		username: PERSON,
		imapHost: imap.host,
		imapPort: imap.port,
		imapTls: false,
	});
});
afterEach(() => google.close());

const signIn = async (
	services: AccountServiceName[] = [AccountService.Calendar],
): Promise<void> => {
	const { signIn: at, key } = listed.provider;
	const page = await fetch(
		at.authorizationUrl({ state: "state", services, email: PERSON }),
		{ redirect: "manual" },
	);
	const back = new URL(page.headers.get("location") ?? "");
	const outcome = await connectAccount(
		w.client,
		listed.provider,
		{
			accountConfigId: w.account.accountConfigId,
			nonce: "nonce",
			expiresAt: 0,
			provider: key,
			services,
			picked: services,
		},
		await at.redeem(back.searchParams.get("code") ?? "", services),
	);
	assert.equal(outcome.kind, "Connected");
};

const account = (): Promise<AccountItem> =>
	w.client.account.get(w.account.accountId);

const signInState = async () =>
	toAccountSignIn(await account(), [listed], 0, {
		settings: [],
		baseUrl: undefined,
	})?.state;

const run = (job: WorkerEvent, delivery = 1): Promise<void> =>
	processEvent(job, w.ctx({ oauth }), delivery, async () => DELIVERIES);

const mailSync = (mailboxId: string): WorkerEvent => ({
	type: "SYNC_MESSAGES",
	eventId: "mail",
	timestamp: Date.now(),
	accountId: w.account.accountId,
	mailboxId,
});

/** Runs what is on the queue, and what that puts there. */
const runQueued = async (delivery = 1): Promise<void> => {
	for (;;) {
		const [next] = w.queue.sent.splice(0, 1);
		if (!next) return;
		await run(next.body as unknown as WorkerEvent, delivery);
	}
};

/** What a new sign-in starts, and somebody who looks at the calendar. */
const readCalendars = async (): Promise<void> => {
	await requestCalendarRefresh(w.client, w.account.accountConfigId, Date.now());
	await runQueued();
};

const calendar = async (): Promise<CalendarCollectionItem> => {
	const found = (
		await w.client.calendarCollection.listByAccountConfig(
			w.account.accountConfigId,
		)
	).find(({ remoteCalendarId }) => remoteCalendarId === PERSON);
	assert.ok(found);
	return found;
};

const rename = async (eventId: string, summary: string): Promise<void> => {
	const { calendarId } = await calendar();
	const object = await w.client.calendarObject.findByResourceName(
		calendarId,
		eventId,
	);
	assert.ok(object);
	const { accountConfigId } = w.account;
	await handlers.CalendarEventDetailOperations_updateCalendarEvent(
		{
			request: {
				params: { calendarObjectId: object.calendarObjectId },
				query: { calendarId },
				headers: {},
				requestBody: { summary },
			},
		} as never,
		{
			client: w.client,
			config: {},
			identity: { kind: "user", accountConfigId, sub: "ada", email: PERSON },
		} as never,
	);
};

const changes = async () =>
	(
		await w.client.calendarStore.repos.calendarChange.list(
			w.account.accountConfigId,
			w.account.accountId,
		)
	).map(({ state }) => state);

const written = async (): Promise<unknown[]> =>
	(await google.requests())
		.filter(({ method }) => method === "PATCH")
		.map(({ status }) => status);

const summaryAtGoogle = async (eventId: string): Promise<unknown> => {
	const response = await fetch(
		`${google.origin}/calendar/v3/calendars/${PERSON}/events/${eventId}`,
		{
			headers: { authorization: `Bearer ${await google.accessToken(PERSON)}` },
		},
	);
	return ((await response.json()) as { summary: string }).summary;
};

const arrived = async (): Promise<string> => {
	const { id } = await google.addEvent({ account: PERSON }, LUNCH);
	await readCalendars();
	return id;
};

describe("a sign-in for the calendar beside an app password", () => {
	it("ends without the mail and puts a change back, and only an edit after the new one goes out", async () => {
		await signIn();
		const eventId = await arrived();
		const before = await account();
		await google.endSignIn(PERSON);

		await rename(eventId, "Dinner");
		await runQueued(DELIVERIES);
		await rename(eventId, "Breakfast");
		await runQueued(DELIVERIES);

		const ended = await account();
		assert.equal(await signInState(), AccountSignInState.Ended);
		assert.equal(ended.oauthRefreshTokenHash, undefined);
		assert.equal(ended.connectionState, before.connectionState);
		assert.deepEqual(ended.syncedServices, before.syncedServices);
		assert.deepEqual(await changes(), ["Unconfirmed"]);
		assert.deepEqual(await written(), []);

		const inbox = await w.folder("INBOX");
		w.imap.deliver("INBOX", mail("<new@example.com>"));
		await run(mailSync(inbox.mailboxId));
		assert.equal(
			(await w.client.message.listAllByMailbox(inbox.mailboxId)).length,
			1,
		);

		w.queue.sent.length = 0;
		await signIn();
		await readCalendars();
		await readCalendars();

		assert.equal(await signInState(), AccountSignInState.Active);
		assert.deepEqual(await written(), []);

		await rename(eventId, "Supper");
		await runQueued(DELIVERIES);

		assert.deepEqual(await changes(), []);
		assert.deepEqual(await written(), [200]);
		assert.equal(await summaryAtGoogle(eventId), "Supper");
		assert.deepEqual(
			(await google.messages()).map(({ kind, to }) => `${kind} ${to}`),
			[`Update ${GUEST}`],
		);
	});

	it("goes on with the new sign-in in a job that heard the old one ended", async () => {
		await signIn();
		const eventId = await arrived();
		await rename(eventId, "Dinner");
		await google.endSignIn(PERSON);
		beforeRefresh = async () => {
			beforeRefresh = nothing;
			await signIn();
		};

		await runQueued(DELIVERIES);

		assert.equal(await signInState(), AccountSignInState.Active);
		assert.deepEqual(await changes(), []);
		assert.deepEqual(await written(), [200]);
	});

	it("goes on when Google only refuses the access token", async () => {
		await signIn();
		const eventId = await arrived();
		await rename(eventId, "Dinner");
		await google.failNext({
			method: "PATCH",
			with: { status: 401, reason: "authError" },
		});

		await runQueued(DELIVERIES);

		assert.deepEqual(await changes(), []);
		assert.deepEqual(await written(), [401, 200]);
		assert.equal(await signInState(), AccountSignInState.Active);
	});

	it("keeps the sign-in when Google refuses the client of the operator", async () => {
		await signIn();
		const eventId = await arrived();
		await rename(eventId, "Dinner");
		oauth = createAccessTokenService(async () => [listed], noopLogger);
		const before = await account();
		await google.failNext({
			path: "/token",
			with: { status: 401, reason: "invalid_client" },
		});

		await assert.rejects(runQueued(), /config/);

		assert.deepEqual(await account(), before);
		assert.deepEqual(await changes(), ["Pending"]);
	});

	it("says in the log that it ended, also when a job asks for reports first", async () => {
		await signIn();
		await arrived();
		const { calendarId, accountConfigId, accountId } = await calendar();
		await w.client.calendarCollection.update(accountConfigId, calendarId, {
			watchedUntil: 0,
		});
		await google.endSignIn(PERSON);
		oauth = createAccessTokenService(async () => [listed], noopLogger);
		w.logs.length = 0;

		await requestCalendarSync(w.client.queues.calendar, {
			accountId,
			accountConfigId,
			calendarId,
			requestedAt: Date.now(),
		});
		await runQueued();

		assert.deepEqual(
			w.logs.filter(({ level }) => level === "warn"),
			[{ level: "warn", fields: { accountId, errorCode: "invalid_grant" } }],
		);
	});
});

describe("a sign-in for the mail and the calendar", () => {
	it("ends for both when a job for the calendar finds out", async () => {
		await signIn([AccountService.Mail, AccountService.Calendar]);
		await arrived();
		const inbox = await w.folder("INBOX");
		await google.endSignIn(PERSON);
		await readCalendars();

		await run(mailSync(inbox.mailboxId));

		assert.equal(await signInState(), AccountSignInState.Ended);
		assert.equal((await account()).connectionState, "reauth_required");
	});
});
