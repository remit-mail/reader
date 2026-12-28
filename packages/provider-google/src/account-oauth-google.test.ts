/** Connecting a Google account over the real routes, against the stand-in for Google. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type {
	AccountResponse,
	ConfigDescriptionResponse,
	OAuthStartRequest,
} from "@remit/api-openapi-types";
import { telemetryHandler } from "@remit/backend/api-fixture";
import { createCalendarSqliteClient } from "@remit/backend/calendar-sqlite-fixture";
import { _resetForTest, type RemitClient } from "@remit/backend/client";
import { signState } from "@remit/backend/oauth-state";
import { cookieOfStart } from "@remit/backend/sign-in-cookie-fixture";
import { testApiConfig } from "@remit/backend/test-config";
import type { AccountItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	CalendarChangeKind,
	CalendarChangeState,
	CalendarColor,
	ConnectionState,
} from "@remit/domain-enums";
import {
	type MailServers,
	type RunningFakeGoogle,
	type SignInAnswer,
	startFakeGoogle,
} from "@remit/fake-google";
import { connectProvider } from "@remit/mail-oauth-service";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { googlePlugin } from "./provider.js";

const WEB_ORIGIN = "https://mail.example.com";
const CALLBACK = "/accounts/oauth/google/callback";
const EVENTS = "https://www.googleapis.com/auth/calendar.events";
const MAIL = "https://mail.google.com/";
const { Mail, Calendar } = AccountService;

let google: RunningFakeGoogle;
let client: RemitClient;
let cleanup: () => void;
let handler: ReturnType<typeof telemetryHandler>;
let sub: string;
let calendarJobs: RecordingQueue;
let gmail: MailServers;
/** The accounts whose mails that wait for a password were ordered. */
let ordered: string[];

const request = async (
	httpMethod: string,
	path: string,
	body: unknown = null,
	queryStringParameters: Record<string, string> | null = null,
	cookie?: string,
): Promise<APIGatewayProxyResult> =>
	handler(
		{
			httpMethod,
			path,
			headers: { "content-type": "application/json", cookie },
			queryStringParameters,
			body: body === null ? null : JSON.stringify(body),
			requestContext: {
				authorizer: { claims: { sub, email: `${sub}@example.com` } },
			},
		} as unknown as APIGatewayProxyEvent,
		{ awsRequestId: `req-${randomUUID()}`, functionName: "test" },
	);

const answered = async <T>(asked: Promise<APIGatewayProxyResult>) => {
	const response = await asked;
	assert.equal(response.statusCode, 200, response.body);
	return JSON.parse(response.body) as T;
};

const config = () =>
	answered<ConfigDescriptionResponse>(request("GET", "/config"));

/** Goes to Google's page, and stops where Google sends the browser back. */
const consent = async (
	start: OAuthStartRequest = {},
	answer: SignInAnswer = {},
): Promise<Record<string, string>> => {
	const { authorizationUrl } = await answered<{ authorizationUrl: string }>(
		request("POST", "/accounts/oauth/google/start", {
			services: [Calendar],
			...start,
		}),
	);
	await google.nextSignIn(answer);
	const page = await fetch(authorizationUrl, { redirect: "manual" });
	const back = new URL(page.headers.get("location") ?? "");
	return Object.fromEntries(back.searchParams);
};

/** What the app finds in its address after the callback. */
const comeBack = async (query: Record<string, string>) => {
	const response = await request(
		"GET",
		CALLBACK,
		null,
		query,
		cookieOfStart(query.state),
	);
	assert.equal(response.statusCode, 302, response.body);
	const location = new URL(String(response.headers?.Location));
	assert.equal(
		location.origin + location.pathname,
		`${WEB_ORIGIN}/settings/accounts`,
	);
	return Object.fromEntries(location.searchParams);
};

const signIn = async (...how: Parameters<typeof consent>) =>
	comeBack(await consent(...how));

const accounts = () =>
	client.account.listAllByAccountConfig(deriveAccountConfigId(sub));

const onlyAccount = async (): Promise<AccountItem> => {
	const [account, ...others] = await accounts();
	assert.ok(account);
	assert.equal(others.length, 0);
	return account;
};

