import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { inspect } from "node:util";
import type { OutboxMessageItem } from "@remit/data-ports";
import { MailboxSpecialUse, OutboxMessageStatus } from "@remit/domain-enums";
import {
	contentHashOf,
	SENT_COPY_HEADERS,
} from "@remit/mailbox-service/content-hash";
import { eml } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { AppendSentMessageEvent } from "../events.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { handleAppendSentMessage } from "./append-sent-message.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	outbox: OutboxMessageItem;
	event: AppendSentMessageEvent;
}

/**
 * A message composed and sent through the service the API calls, then marked
 * sent the way the SMTP worker marks it once the relay accepted it.
 */
const arrange = async (
	options: { sentFolder?: boolean; attachment?: Buffer } = {},
): Promise<Arranged> => {
	const w = await store.world();
	await w.folder("INBOX");
	if (options.sentFolder !== false) {
		await w.folder("Sent", { specialUse: MailboxSpecialUse.Sent });
	}
	const { outbox: draft } = await w.draft(options.attachment);
	const outbox = await w.client.outboxQueue.send(
		w.account.accountConfigId,
		draft.outboxMessageId,
	);
	await w.client.outboxMessage.update(
		w.account.accountConfigId,
		outbox.outboxMessageId,
		{ status: OutboxMessageStatus.sent, sentAt: Date.now() },
	);
	return {
		w,
		outbox,
		event: {
			type: "APPEND_SENT_MESSAGE",
			eventId: `evt-${outbox.outboxMessageId}`,
			timestamp: Date.now(),
			accountId: w.account.accountId,
			outboxMessageId: outbox.outboxMessageId,
		} as AppendSentMessageEvent,
	};
};

const run = (a: Arranged, receiveCount = 1) =>
	handleAppendSentMessage(a.event, a.w.ctx(), receiveCount);

const outboxRow = (a: Arranged) =>
	a.w.client.outboxMessage
		.get(a.w.account.accountConfigId, a.outbox.outboxMessageId)
		.catch(() => undefined);

describe("filing a sent message", () => {
	it("stores a seen copy under its own Message-ID in Sent and drops the outbox row", async () => {
		const a = await arrange();

		await run(a);

		const [copy] = a.w.imap.messages("Sent");
		assert.equal(copy?.messageIdHeader, `<${a.outbox.messageIdValue}>`);
		assert.ok(copy?.flags.includes("\\Seen"));
		assert.match(
			copy?.raw.toString("utf8") ?? "",
			/Subject: Quarterly numbers/,
		);
		assert.equal(await outboxRow(a), undefined);
	});

	// #679: the Sent copy carries the files the wire copy carried, and the row
	// was the only reference to them, so they go with it.
	it("files the copy with its attachment and removes the stored file", async () => {
		const a = await arrange({ attachment: Buffer.from("q1,q2\n1,2\n") });

		await run(a);

		const raw = a.w.imap.messages("Sent")[0]?.raw.toString("utf8") ?? "";
		assert.match(raw, /^Content-Type: multipart\/mixed;/m);
		assert.match(raw, /filename=numbers\.csv/);
		assert.deepEqual(
			await a.w.client.storage.listOutboxAttachments(
				a.w.account.accountConfigId,
				a.w.account.accountId,
				a.outbox.outboxMessageId,
			),
			[],
		);
	});

	it("settles the row as unfiled when the account has no Sent folder", async () => {
		const a = await arrange({ sentFolder: false });

		await run(a);

		assert.equal(a.w.imap.connections, 0);
		const row = await outboxRow(a);
		assert.equal(row?.status, OutboxMessageStatus.unfiled);
		assert.equal(
			row?.lastError,
			"This message was sent, but remit found no Sent folder in this account for the copy. Choose one in Settings for your next messages.",
		);
	});

	it("files nothing while the message has not been sent yet", async () => {
		const a = await arrange();
		await a.w.client.outboxMessage.update(
			a.w.account.accountConfigId,
			a.outbox.outboxMessageId,
			{ status: OutboxMessageStatus.queued },
		);

		await run(a);

		assert.deepEqual(a.w.imap.commands("APPEND"), []);
		assert.equal((await outboxRow(a))?.status, OutboxMessageStatus.queued);
	});

	it("keeps the row and redelivers a refused APPEND within the budget", async () => {
		const a = await arrange();
		a.w.imap.failNext.APPEND = new Error("Connection reset");

		await assert.rejects(run(a), /Connection reset/);

		assert.equal((await outboxRow(a))?.status, OutboxMessageStatus.sent);
	});

	it("settles the row as unfiled on the last attempt instead of dead-lettering it", async () => {
		const a = await arrange();
		a.w.imap.failNext.APPEND = Object.assign(new Error("Command failed"), {
			responseText: "Mailbox is full",
		});

		await run(a, 3);

		const row = await outboxRow(a);
		assert.equal(row?.status, OutboxMessageStatus.unfiled);
		assert.equal(
			row?.lastError,
			"This message was sent, but remit couldn't store a copy in Sent. You don't need to send it again. The server said: Mailbox is full",
		);
	});

	it("names a file that is gone on the row, and by its id in the log", async () => {
		const a = await arrange({ attachment: Buffer.from("q1,q2\n1,2\n") });
		const { accountConfigId, accountId } = a.w.account;
		const { outboxMessageId } = a.outbox;
		const [file] = await a.w.client.outboxAttachment.listFor(
			accountConfigId,
			outboxMessageId,
		);
		assert.ok(file);
		await a.w.client.storage.deleteOutboxAttachment(
			accountConfigId,
			accountId,
			outboxMessageId,
			file.outboxAttachmentId,
		);

		await run(a, 3);

		const row = await outboxRow(a);
		assert.equal(row?.status, OutboxMessageStatus.unfiled);
		assert.match(String(row?.lastError), /"numbers\.csv" could not be read/);
		const logged = inspect(a.w.logs, { depth: null });
		assert.ok(
			logged.includes(
				`Sent: OutboxAttachmentUnavailableError: Attachment ${file.outboxAttachmentId} could not be read`,
			),
		);
		assert.doesNotMatch(logged, /numbers\.csv/);
	});

	// #858: a redelivery after the APPEND landed must not file a second copy.
	it("files nothing a second time when the copy was already recorded", async () => {
		const a = await arrange();
		await a.w.client.outboxMessage.update(
			a.w.account.accountConfigId,
			a.outbox.outboxMessageId,
			{ appendedUid: 41 },
		);

		await run(a);

		assert.deepEqual(a.w.imap.commands("APPEND"), []);
		assert.equal(await outboxRow(a), undefined);
	});

	it("acks an event whose outbox row is already gone", async () => {
		const a = await arrange();
		await a.w.client.outboxMessage.delete(
			a.w.account.accountConfigId,
			a.outbox.outboxMessageId,
		);

		await run(a);

		assert.equal(a.w.imap.connections, 0);
	});
});

