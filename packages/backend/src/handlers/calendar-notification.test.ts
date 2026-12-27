/** What a provider's report of a change starts, over the real route. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { CalendarCollectionItem } from "@remit/data-ports";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	CalendarColor,
	ConnectionState,
} from "@remit/domain-enums";
import { connectProvider } from "@remit/mail-oauth-service";
import { googlePlugin } from "@remit/provider-google";
import { microsoftPlugin } from "@remit/provider-microsoft";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { telemetryHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import { signReport } from "../service/calendar-watch.js";
import { _resetForTest, type RemitClient } from "../service/data-client.js";
import { signText } from "../signed-text.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";

const CLIENT = {
	clientId: "client.apps.googleusercontent.com",
	clientSecret: "secret",
	redirectUri: "https://mail.example.com/api/accounts/oauth/google/callback",
	services: [AccountService.Calendar],
};

let client: RemitClient;
let cleanup: () => void;
let handler: ReturnType<typeof telemetryHandler>;
let jobs: RecordingQueue;
let calendar: CalendarCollectionItem;

/** A call as Google makes it, without a login. */
const report = async (
	text: string | undefined,
	{ state = "exists", provider = "google" } = {},
) => {
	const { statusCode, body } = await handler(
		{
			httpMethod: "POST",
			path: `/calendar-notifications/${provider}`,
			headers: {
				"X-Goog-Resource-State": state,
				...(text !== undefined && { "X-Goog-Channel-Token": text }),
			},
			queryStringParameters: null,
			body: null,
			requestContext: {},
		} as unknown as APIGatewayProxyEvent,
		{ awsRequestId: randomUUID(), functionName: "test" },
	);
	return { statusCode, body };
};

before(async () => {
	_resetForTest();
	const providers = async () => [
		connectProvider(googlePlugin, CLIENT),
		connectProvider(microsoftPlugin),
	];
	({ client, cleanup } = await createCalendarSqliteClient(providers));
	jobs = recordingQueue();
	client = {
		...client,
		queues: { ...client.queues, calendar: jobs },
	} as RemitClient;
	handler = telemetryHandler(client, testApiConfig({ providers }));
});
after(() => {
	_resetForTest();
	cleanup();
});

beforeEach(async () => {
	jobs.sent.length = 0;
	const accountConfigId = randomUUID();
	await client.accountConfig.create({
		accountConfigId,
		userId: accountConfigId,
	});
	const { accountId } = await client.account.create({
		accountConfigId,
		email: "ada@example.com",
		username: "ada@example.com",
		imapHost: "",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		smtpHost: "",
		smtpPort: 587,
		smtpTls: false,
		smtpStartTls: true,
		smtpEnabled: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
		authType: "oauth",
		provider: "google",
		providerAccountId: accountConfigId,
		oauthRefreshTokenHash: "token",
		syncedServices: [AccountService.Calendar],
	});
	await client.calendarStore.commit([
		{
			kind: "ConnectCalendar",
			calendar: {
				accountConfigId,
				accountId,
				remoteCalendarId: "team@example.com",
				displayName: "Team",
				color: CalendarColor.Cal1,
				timezone: "Europe/Amsterdam",
				readOnly: false,
				subscriptionEnabled: true,
			},
		},
	]);
	const [connected] =
		await client.calendarCollection.listByAccountConfig(accountConfigId);
	assert.ok(connected);
	calendar = connected;
});

describe("a report of a change", () => {
	it("starts one read of the calendar that remit signed for", async () => {
		const { statusCode } = await report(signReport(calendar, CLIENT));

		assert.equal(statusCode, 204);
		const { accountConfigId, accountId, calendarId } = calendar;
		assert.deepEqual(
			jobs.sent.map(({ body: { eventId, timestamp, ...body } }) => body),
			[{ type: "SYNC_CALENDAR", accountConfigId, accountId, calendarId }],
		);
	});

	it("starts nothing without the right text, and always gets the same answer", async () => {
		const right = signReport(calendar, CLIENT);
		const [config, id, signature] = right.split(".");
		const wrong = [
			undefined,
			"",
			"..",
			`${config}.${id}`,
			`${config}.${id}.`,
			`${config}.${randomUUID()}.${signature}`,
			`${randomUUID()}.${id}.${signature}`,
			`${right}x`,
			`${right}.`,
			`é${right.slice(1)}`,
			signReport(calendar, { ...CLIENT, clientSecret: "another" }),
			// The state of a sign-in goes to anybody who starts one.
			signText("oauth-state-signing", `${config}.${id}`, CLIENT.clientSecret),
		];
		const answers = new Set<string>();
		for (const text of wrong) {
			answers.add(JSON.stringify(await report(text)));
		}

		assert.deepEqual(
			[...answers].map((answer) => JSON.parse(answer).statusCode),
			[401],
		);
		assert.deepEqual(jobs.sent, []);
	});

	it("starts nothing when it only says that the reports began", async () => {
		const text = signReport(calendar, CLIENT);

		assert.equal((await report(text, { state: "sync" })).statusCode, 204);
		assert.deepEqual(jobs.sent, []);
	});

	it("isn't there for a provider that reports none", async () => {
		const text = signReport(calendar, CLIENT);
		for (const provider of ["microsoft", "example"]) {
			assert.equal((await report(text, { provider })).statusCode, 404);
		}
	});

	const gone: Record<string, () => Promise<unknown>> = {
		"calendar that is off": () =>
			client.calendarCollection.update(
				calendar.accountConfigId,
				calendar.calendarId,
				{ subscriptionEnabled: false },
			),
		"calendar that is gone": () =>
			client.calendarCollection.delete(
				calendar.accountConfigId,
				calendar.calendarId,
			),
		"removed account": () =>
			client.account.markRemoved(calendar.accountId, Date.now()),
		"account whose sign-in was taken off": async () => {
			const { accountConfigId, accountId } = calendar;
			await client.account.update(accountId, {
				authType: AccountAuthType.Password,
			});
			await client.calendarStore.commit([
				{ kind: "RemoveSignIn", accountConfigId, accountId },
			]);
		},
		"account whose calendar is off": () =>
			client.account.update(calendar.accountId, {
				syncedServices: [AccountService.Mail],
			}),
	};
	for (const [what, happens] of Object.entries(gone)) {
		it(`starts nothing for a ${what}`, async () => {
			await happens();

			const { statusCode } = await report(signReport(calendar, CLIENT));

			assert.equal(statusCode, 204);
			assert.deepEqual(jobs.sent, []);
		});
	}

	it("says that it failed when the read can't be queued", async () => {
		jobs.answer(async () => {
			throw new Error("the queue is down");
		});
		const { statusCode } = await report(signReport(calendar, CLIENT));
		jobs.answer(async () => ({}));

		assert.equal(statusCode, 500);
	});
});