const appPasswordInput = (email: string) => ({
	email,
	password: "app-password",
	imapHost: "imap.example.com",
	imapPort: 993,
	imapTls: true,
	imapStartTls: false,
	smtpHost: "smtp.example.com",
});

const addAppPassword = (email: string, more: object = {}) =>
	answered<AccountResponse>(
		request("POST", "/accounts", { ...appPasswordInput(email), ...more }),
	);

const addGmailPassword = (email: string, more: object = {}) =>
	addAppPassword(email, {
		imapHost: gmail.imap.host,
		imapPort: gmail.imap.port,
		imapTls: false,
		smtpHost: gmail.smtp.host,
		smtpPort: gmail.smtp.port,
		...more,
	});

/** A person at Google with an address that no other test uses. */
const person = async (email = `ada-${randomUUID()}@example.com`) => {
	const id = randomUUID();
	await google.addAccount({ email, id });
	return { email, id };
};

/** The first two reads of the accounts wait for each other, as in two callbacks at once. */
const readAccountsAtOnce = (): void => {
	const { account } = client;
	const read = account.listAllByAccountConfig.bind(account);
	const both = Promise.withResolvers<void>();
	let reads = 0;
	account.listAllByAccountConfig = async (id) => {
		const found = await read(id);
		reads += 1;
		if (reads === 2) {
			both.resolve();
			account.listAllByAccountConfig = read;
		}
		await both.promise;
		return found;
	};
};

before(async () => {
	_resetForTest();
	process.env.FAKE_KMS_DATAKEY = "0".repeat(64);
	process.env.AWS_REGION = "eu-west-1";
	process.env.AWS_ACCESS_KEY_ID = "test";
	process.env.AWS_SECRET_ACCESS_KEY = "test";
	google = await startFakeGoogle();
	gmail = await google.mailServers();
	const providers = [
		connectProvider(
			googlePlugin,
			{
				clientId: google.client.id,
				clientSecret: google.client.secret,
				redirectUri: `${WEB_ORIGIN}/api${CALLBACK}`,
				services: [Mail, Calendar],
			},
			{
				authorizationEndpoint: `${google.origin}/o/oauth2/v2/auth`,
				tokenEndpoint: `${google.origin}/token`,
				imapServer: gmail.imap,
				smtpServer: gmail.smtp,
			},
		),
		{ provider: madeUpProvider() },
	];
	({ client, cleanup } = await createCalendarSqliteClient(
		async () => providers,
	));
	calendarJobs = recordingQueue();
	mock.method(
		client.outboxQueue,
		"sendWaitingForPassword",
		async (accountId: string) => {
			ordered.push(accountId);
		},
	);
	client = {
		...client,
		queues: { ...client.queues, calendar: calendarJobs },
	} as RemitClient;
	handler = telemetryHandler(
		client,
		testApiConfig({
			corsAllowedOrigins: [WEB_ORIGIN],
			providers: async () => providers,
		}),
	);
});

beforeEach(() => {
	sub = randomUUID();
	calendarJobs.sent.length = 0;
	ordered = [];
});

after(async () => {
	_resetForTest();
	cleanup();
	await google.close();
});

describe("the providers in the config", () => {
	it("are those with a client, with what they can bring", async () => {
		const [google, ...others] = (await config()).signInProviders;

		assert.deepEqual(others, []);
		assert.equal(google.key, "google");
		assert.deepEqual(google.services, [Mail, Calendar]);
		assert.ok(google.imapHosts.includes("imap.googlemail.com"));
	});
});