describe("a mail that the server files in Sent by itself", () => {
	const TEXT = "See you Thursday.";

	/** Sent out, with the copy that the server keeps under the same Message-ID. */
	const sentOut = async ({
		folder = { path: "Sent Mail", use: "\\Sent" },
		copy: { text = TEXT, ...headers } = {},
	}: {
		folder?: { path: string; use: string };
		copy?: Record<string, string>;
	} = {}) => {
		const a = await arrange({ sentFolder: false });
		a.w.imap.addFolder(folder.path, { attributes: [folder.use] });
		const mail = {
			"Message-ID": `<${a.outbox.messageIdValue}>`,
			From: "person@example.com",
			Date: "Tue, 14 Nov 2023 22:13:20 +0000",
			Subject: "Quarterly numbers",
		};
		a.event.filedContentHash = contentHashOf(
			eml(mail, TEXT),
			SENT_COPY_HEADERS,
		);
		const copy = eml({ Received: "by the server", ...mail, ...headers }, text);
		const arrives = () => a.w.imap.deliver(folder.path, copy);
		return { a, arrives, folder };
	};

	it("is found there, also when its copy comes late, and never stored again", async () => {
		const { a, arrives, folder } = await sentOut();
		await assert.rejects(run(a), /shows no copy/);
		assert.equal((await outboxRow(a))?.status, OutboxMessageStatus.sent);
		arrives();

		await run(a, 2);

		assert.equal(await outboxRow(a), undefined);
		assert.equal(a.w.imap.messages(folder.path).length, 1);
		assert.deepEqual(a.w.imap.commands("APPEND"), []);
	});

	for (const [name, options] of Object.entries({
		"the server wrote another From on it": {
			copy: { From: "somebody@example.com" },
		},
		"Sent is hidden and only All Mail has it": {
			folder: { path: "All Mail", use: "\\All" },
		},
	})) {
		it(`is found when ${name}`, async () => {
			const { a, arrives } = await sentOut(options);
			arrives();

			await run(a);

			assert.equal(await outboxRow(a), undefined);
			assert.deepEqual(a.w.imap.commands("APPEND"), []);
		});
	}

	it("stays sent with its text when only another mail has its Message-ID", async () => {
		const { a, arrives } = await sentOut({
			copy: { text: "See you on Friday." },
		});
		arrives();
		const ordered = a.w.queued().length;

		await run(a, 3);

		const row = await outboxRow(a);
		assert.equal(row?.status, OutboxMessageStatus.sent);
		assert.equal(row?.lastError, undefined);
		assert.equal(row?.textBody, TEXT);
		assert.deepEqual(a.w.imap.commands("APPEND"), []);
		assert.equal(a.w.queued().length, ordered);
		assert.match(inspect(a.w.logs, { depth: null }), /shows no copy/);
	});
});
