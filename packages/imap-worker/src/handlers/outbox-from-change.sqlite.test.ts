/**
 * A person who picks another From account on a saved message sends from that
 * account: the login, the From, the files and the copy in Sent.
 *
 * From the save the composer makes to the copy in Sent, over SQLite: the API's
 * own operations, the real send worker with a mail server that records the login
 * and the mail, and the real filing on one mail server per account.
 */

import assert from "node:assert/strict";
import net from "node:net";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
	createOutboxMessageFor,
	sendOutboxMessageFor,
	updateOutboxMessageFor,
} from "@remit/backend/outbox-operations";
import type { OutboxMessageItem } from "@remit/data-ports";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { MailboxSpecialUse, OutboxMessageStatus } from "@remit/domain-enums";
import {
	type FakeSmtp,
	startFakeSmtp,
} from "@remit/smtp-service/test-fake-smtp";
import { buildDataPortsFromEnv } from "@remit/smtp-worker/data-ports";
import {
	handleSendMessage,
	type SendMessageContext,
	type SendMessageEvent,
} from "@remit/smtp-worker/process";
import type { AppendSentMessageEvent } from "../events.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { handleAppendSentMessage } from "./append-sent-message.js";

const FILE = Buffer.from("q1,q2\n1,2\n");
const API_CONFIG = {
	contentDeliveryDomain: "https://content.test",
	auth: { mode: "GatewayAuthorizer" },
} as never;

let store: Awaited<ReturnType<typeof openStore>>;
let smtp: FakeSmtp;
let filing: RecordingQueue;
let worker: SendMessageContext;
let first: World;
let second: World;
let runs = 0;

const openAccount = async (
	accountConfigId: string,
	email: string,
): Promise<World> => {
	const world = await store.world(accountConfigId);
	await world.folder("Sent", { specialUse: MailboxSpecialUse.Sent });
	const account = await world.client.account.update(world.account.accountId, {
		email,
		username: email,
		smtpEnabled: true,
		smtpHost: "smtp.example.invalid",
		smtpPort: 587,
		smtpTls: false,
	});
	return { ...world, account };
};

before(async () => {
	store = await openStore();
});

after(() => store.close());

beforeEach(async () => {
	runs += 1;
	smtp = await startFakeSmtp();
	filing = recordingQueue();
	first = await openAccount(`cfg-${runs}`, "person@first.example");
	second = await openAccount(`cfg-${runs}`, "person@second.example");
	worker = {
		ports: await buildDataPortsFromEnv(),
		secrets: first.client.secrets,
		storage: first.client.storage,
		messageManagement: filing,
		tokenService: {
			getAccessToken: () => Promise.reject(new Error("no OAuth account here")),
		},
		getSocket: (_request, callback) => {
			const connection = net.connect(smtp.port, "127.0.0.1", () =>
				callback(null, { connection }),
			);
		},
		maxAttempts: 3,
		recordSmtpFailure: () => {},
	};
});

afterEach(() => smtp.close());

/** A draft with one file, saved on the first account. */
const savedDraft = async (): Promise<OutboxMessageItem> => {
	const { outboxMessageId } = await createOutboxMessageFor(
		first.client,
		API_CONFIG,
		first.account.accountConfigId,
		{
			accountId: first.account.accountId,
			toAddresses: ["friend@example.com"],
			subject: "Quarterly numbers",
			textBody: "See you Thursday.",
		},
	);
	const draft = { ...first.account, outboxMessageId };
	const stored = await first.client.outboxAttachment.storeInline({
		...draft,
		filename: "numbers.csv",
		contentType: "text/csv",
		content: FILE,
	});
	assert.equal(stored.outcome, "Minted");
	if (stored.outcome !== "Minted") throw new Error("the file was refused");
	await first.client.outboxAttachment.complete({
		...draft,
		outboxAttachmentId: stored.reservation.outboxAttachmentId,
	});
	return row(outboxMessageId);
};

const row = (outboxMessageId: string) =>
	first.client.outboxMessage.get(
		first.account.accountConfigId,
		outboxMessageId,
	);

/** The save the composer makes, naming the account on the screen. */
const saveFrom = (outboxMessageId: string, accountId: string) =>
	updateOutboxMessageFor(
		first.client,
		API_CONFIG,
		first.account.accountConfigId,
		outboxMessageId,
		{ accountId, subject: "Quarterly numbers" },
	);

const send = (outboxMessageId: string) =>
	sendOutboxMessageFor(
		first.client,
		API_CONFIG,
		first.account.accountConfigId,
		outboxMessageId,
	);

const ordered = () =>
	first
		.queued()
		.filter(
			(body) => body.type === "SEND_MESSAGE",
		) as unknown as SendMessageEvent[];

const deliver = async (): Promise<void> => {
	for (const event of ordered()) await handleSendMessage(event, worker, 1);
};

const file = async (): Promise<void> => {
	for (const { body } of filing.sent) {
		const event = body as unknown as AppendSentMessageEvent;
		const world = event.accountId === first.account.accountId ? first : second;
		await handleAppendSentMessage(event, world.ctx(), 1);
	}
};

const logins = () =>
	smtp.authCommands.map(
		(command) =>
			Buffer.from(command.split(" ")[2] ?? "", "base64")
				.toString()
				.split("\0")[1],
	);

/** What the server recorded is pieces of data; a lone dot ends each mail. */
const mails = () => smtp.received.join("").split("\r\n.\r\n").slice(0, -1);

const headerOf = (raw: string, name: string) =>
	new RegExp(`^${name}: (.*)$`, "m").exec(raw)?.[1]?.trim();

