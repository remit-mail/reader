import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { MailboxSpecialUse } from "@remit/domain-enums";
import type { WorkerEvent } from "./events.js";
import { processEvent } from "./processor.js";
import {
	openStore,
	type SeededMessage,
	type World,
} from "./test-helpers/test-world.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const storedPartPaths = new Map<string, string[]>();

/** A file that older versions wrote next to the body of every mail. */
const parsedFiles = new Map<string, string>();

const storeBody = async (w: World, message: SeededMessage): Promise<void> => {
	const { accountConfigId, accountId } = w.account;
	const { messageId } = message;
	const partPaths = (await w.client.envelope.listBodyParts(messageId)).map(
		(part) => part.partPath,
	);
	assert.ok(partPaths.length > 0, "the synced message has body-part rows");
	storedPartPaths.set(messageId, partPaths);
	const body = await w.client.storage.storeMessageBody({
		accountConfigId,
		accountId,
		messageId,
		content: Buffer.from(`Message-ID: ${message.messageIdHeader}\r\n\r\nhi`),
	});
	const parsedFile = body.uri.replace(/body\.eml$/, "parsed.json.gz");
	await writeFile(new URL(parsedFile), "{}");
	parsedFiles.set(messageId, parsedFile);
	for (const partPath of partPaths) {
		await w.client.storage.storeBodyPart({
			accountConfigId,
			accountId,
			messageId,
			partPath,
			content: Buffer.from("hi"),
		});
	}
	await w.client.message.update(messageId, { bodyStorageKey: body.uri });
};

const stored = async (w: World, message: SeededMessage) => {
	const { accountConfigId, accountId } = w.account;
	const { messageId } = message;
	const { storage } = w.client;
	const parsedFile = parsedFiles.get(messageId);
	assert.ok(parsedFile);
	return {
		body: await storage.retrieveMessageBody(
			accountConfigId,
			accountId,
			messageId,
		),
		parsed: await storage.exists(parsedFile),
		parts: await Promise.all(
			(storedPartPaths.get(messageId) ?? []).map((partPath) =>
				storage.retrieveBodyPart(
					accountConfigId,
					accountId,
					messageId,
					partPath,
				),
			),
		),
	};
};

const assertGone = async (w: World, message: SeededMessage): Promise<void> => {
	assert.equal(await w.row(message.messageId), undefined);
	const objects = await stored(w, message);
	assert.equal(objects.body, null);
	assert.equal(objects.parsed, false);
	assert.ok(objects.parts.length > 0);
	assert.ok(objects.parts.every((part) => part === null));
};

const assertKept = async (w: World, message: SeededMessage): Promise<void> => {
	const objects = await stored(w, message);
	assert.ok(objects.body);
	assert.ok(objects.parsed);
	assert.ok(objects.parts.length > 0);
	assert.ok(objects.parts.every((part) => part !== null));
};

const isEventOf =
	<T extends WorkerEvent["type"]>(type: T) =>
	(body: unknown): body is Extract<WorkerEvent, { type: T }> =>
		typeof body === "object" &&
		body !== null &&
		"type" in body &&
		body.type === type;

const queuedEvent = <T extends WorkerEvent["type"]>(
	w: World,
	type: T,
): Extract<WorkerEvent, { type: T }> => {
	const bodies: unknown[] = w.queued();
	const event = bodies.filter(isEventOf(type)).at(-1);
	assert.ok(event, `a ${type} was enqueued`);
	return event;
};

const run = (w: World, event: WorkerEvent) =>
	processEvent(event, w.ctx(), 1, async () => 3);

describe("removing a message's last row removes its stored objects", () => {
	it("a permanent delete removes the body, the parsed file of older versions and the parts", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const deleted = await w.message(inbox);
		const kept = await w.message(inbox);
		await storeBody(w, deleted);
		await storeBody(w, kept);
		await w.client.messageMove.deleteMessage(
			w.account.accountConfigId,
			deleted.messageId,
			w.account.accountId,
			{ permanent: true },
		);
		const event = queuedEvent(w, "MESSAGE_DELETE");

		await run(w, event);
		await run(w, event);

		await assertGone(w, deleted);
		await assertKept(w, kept);
	});

	it("Empty Trash removes the objects of every expunged message", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const trash = await w.folder("Trash", {
			specialUse: MailboxSpecialUse.Trash,
		});
		const trashed = [await w.message(trash), await w.message(trash)];
		const kept = await w.message(inbox);
		for (const message of [...trashed, kept]) await storeBody(w, message);
		await w.client.messageMove.emptyTrash(
			w.account.accountConfigId,
			w.account.accountId,
		);

		await run(w, queuedEvent(w, "EMPTY_TRASH"));

		for (const message of trashed) await assertGone(w, message);
		await assertKept(w, kept);
	});

	it("deleting a folder removes the objects of the mail in it", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const old = await w.folder("Old");
		const filed = await w.message(old);
		const kept = await w.message(inbox);
		await storeBody(w, filed);
		await storeBody(w, kept);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
			{ permanent: true },
		);
		const event = queuedEvent(w, "MAILBOX_DELETE");

		await run(w, event);
		await run(w, event);

		await assertGone(w, filed);
		await assertKept(w, kept);
	});

	it("a message another client expunged is dropped by sync with its objects", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const expunged = await w.message(inbox);
		const kept = await w.message(inbox);
		await storeBody(w, expunged);
		await storeBody(w, kept);
		w.imap.expunge("INBOX", expunged.uid);
		w.imap.renumber("INBOX", 2);

		await w.sync(inbox.mailboxId);
		await w.sync(inbox.mailboxId);
		await w.syncQueued();

		await assertGone(w, expunged);
		await assertKept(w, kept);
	});

	it("a permanent delete handed back when its event cannot be queued keeps the objects", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const deleted = await w.message(inbox);
		const kept = await w.message(inbox);
		await storeBody(w, deleted);
		await storeBody(w, kept);
		w.refuseSends(new Error("connect ECONNREFUSED 127.0.0.1:9324"));

		await assert.rejects(
			w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				deleted.messageId,
				w.account.accountId,
				{ permanent: true },
			),
			/ECONNREFUSED/,
		);

		await assertKept(w, deleted);
		await assertKept(w, kept);
	});
});
