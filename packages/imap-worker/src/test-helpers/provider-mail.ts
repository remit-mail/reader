import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { connectAccount } from "@remit/backend/sign-in";
import type { MailboxItem } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import { noopLogger } from "@remit/logger";
import {
	createAccessTokenService,
	type ListedProvider,
	type ServerAddress,
} from "@remit/mail-oauth-service";
import { directSmtpSocket } from "@remit/smtp-service";
import { buildDataPortsFromEnv } from "@remit/smtp-worker/data-ports";
import {
	handleSendMessage,
	type SendMessageEvent,
} from "@remit/smtp-worker/process";
import { createConnectionPool } from "../connection-pool.js";
import { createConnectionScopeWithCredentials } from "../connection-scope.js";
import type { AppendSentMessageEvent } from "../events.js";
import { handleAppendSentMessage } from "../handlers/append-sent-message.js";
import { syncMessages } from "../handlers/sync-messages.js";
import { openStore, type World } from "./test-world.js";

const { Mail } = AccountService;

/** What a stand-in for a provider has to do for these tests. */
export interface MailStandIn {
	mailServers(): Promise<{ imap: ServerAddress }>;
	sentMails(): Promise<{ to: string[] }[]>;
	endSignIn(account: string): Promise<void>;
	close(): Promise<void>;
}

/** The mail of one person at a provider, over the real store. */
export const openProviderMail = async (
	listed: ListedProvider,
	standIn: MailStandIn,
	person: string,
) => {
	const providers = async () => [listed];
	const store = await openStore(providers);
	/** Every time a new one, so nothing keeps an access token from before. */
	const oauth = () => createAccessTokenService(providers, noopLogger);

	const withAppPassword = async (): Promise<World> => {
		const { imap } = await standIn.mailServers();
		return store.world(undefined, {
			email: person,
			username: person,
			imapHost: imap.host,
			imapPort: imap.port,
			imapTls: false,
		});
	};

	const signIn = async ({ client, account }: World) => {
		const { signIn: at, key } = listed.provider;
		const page = await fetch(
			at.authorizationUrl({ state: "state", services: [Mail], email: person }),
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

	const sync = (w: World, { mailboxId }: MailboxItem): Promise<void> =>
		syncMessages(
			{
				type: "SYNC_MESSAGES",
				eventId: randomUUID(),
				timestamp: Date.now(),
				accountId: w.account.accountId,
				mailboxId,
			},
			w.ctx({ oauth: oauth() }),
		);

	/** Sends a mail, with the job delivered twice, and answers how its copy is looked for. */
	const sends = async ({ client, account, ctx }: World) => {
		const filing = recordingQueue();
		const { accountId, accountConfigId } = account;
		const to = `${randomUUID()}@example.com`;
		const { outboxMessageId } = await client.outboxQueue.createAndSend({
			accountId,
			accountConfigId,
			fromAddress: person,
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
		const ports = await buildDataPortsFromEnv();
		for (const delivery of [1, 2]) {
			await handleSendMessage(
				order,
				{
					ports,
					secrets: client.secrets,
					storage: client.storage,
					messageManagement: filing,
					tokenService: oauth(),
					providers,
					getSocket: directSmtpSocket,
					maxAttempts: 3,
					turns: new Map(),
					recordSmtpFailure: () => {},
				},
				delivery,
			);
		}

		const [filed, ...more] = filing.sent;
		assert.ok(filed);
		assert.deepEqual(more, []);
		return {
			file: (delivery = 1) =>
				handleAppendSentMessage(
					filed.body as unknown as AppendSentMessageEvent,
					ctx({
						oauth: oauth(),
						pool: createConnectionPool(
							{ size: 1, overflow: "Open" },
							createConnectionScopeWithCredentials,
						),
					}),
					delivery,
				),
			copies: async () =>
				(await standIn.sentMails()).filter((mail) => mail.to.includes(to))
					.length,
			isGone: async () => {
				await assert.rejects(
					client.outboxMessage.get(accountConfigId, outboxMessageId),
				);
			},
			staysSent: async () => {
				const { status, lastError, textBody } = await client.outboxMessage.get(
					accountConfigId,
					outboxMessageId,
				);
				assert.equal(status, OutboxMessageStatus.sent);
				assert.equal(lastError, undefined);
				assert.match(textBody ?? "", /A dot first/);
			},
		};
	};

	return {
		withAppPassword,
		signIn,
		sync,
		sends,
		close: async () => {
			store.close();
			await standIn.close();
		},
	};
};

export type ProviderMail = Awaited<ReturnType<typeof openProviderMail>>;

/**
 * What holds at every provider with mail: a person with an app password goes over
 * to the sign-in, the mail that is here stays, and what they send then is in Sent
 * once.
 */
export const describeProviderMail = (
	name: string,
	person: string,
	start: () => Promise<{ listed: ListedProvider; standIn: MailStandIn }>,
): void => {
	describe(`${name} and an account that goes over to the sign-in`, () => {
		let standIn: MailStandIn;
		let mail: ProviderMail;

		before(async () => {
			const started = await start();
			standIn = started.standIn;
			mail = await openProviderMail(started.listed, standIn, person);
		});
		after(() => mail.close());

		it("have the same mails after the next sync, here and there", async () => {
			const w = await mail.withAppPassword();
			const inbox = await w.folder("INBOX");
			const { client, account, imap } = w;
			for (let mails = 0; mails < 3; mails += 1) await w.message(inbox);
			const mailsHere = async () =>
				(await client.message.listAllByMailbox(inbox.mailboxId))
					.map(({ messageId, uid }) => ({ messageId, uid }))
					.sort((one, other) => (one.uid ?? 0) - (other.uid ?? 0));
			const before = await mailsHere();
			const mailsThere = imap.messages("INBOX");

			const outcome = await mail.signIn(w);
			await mail.sync(w, inbox);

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
			assert.deepEqual(imap.messages("INBOX"), mailsThere);
		});

		it("send a mail once, and find the one copy that the server files", async () => {
			const w = await mail.withAppPassword();
			await mail.signIn(w);
			const { file, isGone, copies } = await mail.sends(w);

			await file();
			await file();

			assert.equal(await copies(), 1);
			await isGone();
		});

		it("have sent a mail, also when the sign-in ends before its copy is found", async () => {
			const w = await mail.withAppPassword();
			await mail.signIn(w);
			const { file, staysSent, copies } = await mail.sends(w);
			await standIn.endSignIn(person);

			await file();

			assert.equal(await copies(), 1);
			await staysSent();
		});
	});
};