const filesIn = (raw: string) => ({
	name: /filename=(\S+)/.exec(raw)?.[1],
	carried: raw.includes(FILE.toString("base64")),
});

const assertSentFromSecond = async (outboxMessageId: string): Promise<void> => {
	assert.deepEqual(logins(), [second.account.email]);
	const [mail = "", ...more] = mails();
	assert.deepEqual(more, []);
	const copies = second.imap.messages("Sent");
	assert.equal(copies.length, 1);
	assert.deepEqual(first.imap.messages("Sent"), []);
	for (const raw of [mail, copies[0]?.raw.toString("utf8") ?? ""]) {
		assert.equal(headerOf(raw, "From"), second.account.email);
		assert.match(headerOf(raw, "Message-ID") ?? "", /@second\.example>$/);
		assert.deepEqual(filesIn(raw), { name: "numbers.csv", carried: true });
	}
	await assert.rejects(row(outboxMessageId), /not found/);
};

describe("a saved message whose From is changed", () => {
	it("goes out from that account, with its file and its copy in Sent", async () => {
		const { outboxMessageId } = await savedDraft();

		const saved = await saveFrom(outboxMessageId, second.account.accountId);
		assert.equal(saved.accountId, second.account.accountId);
		assert.equal(saved.fromAddress, second.account.email);
		assert.equal(saved.attachments.length, 1);

		await send(outboxMessageId);
		await deliver();
		await file();

		await assertSentFromSecond(outboxMessageId);
	});

	it("goes out from that account after it failed on the first one", async () => {
		const { outboxMessageId } = await savedDraft();
		smtp.close();
		smtp = await startFakeSmtp({ dataFinalResponse: "550 5.7.1 Refused\r\n" });
		await send(outboxMessageId);
		await deliver();
		assert.equal(
			(await row(outboxMessageId)).status,
			OutboxMessageStatus.failed,
		);
		smtp.close();
		smtp = await startFakeSmtp();
		first.queue.sent.length = 0;

		await saveFrom(outboxMessageId, second.account.accountId);
		await send(outboxMessageId);
		await deliver();
		await file();

		await assertSentFromSecond(outboxMessageId);
	});

	it("keeps its file when the first account's files are purged", async () => {
		const { outboxMessageId } = await savedDraft();
		await saveFrom(outboxMessageId, second.account.accountId);
		await first.client.storage.deletePrefix(
			`accounts/${first.account.accountConfigId}/${first.account.accountId}/`,
		);

		await send(outboxMessageId);
		await deliver();
		await file();

		await assertSentFromSecond(outboxMessageId);
	});

	it("is not touched by an event from before the change", async () => {
		const { outboxMessageId } = await savedDraft();
		first.refuseSends(new Error("the answer of the queue was lost"));
		await assert.rejects(send(outboxMessageId));
		first.refuseSends(undefined);
		await saveFrom(outboxMessageId, second.account.accountId);
		await send(outboxMessageId);

		const [stale, own] = ordered();
		assert.equal(stale?.accountId, first.account.accountId);
		assert.equal(own?.accountId, second.account.accountId);
		await handleSendMessage(stale as SendMessageEvent, worker, 1);
		assert.deepEqual(smtp.received, []);
		await handleSendMessage(own as SendMessageEvent, worker, 1);

		const [filed] = filing.sent.map((sent) => sent.body);
		await handleAppendSentMessage(
			{ ...filed, accountId: first.account.accountId } as never,
			first.ctx(),
			1,
		);
		assert.deepEqual(first.imap.messages("Sent"), []);
		await file();

		await assertSentFromSecond(outboxMessageId);
	});
});

describe("a From change that is refused", () => {
	const refused = async (
		draft: OutboxMessageItem,
		accountId: string,
		statusCode: number,
	): Promise<void> => {
		await assert.rejects(saveFrom(draft.outboxMessageId, accountId), {
			statusCode,
		});
		const { accountId: kept, fromAddress } = await row(draft.outboxMessageId);
		assert.deepEqual(
			{ kept, fromAddress },
			{ kept: draft.accountId, fromAddress: draft.fromAddress },
		);
	};

	it("names an account of somebody else", async () => {
		const stranger = await openAccount(`other-${runs}`, "x@other.example");
		await refused(await savedDraft(), stranger.account.accountId, 403);
	});

	it("names an account that is being removed", async () => {
		await second.client.account.update(second.account.accountId, {
			deletedAt: 1,
		});
		await refused(await savedDraft(), second.account.accountId, 404);
	});

	for (const status of [
		OutboxMessageStatus.queued,
		OutboxMessageStatus.sending,
		OutboxMessageStatus.sent,
	]) {
		it(`comes in while the message is ${status}`, async () => {
			const draft = await savedDraft();
			await first.client.outboxMessage.update(
				draft.accountConfigId,
				draft.outboxMessageId,
				{ status },
			);
			await refused(draft, second.account.accountId, 409);
		});
	}

	it("is on a calendar message, whose text names the first account", async () => {
		const invitation = await first.client.outboxQueue.createAndSendScheduled(
			{
				accountId: first.account.accountId,
				accountConfigId: first.account.accountConfigId,
				fromAddress: first.account.email,
				toAddresses: ["friend@example.com"],
			},
			{
				calendarObjectId: `cal-${runs}`,
				recipient: "friend@example.com",
				method: "REQUEST",
				sequence: 0,
				icalData: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
			} as never,
		);
		await first.client.outboxMessage.update(
			invitation.accountConfigId,
			invitation.outboxMessageId,
			{ status: OutboxMessageStatus.failed },
		);
		await refused(invitation, second.account.accountId, 409);
		await saveFrom(invitation.outboxMessageId, first.account.accountId);
	});
});