describe("a person who signs in with Google", () => {
	it("gets an account with only a calendar", async () => {
		const { email, id } = await person();

		const back = await signIn({ email });

		const account = await onlyAccount();
		assert.deepEqual(back, {
			provider: "google",
			connected: account.accountId,
		});
		assert.equal(account.authType, AccountAuthType.Oauth);
		assert.equal(account.providerAccountId, id);
		assert.deepEqual(account.syncedServices, [Calendar]);
		assert.deepEqual(ordered, []);
		const tested = await request("POST", "/accounts/test-connection", {
			accountId: account.accountId,
			username: email,
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
		});
		assert.equal(tested.statusCode, 400, tested.body);
		assert.deepEqual((await config()).accounts[0].signIn, {
			provider: "google",
			name: "Google",
			state: "Active",
			grantedServices: [Calendar],
			outsideClassification: "NotNeeded",
		});
	});

	for (const isHere of [false, true]) {
		it(`gets no mail when the IMAP server refuses them, ${isHere ? "and keeps their calendar" : "and no account"}`, async () => {
			const { email } = await person();
			await google.refuseNextLogin("imap");
			// Only a calendar needs no login there.
			if (isHere) await signIn({ email });
			const before = await accounts();
			assert.equal(before.length, isHere ? 1 : 0);

			const back = await signIn({ services: [Mail, Calendar], email });

			assert.deepEqual(back, {
				provider: "google",
				oauthError: "mail_login_failed",
			});
			assert.deepEqual(await accounts(), before);
			assert.deepEqual(ordered, []);
		});
	}

	it("gets the first read of their calendars, also when it can't be queued", async () => {
		const { email } = await person();
		await signIn({ email });
		const { accountId, accountConfigId } = await onlyAccount();

		const [{ body }, ...more] = calendarJobs.sent;
		assert.deepEqual(more, []);
		assert.deepEqual(
			[body.type, body.accountId, body.accountConfigId, body.calendarId],
			["SYNC_CALENDAR", accountId, accountConfigId, undefined],
		);

		await client.calendarStore.commit([
			{
				kind: "ConnectCalendar",
				calendar: {
					accountConfigId,
					accountId,
					remoteCalendarId: "team@example.com",
					remoteAddress: "team@example.com",
					displayName: "Team",
					color: CalendarColor.Cal1,
					timezone: "Europe/Amsterdam",
					readOnly: false,
					subscriptionEnabled: true,
				},
			},
		]);
		const [team] =
			await client.calendarCollection.listByAccountConfig(accountConfigId);
		assert.ok(team);
		await client.calendarCollection.update(accountConfigId, team.calendarId, {
			syncCursor: "cursor",
		});
		await signIn({ accountId });
		assert.deepEqual(
			calendarJobs.sent.slice(1).map((job) => job.body.calendarId),
			[undefined, team.calendarId],
		);

		await client.calendarCollection.update(accountConfigId, team.calendarId, {
			watchedUntil: Date.now(),
		});
		calendarJobs.answer(async () => {
			throw new Error("the queue is down");
		});
		const again = await signIn({ accountId });
		calendarJobs.answer(async () => ({}));
		assert.equal(again.connected, accountId);
		// So the next look asks for reports of changes with the new sign-in.
		const { watchedUntil } = await client.calendarCollection.get(
			accountConfigId,
			team.calendarId,
		);
		assert.equal(watchedUntil, 0);
	});

	it("has one account after two callbacks at once", async () => {
		const { email } = await person();
		const [first, second] = [
			await consent({ email }),
			await consent({ email }),
		];

		readAccountsAtOnce();
		const backs = await Promise.all([comeBack(first), comeBack(second)]);

		const { accountId } = await onlyAccount();
		assert.deepEqual(
			backs.map(({ connected }) => connected),
			[accountId, accountId],
		);
	});

	it("keeps the account when the address changed at Google", async () => {
		const { email, id } = await person();
		await signIn({ email });
		const { accountId } = await onlyAccount();
		const changed = `new-${email}`;
		await google.addAccount({ email: changed, id });

		const back = await signIn({}, { account: changed });

		const account = await onlyAccount();
		assert.equal(back.connected, accountId);
		assert.equal(account.accountId, accountId);
		assert.equal(account.email, changed);
		assert.equal(account.username, changed);
	});

	it("is another person when the address went to somebody else", async () => {
		const { email } = await person();
		await signIn({ email });
		const before = await onlyAccount();
		await person(email);

		const back = await signIn({ email });

		const all = await accounts();
		assert.equal(all.length, 2);
		assert.notEqual(back.connected, before.accountId);
		assert.deepEqual(await client.account.get(before.accountId), before);
	});

	it("gets a new account after the old one was removed", async () => {
		const { email } = await person();
		await signIn({ email });
		const { accountId } = await onlyAccount();
		await client.account.markRemoved(accountId, Date.now());

		const back = await signIn({ email });

		assert.ok(back.connected);
		assert.notEqual(back.connected, accountId);
		const removed = await client.account.get(accountId);
		assert.equal(removed.oauthRefreshTokenHash, undefined);
	});

	it("keeps the old sign-in when a box at Google had no tick", async () => {
		const { email } = await person();
		await signIn({ email });
		const before = await onlyAccount();

		const back = await signIn({ email }, { untick: [EVENTS] });

		assert.deepEqual(back, {
			provider: "google",
			oauthError: "scope_not_granted",
			oauthEmail: email,
			missingServices: Calendar,
		});
		assert.deepEqual(await onlyAccount(), before);
	});

	it("gets their mail and calendar, at Google's own servers", async () => {
		const { email } = await person();

		const back = await signIn({ services: [Mail, Calendar], email });

		const account = await onlyAccount();
		assert.deepEqual(back, {
			provider: "google",
			connected: account.accountId,
		});
		assert.deepEqual(account.syncedServices, [Mail, Calendar]);
		assert.equal(account.username, email);
		assert.equal(account.imapPort, gmail.imap.port);
		assert.equal(account.smtpPort, gmail.smtp.port);
		assert.equal(account.smtpEnabled, true);
	});

	it("turns on only what they ticked, and hears what is missing", async () => {
		const { email } = await person();
		const both = { services: [Mail, Calendar], email };

		const calendar = await signIn(both, { untick: [MAIL] });

		const { accountId, syncedServices } = await onlyAccount();
		assert.deepEqual(calendar, {
			provider: "google",
			connected: accountId,
			missingServices: Mail,
		});
		assert.deepEqual(syncedServices, [Calendar]);

		assert.equal((await signIn(both)).connected, accountId);
		assert.deepEqual((await onlyAccount()).syncedServices, [Mail, Calendar]);
	});

	it("gets nothing when they ticked nothing", async () => {
		const { email } = await person();

		const back = await signIn({ email }, { untick: [EVENTS] });

		assert.equal(back.oauthError, "scope_not_granted");
		assert.deepEqual(await accounts(), []);
	});

	it("gets mail on an account from before Google had mail here", async () => {
		const { email } = await person();
		await signIn({ email });
		const { accountId } = await onlyAccount();
		await client.account.update(accountId, {
			imapHost: "",
			smtpHost: "",
			smtpEnabled: false,
		});

		await signIn({ services: [Mail], accountId });

		const account = await onlyAccount();
		assert.equal(account.imapPort, gmail.imap.port);
		assert.equal(account.smtpEnabled, true);
	});

	it("can't come back with the state of another provider", async () => {
		const { code } = await consent({ email: (await person()).email });
		const state = await signState(
			{
				accountConfigId: deriveAccountConfigId(sub),
				nonce: "nonce",
				expiresAt: Date.now() + 60_000,
				provider: "example",
				services: [Calendar],
				picked: [Calendar],
			},
			google.client.secret,
		);

		const response = await request(
			"GET",
			CALLBACK,
			null,
			{ code, state },
			cookieOfStart(state),
		);

		assert.equal(response.statusCode, 400);
		assert.deepEqual(await accounts(), []);
	});
});

