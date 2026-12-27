/**
 * A person with an app password at Gmail goes over to the Google sign-in: the
 * mail that is here stays, and what they send then is in Sent once. The sign-in
 * and the sending run against the stand-in for Google.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { connectAccount } from "@remit/backend/sign-in";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import { type RunningFakeGoogle, startFakeGoogle } from "@remit/fake-google";
import { handleAppendSentMessage } from "@remit/imap-worker/append-sent-message";
import { createConnectionScopeWithCredentials } from "@remit/imap-worker/connection-scope";
import {
	type AppendSentMessageEvent,
	createConnectionPool,
} from "@remit/imap-worker/process";
import { syncMessages } from "@remit/imap-worker/sync-messages";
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
import { directSmtpSocket } from "@remit/smtp-service";
import { buildDataPortsFromEnv } from "@remit/smtp-worker/data-ports";
import {
	handleSendMessage,
	type SendMessageContext,
	type SendMessageEvent,
} from "@remit/smtp-worker/process";
import { googlePlugin } from "./provider.js";

const PERSON = "ada@example.com";
const { Mail } = AccountService;

let google: RunningFakeGoogle;
let listed: ListedProvider;
let store: Awaited<ReturnType<typeof openStore>>;
const providers = async () => [listed];

before(async () => {
	google = await startFakeGoogle();
	await google.addAccount({ email: PERSON });
	const { imap, smtp } = await google.mailServers();
	listed = connectProvider(
		googlePlugin,
		{
			clientId: google.client.id,
			clientSecret: google.client.secret,
			redirectUri: "https://remit.example/callback",
			services: [Mail],
		},
		{
			authorizationEndpoint: `${google.origin}/o/oauth2/v2/auth`,
			tokenEndpoint: `${google.origin}/token`,
			imapServer: imap,
			smtpServer: smtp,
		},
	);
	store = await openStore(providers);
});

after(async () => {
	store.close();
	await google.close();
});

const withAppPassword = async (): Promise<World> => {
	const { imap } = await google.mailServers();
	return store.world(undefined, {
		email: PERSON,
		username: PERSON,
		imapHost: imap.host,
		imapPort: imap.port,
		imapTls: false,
	});
};

const signIn = async ({ client, account }: World) => {
	const { signIn: at, key } = listed.provider;
	const page = await fetch(
		at.authorizationUrl({ state: "state", services: [Mail], email: PERSON }),
		{ redirect: "manual" },
	);
	const back = new URL(page.headers.get("location") ?? "");
	return connectAccount(
		client,
		listed.provider,
		{
			accountConfigId: account.accountConfigId,
			nonce: "nonce",
			expiresAt: 0,
			provider: key,
			services: [Mail],
			picked: [Mail],
		},
		await at.redeem(back.searchParams.get("code") ?? "", [Mail]),
	);
};

const oauth = createAccessTokenService(providers, noopLogger);

describe("a Gmail account that goes over to the sign-in", () => {
	it("has the same mails after the next sync, and Google keeps all of them", async () => {
		const w = await withAppPassword();
		const inbox = await w.folder("INBOX");
		const { client, account, imap } = w;
		for (let mails = 0; mails < 3; mails += 1) await w.message(inbox);
		const mailsHere = async () =>
			(await client.message.listAllByMailbox(inbox.mailboxId))
				.map(({ messageId, uid }) => ({ messageId, uid }))
				.sort((one, other) => (one.uid ?? 0) - (other.uid ?? 0));
		const before = await mailsHere();
		const atGoogle = imap.messages("INBOX");

		const outcome = await signIn(w);
		await syncMessages(
			{
				type: "SYNC_MESSAGES",
				eventId: "after-the-move",
				timestamp: Date.now(),
				accountId: account.accountId,
				mailboxId: inbox.mailboxId,
			},
			w.ctx({ oauth }),
		);

		assert.equal(outcome.kind, "Connected");
		const accounts = await client.account.listAllByAccountConfig(
			account.accountConfigId,
		);
		assert.deepEqual(
			accounts.map(({ accountId, authType }) => [accountId, authType]),
			[[account.accountId, AccountAuthType.Oauth]],
		);
		assert.equal(before.length, 3);
		assert.deepEqual(await mailsHere(), before);
		assert.deepEqual(imap.messages("INBOX"), atGoogle);
	});

	/** Sends a mail, with the job delivered twice, and answers how its copy is looked for. */
	const sends = async ({ client, account, ctx }: World) => {
		const filing: RecordingQueue = recordingQueue();
		const sender: SendMessageContext = {
			ports: await buildDataPortsFromEnv(),
			secrets: client.secrets,
			storage: client.storage,
			messageManagement: filing,
			tokenService: oauth,
			providers,
			getSocket: directSmtpSocket,
			maxAttempts: 3,
			turns: new Map(),
			recordSmtpFailure: () => {},
		};
		const { accountId, accountConfigId } = account;
		const to = `${randomUUID()}@example.com`;
		const { outboxMessageId } = await client.outboxQueue.createAndSend({
			accountId,
			accountConfigId,
			fromAddress: PERSON,
			toAddresses: [to],
			subject: "Één mail",
			textBody: ".A dot first\nand a line\r\nin two ways, with é",
			htmlBody: "<p>Hi</p>\n<p>é</p>",
		});
		const order: SendMessageEvent = {
			type: "SEND_MESSAGE",
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			outboxMessageId,
		};
		await handleSendMessage(order, sender, 1);
		await handleSendMessage(order, sender, 2);

		const [filed, ...more] = filing.sent;
		assert.ok(filed);
		assert.deepEqual(more, []);
		return {
			file: () =>
				handleAppendSentMessage(
					filed.body as unknown as AppendSentMessageEvent,
					ctx({
						oauth,
						pool: createConnectionPool(
							{ size: 1, overflow: "Open" },
							createConnectionScopeWithCredentials,
						),
					}),
					1,
				),
			row: () => client.outboxMessage.get(accountConfigId, outboxMessageId),
			copies: async () =>
				(await google.sentMails()).filter((mail) => mail.to.includes(to))
					.length,
		};
	};

	it("sends a mail once, and finds the one copy that Google files", async () => {
		const w = await withAppPassword();
		await signIn(w);
		const { file, row, copies } = await sends(w);

		await file();
		await file();

		assert.equal(await copies(), 1);
		await assert.rejects(row());
	});

	it("has sent a mail, also when the sign-in ends before its copy is found", async () => {
		const w = await withAppPassword();
		await signIn(w);
		const { file, row, copies } = await sends(w);
		await google.endSignIn(PERSON);

		await file();

		assert.equal(await copies(), 1);
		const { status, lastError, textBody } = await row();
		assert.equal(status, OutboxMessageStatus.sent);
		assert.equal(lastError, undefined);
		assert.match(textBody ?? "", /A dot first/);
	});
});
