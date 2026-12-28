/**
 * One sign-in at Microsoft for mail and calendar, with a token for each, over the
 * real store.
 */
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { requestCalendarRefresh } from "@remit/backend/calendar-refresh";
import { connectAccount } from "@remit/backend/sign-in";
import { AccountService } from "@remit/domain-enums";
import {
	type RunningFakeMicrosoft,
	startFakeMicrosoft,
} from "@remit/fake-microsoft";
import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import { noopLogger } from "@remit/logger";
import {
	type AccountServiceName,
	connectProvider,
	createAccessTokenService,
	type ListedProvider,
} from "@remit/mail-oauth-service";
import { microsoftPlugin } from "./provider.js";

const { Mail, Calendar } = AccountService;
const BOTH = [Mail, Calendar];
const CALENDARS = "https://graph.microsoft.com/Calendars.ReadWrite";
const NINE = { dateTime: "2027-09-01T09:00:00", timeZone: "UTC" };
const TEN = { dateTime: "2027-09-01T10:00:00", timeZone: "UTC" };

let store: Awaited<ReturnType<typeof openStore>>;
let microsoft: RunningFakeMicrosoft;
let listed: ListedProvider;
let people = 0;

before(async () => {
	microsoft = await startFakeMicrosoft();
	const { imap, smtp } = await microsoft.mailServers();
	const signIn = `${microsoft.origin}/common/oauth2/v2.0`;
	listed = connectProvider(
		microsoftPlugin,
		{
			clientId: microsoft.client.id,
			clientSecret: microsoft.client.secret,
			redirectUri: "https://remit.example/callback",
			services: BOTH,
		},
		{
			authorizationEndpoint: `${signIn}/authorize`,
			tokenEndpoint: `${signIn}/token`,
			graphApi: `${microsoft.origin}/v1.0`,
			imapServer: imap,
			smtpServer: smtp,
		},
	);
	store = await openStore(async () => [listed]);
});
after(async () => {
	store.close();
	await microsoft.close();
});

/** Somebody at Microsoft with one event, who has nothing in remit yet. */
const newPerson = async () => {
	people += 1;
	const email = `person-${people}@example.com`;
	await microsoft.addAccount({ email });
	await microsoft.addEvent(
		{ account: email },
		{ subject: "Planning", start: NINE, end: TEN },
	);
	const w = await store.world();
	await w.client.account.delete(w.account.accountId);
	return { w, email };
};

const signIn = async (
	{ client, account: { accountConfigId } }: World,
	email: string,
	services: AccountServiceName[],
	picked = services,
) => {
	const { signIn: at, key } = listed.provider;
	const page = await fetch(
		at.authorizationUrl({ state: "state", services, email }),
		{ redirect: "manual" },
	);
	const code = new URL(page.headers.get("location") ?? "").searchParams.get(
		"code",
	);
	const state = { accountConfigId, nonce: "nonce", expiresAt: 0 };
	return connectAccount(
		client,
		listed.provider,
		{ ...state, provider: key, services, picked },
		await at.redeem(code ?? "", services),
	);
};

/** Runs what a look at the calendar starts, and gives the titles that it shows. */
const calendarOf = async (w: World): Promise<string[]> => {
	const { accountConfigId } = w.account;
	const oauth = createAccessTokenService(async () => [listed], noopLogger);
	w.queue.sent.length = 0;
	await requestCalendarRefresh(w.client, accountConfigId, Date.now());
	for (;;) {
		const [next] = w.queue.sent.splice(0, 1);
		if (!next) break;
		const job = next.body as unknown as Parameters<typeof processEvent>[0];
		const ctx: ProcessContext = w.ctx({ oauth });
		await processEvent(job, ctx, 1, async () => 3);
	}
	const calendars =
		await w.client.calendarCollection.listByAccountConfig(accountConfigId);
	const events = await Promise.all(
		calendars.map(({ calendarId }) =>
			w.client.calendarObject.listByCalendar(calendarId),
		),
	);
	return events.flat().map(({ summary }) => summary ?? "");
};

const onlyAccount = async ({ client, account }: World) => {
	const [found, ...others] = await client.account.listAllByAccountConfig(
		account.accountConfigId,
	);
	assert.ok(found);
	assert.deepEqual(others, []);
	return found;
};

it("brings mail and calendar with one page", async () => {
	const { w, email } = await newPerson();

	assert.equal((await signIn(w, email, BOTH)).kind, "Connected");

	assert.deepEqual((await onlyAccount(w)).syncedServices, BOTH);
	assert.deepEqual(await calendarOf(w), ["Planning"]);
});

for (const [first, second] of [
	[Mail, Calendar],
	[Calendar, Mail],
] as const) {
	it(`adds ${second} to an account with only ${first}`, async () => {
		const { w, email } = await newPerson();
		await signIn(w, email, [first]);
		const before = await onlyAccount(w);
		assert.deepEqual(before.syncedServices, [first]);

		await signIn(w, email, BOTH, [second]);

		const account = await onlyAccount(w);
		assert.equal(account.accountId, before.accountId);
		assert.deepEqual([...account.syncedServices].sort(), [...BOTH].sort());
		assert.deepEqual(await calendarOf(w), ["Planning"]);
	});
}

it("brings the mail alone when Microsoft doesn't give the calendar", async () => {
	const { w, email } = await newPerson();
	await microsoft.nextSignIn({ account: email, withhold: [CALENDARS] });

	await signIn(w, email, BOTH);

	assert.deepEqual((await onlyAccount(w)).syncedServices, [Mail]);
	assert.deepEqual(await calendarOf(w), []);
});

it("ends when Microsoft ends it, and goes on after a new one", async () => {
	const { w, email } = await newPerson();
	await signIn(w, email, [Calendar]);
	assert.deepEqual(await calendarOf(w), ["Planning"]);
	await microsoft.endSignIn(email);
	await microsoft.addEvent(
		{ account: email },
		{ subject: "Later", start: NINE, end: TEN },
	);

	assert.deepEqual(await calendarOf(w), ["Planning"]);
	const ended = await onlyAccount(w);
	assert.equal(ended.oauthRefreshTokenHash, undefined);

	await signIn(w, email, [Calendar]);
	assert.deepEqual((await calendarOf(w)).sort(), ["Later", "Planning"]);
	assert.equal((await onlyAccount(w)).accountId, ended.accountId);
});