describe("an account with an app password", () => {
	it("gets its calendar on the same row, and keeps its mail as it was", async () => {
		const name = `ada.${randomUUID()}`;
		await person(`${name.replace(".", "")}@gmail.com`);
		const { accountId } = await addAppPassword(`${name}@googlemail.com`);
		const before = await onlyAccount();

		const back = await signIn(
			{},
			{ account: `${name.replace(".", "")}@gmail.com` },
		);

		const {
			provider,
			providerAccountId,
			grantedScopes,
			oauthRefreshTokenHash,
			oauthTokenUpdatedAt,
			syncedServices,
			updatedAt,
			...mail
		} = await onlyAccount();
		assert.equal(back.connected, accountId);
		assert.equal(provider, "google");
		assert.ok(
			providerAccountId && oauthRefreshTokenHash && oauthTokenUpdatedAt,
		);
		assert.deepEqual(syncedServices, [Mail, Calendar]);
		assert.deepEqual({ ...before, ...mail }, before);
	});

	it("is one account after two callbacks at once", async () => {
		const { email } = await person();
		const { accountId } = await addAppPassword(email);
		const [first, second] = [
			await consent({ email }),
			await consent({ email }),
		];

		readAccountsAtOnce();
		const backs = await Promise.all([comeBack(first), comeBack(second)]);

		assert.equal((await onlyAccount()).accountId, accountId);
		assert.deepEqual(
			backs.map(({ connected }) => connected),
			[accountId, accountId],
		);
	});

	it("refuses another mailbox than its own", async () => {
		const { email } = await person();
		const other = await person();
		const { accountId } = await addAppPassword(email);
		const before = await onlyAccount();

		const back = await signIn({ accountId }, { account: other.email });

		assert.deepEqual(back, {
			provider: "google",
			oauthError: "other_mailbox",
			oauthEmail: other.email,
			accountId,
		});
		assert.deepEqual(await onlyAccount(), before);
	});

	it("shows when Google ended the sign-in, and keeps its mail", async () => {
		const { email } = await person();
		const { accountId, signIn: none } = await addAppPassword(email);
		await signIn({ accountId });
		await client.account.update(accountId, {}, ["oauthRefreshTokenHash"]);

		const [account] = (await config()).accounts;

		assert.equal(none, undefined);
		assert.equal(account.signIn?.state, "Ended");
		assert.equal(account.connectionState, ConnectionState.NotAuthenticated);
		assert.equal((await signIn({ accountId })).connected, accountId);
		assert.equal((await config()).accounts[0].signIn?.state, "Active");
	});

	it("turns its calendar off and on without another sign-in", async () => {
		const { email } = await person();
		const { accountId } = await addAppPassword(email);
		const turn = (syncedServices: string[]) =>
			request("PATCH", `/accounts/${accountId}`, { syncedServices });
		assert.equal((await turn([Mail, Calendar])).statusCode, 400);
		await signIn({ accountId });

		for (const services of [[Mail], [Mail, Calendar]]) {
			const account = await answered<AccountResponse>(turn(services));
			assert.deepEqual(account.syncedServices, services);
		}
	});

	it("goes on the account that has only the calendar of this person", async () => {
		const { email } = await person();
		const { connected } = await signIn({ email });

		const account = await addAppPassword(email);

		assert.equal(account.accountId, connected);
		assert.equal(account.authType, AccountAuthType.Password);
		assert.equal(account.signIn?.state, "Active");
		assert.deepEqual(account.syncedServices, [Mail, Calendar]);
		assert.equal((await onlyAccount()).imapHost, "imap.example.com");
		const again = await request("POST", "/accounts", appPasswordInput(email));
		assert.equal(again.statusCode, 409);
	});

	it("doesn't go on it when another account already has the mailbox", async () => {
		const { email } = await person();
		await addAppPassword(email);
		const other = await person();
		const { connected } = await signIn({ email: other.email });
		await client.account.update(connected, { email, username: email });

		const again = await request("POST", "/accounts", appPasswordInput(email));

		assert.equal(again.statusCode, 409);
		assert.equal(
			(await client.account.get(connected)).authType,
			AccountAuthType.Oauth,
		);
	});

	it("has only the outgoing server that the person entered", async () => {
		const { email } = await person();
		const { connected } = await signIn({ email });
		await client.account.update(connected, {
			smtpHost: "smtp.provider.example",
			smtpStartTls: true,
			smtpPasswordHash: "of-before",
		});

		await answered(
			request("POST", "/accounts", {
				...appPasswordInput(email),
				smtpHost: undefined,
			}),
		);

		const account = await onlyAccount();
		assert.equal(account.smtpEnabled, false);
		assert.equal(account.smtpHost, "");
		assert.equal(account.smtpStartTls, false);
		assert.equal(account.smtpPasswordHash, undefined);
	});

	it("keeps its mail when its person signs in again at the same moment", async () => {
		const { email } = await person();
		const { connected } = await signIn({ email });
		const back = await consent({ email });

		readAccountsAtOnce();
		await Promise.all([addAppPassword(email), comeBack(back)]);

		const account = await onlyAccount();
		assert.equal(account.accountId, connected);
		assert.equal(account.authType, AccountAuthType.Password);
		assert.equal(account.imapHost, "imap.example.com");
		assert.deepEqual(account.syncedServices, [Mail, Calendar]);
		assert.equal((await config()).accounts[0].signIn?.state, "Active");
	});

	it("is saved once when it is sent twice at the same moment", async () => {
		const { email } = await person();
		await signIn({ email });
		const add = (server: string) =>
			request("POST", "/accounts", {
				...appPasswordInput(email),
				imapHost: `imap.${server}`,
				smtpHost: `smtp.${server}`,
			});

		readAccountsAtOnce();
		const sent = await Promise.all([add("example.com"), add("example.org")]);

		const saved = sent.findIndex(({ statusCode }) => statusCode === 200);
		assert.equal(sent[1 - saved]?.statusCode, 409);
		const server = ["example.com", "example.org"][saved];
		const account = await onlyAccount();
		assert.equal(account.imapHost, `imap.${server}`);
		assert.equal(account.smtpHost, `smtp.${server}`);
	});
});

