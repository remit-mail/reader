/** A server that takes no login for sending says nothing about reading. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { after, before, describe, it } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	ConnectionState,
	OutboxMessageStatus,
	SyncPhase,
} from "@remit/domain-enums";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { MailConnectionError } from "@remit/mailbox-service/types";
import {
	type FakeSmtp,
	type FakeSmtpOptions,
	startFakeSmtp,
} from "@remit/smtp-service/test-fake-smtp";
import { buildDataPortsFromEnv } from "@remit/smtp-worker/data-ports";
import { handleSendMessage } from "@remit/smtp-worker/process";
import type { SyncMailboxesEvent } from "../events.js";
import { runSchedulerTick } from "../scheduler/run-tick.js";
import { MadeUpProvider, PROVIDER } from "../test-helpers/made-up-provider.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { syncMailboxes } from "./sync-mailboxes.js";

const REFUSAL = "535 5.7.8 Not with this login";
const providers = async () => [new MadeUpProvider().listed()];
/** One that the provider gave before the access ended, and that is kept a while. */
const tokenService = {
	getAccessToken: async () => ({
		accessToken: "a-token",
		expiresAt: 0,
		grantedScopes: [],
	}),
};

let store: Awaited<ReturnType<typeof openStore>>;
let smtp: FakeSmtp;
const answers: FakeSmtpOptions = {};

before(async () => {
	store = await openStore(providers);
	smtp = await startFakeSmtp(answers);
});

after(() => {
	smtp.close();
	store.close();
});

const accountWith = async (authType: "Password" | "Oauth"): Promise<World> => {
	const w = await store.world(
		undefined,
		authType === "Password"
			? {}
			: {
					authType: AccountAuthType.Oauth,
					provider: PROVIDER,
					passwordHash: undefined,
					oauthRefreshTokenHash: await encryptRefreshToken(
						"a-token",
						store.client.secrets,
					),
				},
	);
	await w.client.account.update(w.account.accountId, {
		smtpEnabled: true,
		smtpHost: "smtp.example.invalid",
		smtpPort: 587,
		smtpTls: false,
	});
	return w;
};

/** Sends a mail, with its job delivered twice, and answers how the mail stands. */
const send = async ({ client, account }: World, outboxMessageId: string) => {
	const { accountId, accountConfigId } = account;
	await client.outboxMessage.update(accountConfigId, outboxMessageId, {
		status: OutboxMessageStatus.queued,
	});
	const ports = await buildDataPortsFromEnv();
	for (const delivery of [1, 2]) {
		await handleSendMessage(
			{
				type: "SEND_MESSAGE",
				eventId: randomUUID(),
				timestamp: Date.now(),
				accountId,
				outboxMessageId,
			},
			{
				ports,
				secrets: client.secrets,
				storage: client.storage,
				messageManagement: recordingQueue(),
				tokenService,
				providers,
				getSocket: (_request, callback) => {
					const connection = connect(smtp.port, "127.0.0.1", () =>
						callback(null, { connection }),
					);
				},
				turns: new Map(),
				recordSmtpFailure: () => {},
			},
			delivery,
		);
	}
	return client.outboxMessage.get(accountConfigId, outboxMessageId);
};

/** The sync that the scheduler orders by itself, when nobody has the app open. */
const scheduledSync = async (w: World, pool = w.ctx().pool) => {
	const queue = recordingQueue();
	await runSchedulerTick({
		accountService: w.client.account,
		queue: queue.fifo,
		log: w.log,
		tickIntervalMs: 300_000,
		offlineIntervalMs: 900_000,
		mailboxService: { listNeverReadWithMail: async () => [] },
		endLostChanges: async () => 0,
	});
	const ordered = queue.sent.find(
		({ body }) => body.accountId === w.account.accountId,
	);
	assert.ok(ordered, "the scheduler orders no sync");
	await syncMailboxes(
		ordered.body as unknown as SyncMailboxesEvent,
		w.ctx({ pool, oauth: tokenService }),
	);
};

for (const authType of ["Password", "Oauth"] as const) {
	describe(`a ${authType} account whose server refuses the login for sending`, () => {
		it("keeps its state and reads on, and sends the mail once when the person asks again", async () => {
			const w = await accountWith(authType);
			w.imap.addFolder("INBOX");
			const { accountId } = w.account;
			const before = await w.client.account.get(accountId);
			const { outbox } = await w.draft();
			smtp.mails.length = 0;
			answers.authResponse = `${REFUSAL}\r\n`;

			const refused = await send(w, outbox.outboxMessageId);

			assert.equal(refused.status, OutboxMessageStatus.failed);
			const words = String(refused.lastError);
			assert.ok(words.endsWith(`The server said: ${REFUSAL}`), words);
			assert.equal(words.includes("password"), authType === "Password");
			assert.deepEqual(await w.client.account.get(accountId), before);
			assert.equal(smtp.mails.length, 0);

			await scheduledSync(w);

			const { syncPhase, lastError } = await w.client.account.get(accountId);
			assert.notEqual(syncPhase, SyncPhase.error);
			assert.equal(lastError, undefined);

			delete answers.authResponse;
			const sent = await send(w, outbox.outboxMessageId);

			assert.equal(sent.status, OutboxMessageStatus.sent);
			assert.equal(smtp.mails.length, 1);
		});

		it("asks for a new sign-in once IMAP refuses too, also when the person only sends", async () => {
			const w = await accountWith(authType);
			const { accountId } = w.account;
			const { outbox } = await w.draft();
			answers.authResponse = `${REFUSAL}\r\n`;
			await send(w, outbox.outboxMessageId);
			const refusing = w.connectVia(() => ({
				getConnection: async () => {
					throw new MailConnectionError("auth", "IMAP refused the login");
				},
				disconnect: async () => {},
			}));

			// A password account also fails the job, as every refused password does.
			await scheduledSync(w, refusing).catch((error: unknown) => {
				assert.equal(authType, "Password");
				assert.ok(error instanceof MailConnectionError);
			});

			const { syncPhase, lastError, connectionState } =
				await w.client.account.get(accountId);
			assert.equal(syncPhase, SyncPhase.error);
			assert.equal(lastError, "IMAP refused the login");
			assert.equal(
				connectionState,
				authType === "Password"
					? w.account.connectionState
					: ConnectionState.ReauthRequired,
			);
		});
	});
}