describe("a Gmail account with an app password", () => {
	it("moves to the sign-in on the same row", async () => {
		const name = `ada.${randomUUID()}`;
		const address = `${name.replace(".", "")}@gmail.com`;
		await person(address);
		const { accountId } = await addGmailPassword("alias@example.com", {
			username: name,
			smtpUsername: `${name}@googlemail.com`,
			smtpPassword: "app-password",
		});
		const before = await onlyAccount();
		assert.ok(before.passwordHash && before.smtpPasswordHash);

		const back = await signIn({ services: [Mail] }, { account: address });

		const account = await onlyAccount();
		assert.deepEqual(back, { provider: "google", connected: accountId });
		assert.equal(account.accountId, accountId);
		assert.equal(account.authType, AccountAuthType.Oauth);
		assert.equal(account.email, "alias@example.com");
		assert.equal(account.username, address);
		assert.equal(account.smtpUsername, "");
		assert.equal(account.passwordHash, undefined);
		assert.equal(account.smtpPasswordHash, undefined);
		assert.ok(account.oauthRefreshTokenHash);
		assert.deepEqual(account.syncedServices, [Mail]);
		assert.equal(account.connectionState, ConnectionState.NotAuthenticated);
		assert.deepEqual(ordered, [accountId]);
	});

	it("takes the calendar along, and moves for the picked account", async () => {
		const { email } = await person();
		const { accountId } = await addGmailPassword(email);
		await signIn({ accountId });

		const back = await signIn({ services: [Mail], accountId });

		assert.equal(back.connected, accountId);
		const account = await onlyAccount();
		assert.equal(account.authType, AccountAuthType.Oauth);
		assert.equal(account.passwordHash, undefined);
		assert.deepEqual(account.syncedServices, [Mail, Calendar]);
	});

	for (const server of ["imap", "smtp"] as const) {
		it(`stays as it is when the ${server} server refuses the sign-in`, async () => {
			const { email } = await person();
			await addGmailPassword(email);
			const before = await onlyAccount();
			await google.refuseNextLogin(server);

			const back = await signIn({ services: [Mail, Calendar], email });

			assert.deepEqual(back, {
				provider: "google",
				oauthError: "mail_login_failed",
			});
			assert.deepEqual(await onlyAccount(), before);
			assert.deepEqual(ordered, []);
		});
	}

	it("keeps its password when only the calendar was ticked", async () => {
		const { email } = await person();
		await addGmailPassword(email);
		const { passwordHash } = await onlyAccount();

		const back = await signIn(
			{ services: [Mail, Calendar], email },
			{ untick: [MAIL] },
		);

		const account = await onlyAccount();
		assert.equal(back.missingServices, Mail);
		assert.equal(account.authType, AccountAuthType.Password);
		assert.equal(account.passwordHash, passwordHash);
		assert.deepEqual(account.syncedServices, [Mail, Calendar]);
	});

	it("is one account after two callbacks at once", async () => {
		const { email } = await person();
		const { accountId } = await addGmailPassword(email);
		const start = { services: [Mail], email };
		const [first, second] = [await consent(start), await consent(start)];

		readAccountsAtOnce();
		const backs = await Promise.all([comeBack(first), comeBack(second)]);

		assert.equal((await onlyAccount()).accountId, accountId);
		assert.deepEqual(
			backs.map(({ connected }) => connected),
			[accountId, accountId],
		);
	});

	it("isn't added beside the sign-in that reads the same mailbox", async () => {
		const name = `ada.${randomUUID()}`;
		await person(`${name}@gmail.com`);
		await signIn({ services: [Mail] }, { account: `${name}@gmail.com` });
		const before = await onlyAccount();

		const response = await request("POST", "/accounts", {
			...appPasswordInput(`${name.replace(".", "")}@googlemail.com`),
			imapHost: gmail.imap.host,
		});

		assert.equal(response.statusCode, 409, response.body);
		assert.deepEqual(await onlyAccount(), before);
	});

	it("isn't read a second time by an account that has the calendar", async () => {
		const { email } = await person();
		await signIn({ email });
		const { accountId } = await onlyAccount();
		const { username } = await onlyAccount();
		await addGmailPassword(`other-${email}`, { username: `other-${email}` });
		const [other] = (await accounts()).filter(
			(account) => account.accountId !== accountId,
		);
		await client.account.update(other.accountId, { username });
		const before = await accounts();

		const back = await signIn({ services: [Mail], accountId });

		assert.equal(back.oauthError, "mail_uses_app_password");
		assert.deepEqual(await accounts(), before);
	});
});

describe("starting from an account", () => {
	it("isn't possible for one of somebody else, or of another provider", async () => {
		const { email } = await person();
		const { accountId } = await addAppPassword(email);
		const start = (body: object) =>
			request("POST", "/accounts/oauth/google/start", {
				services: [Calendar],
				...body,
			});
		await client.account.update(accountId, {
			authType: AccountAuthType.Oauth,
			provider: "microsoft",
		});

		const elsewhere = await start({ accountId });
		sub = randomUUID();
		const strange = await start({ accountId });

		assert.equal(elsewhere.statusCode, 400);
		assert.equal(JSON.parse(elsewhere.body).code, "other_provider");
		assert.equal(strange.statusCode, 404);
	});
});

describe("disconnecting", () => {
	const disconnect = (accountId: string) =>
		request("DELETE", `/accounts/${accountId}/sign-in`);

	it("takes the sign-in with its calendars, and leaves the mail", async () => {
		const { email } = await person();
		const { accountId } = await addAppPassword(email);
		const before = await onlyAccount();
		await signIn({ accountId });
		const accountConfigId = deriveAccountConfigId(sub);
		const { commit, repos } = client.calendarStore;
		await commit.call(client.calendarStore, [
			{
				kind: "ConnectCalendar",
				calendar: {
					accountConfigId,
					accountId,
					remoteCalendarId: email,
					remoteAddress: email,
					displayName: "Harbour",
					color: CalendarColor.Cal2,
					timezone: "Europe/Amsterdam",
					readOnly: false,
					subscriptionEnabled: true,
				},
			},
		]);
		const [calendar] =
			await repos.calendarCollection.listByAccountConfig(accountConfigId);
		await commit.call(client.calendarStore, [
			{
				kind: "PutChange",
				change: {
					calendarObjectId: randomUUID(),
					calendarId: calendar.calendarId,
					resourceName: "event",
					accountConfigId,
					recurrenceId: "",
					changeId: randomUUID(),
					kind: CalendarChangeKind.Put,
					state: CalendarChangeState.Pending,
					baseIcalData: "",
					icalData: "",
					reason: "",
				},
			},
		]);

		const account = await answered<AccountResponse>(disconnect(accountId));

		assert.equal(account.signIn, undefined);
		const { updatedAt, ...left } = await onlyAccount();
		assert.deepEqual({ ...left, updatedAt: before.updatedAt }, before);
		assert.deepEqual(await repos.calendarChange.list(accountConfigId), []);
		assert.deepEqual(
			await repos.calendarCollection.listByAccountConfig(accountConfigId),
			[],
		);
		assert.equal((await disconnect(accountId)).statusCode, 200);
		assert.equal((await signIn({ accountId })).connected, accountId);
	});

	it("is refused for an account that has nothing but its sign-in", async () => {
		const { email } = await person();
		await signIn({ email });
		const before = await onlyAccount();

		const response = await disconnect(before.accountId);

		assert.equal(response.statusCode, 400);
		assert.equal(JSON.parse(response.body).code, "mail_needs_sign_in");
		assert.deepEqual(await onlyAccount(), before);
	});

	it("isn't possible for an account of somebody else", async () => {
		const { email } = await person();
		const { accountId } = await addAppPassword(email);
		sub = randomUUID();

		assert.equal((await disconnect(accountId)).statusCode, 403);
	});
});
