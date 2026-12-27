import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { composeFolderRoleAppointmentName } from "@remit/data-ports/folder-role";
import { CanonicalMailboxRole } from "@remit/domain-enums";
import {
	openStore,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "./test-helpers/test-store.js";
import {
	NoTrashMailboxError,
	StaleTrashAppointmentError,
	TrashService,
	UnconfirmedTrashMailboxError,
} from "./trash.js";

let store: Store;
let queue: RecordingQueue;
let account: AccountItem;
let inbox: MailboxItem;
let service: TrashService;

beforeEach(async () => {
	store = await openStore();
	queue = recordingQueue();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	service = new TrashService({ ...store, queue: queue.fifo });
});

afterEach(() => store.close());

/** The person chose this folder as Trash. */
const appoint = (mailboxId: string) =>
	store.accountSetting.upsert({
		accountConfigId: account.accountConfigId,
		name: composeFolderRoleAppointmentName(
			account.accountId,
			CanonicalMailboxRole.Trash,
		),
		value: { kind: "String", value: mailboxId },
	});

/** The ways an account can have a Trash folder, or none. */
const SETUPS = {
	flagged: () =>
		seedMailbox(store, account, "INBOX/Trash", { specialUse: "Trash" }),
	proposed: async () => {
		await seedMailbox(store, account, "INBOX/Prullenbak");
		return seedMailbox(store, account, "Trash");
	},
	appointed: async () => {
		await seedMailbox(store, account, "Deleted");
		const bin = await seedMailbox(store, account, "Bin");
		await appoint(bin.mailboxId);
		return bin;
	},
	stale: async () => {
		await appoint("appointed-and-gone");
		return seedMailbox(store, account, "Trash", { specialUse: "Trash" });
	},
	none: async () => undefined,
};

const mailIn = async (mailbox: MailboxItem, uid: number): Promise<string> =>
	(await seedMessage(store, account, mailbox, uid)).message.messageId;

const placeOf = async (messageId: string) => {
	const [place] = await store.message.placesOf([messageId]);
	return place;
};

const empty = () =>
	service.emptyTrash(account.accountConfigId, account.accountId);

describe("deleting mail", () => {
	for (const setup of ["flagged", "proposed", "appointed"] as const) {
		it(`moves it to a Trash that is ${setup}, and leaves what is there`, async () => {
			const trash = await SETUPS[setup]();
			const listed = await mailIn(inbox, 5);
			const trashed = await mailIn(trash, 6);
			const moved = await service.moveToTrash(account.accountId, [
				listed,
				trashed,
			]);
			assert.deepEqual(
				moved.map(({ messageId, mailboxId }) => [messageId, mailboxId]),
				[[listed, inbox.mailboxId]],
			);
			assert.equal((await placeOf(listed))?.listedIn, trash.mailboxId);
			assert.deepEqual(
				queue.sent.map(({ body }) => [body.type, body.messageId]),
				[["MOVE_MAIL", listed]],
			);
		});
	}

	for (const [setup, error] of [
		["none", NoTrashMailboxError],
		["stale", StaleTrashAppointmentError],
	] as const) {
		it(`changes nothing when the Trash is ${setup}`, async () => {
			await SETUPS[setup]();
			const messageId = await mailIn(inbox, 5);
			await assert.rejects(
				service.moveToTrash(account.accountId, [messageId]),
				error,
			);
			assert.equal((await placeOf(messageId))?.listedIn, inbox.mailboxId);
			assert.deepEqual(queue.sent, []);
		});
	}
});

describe("emptying Trash", () => {
	for (const setup of ["flagged", "appointed"] as const) {
		it(`takes the mail of a Trash that is ${setup}, and no other`, async () => {
			const trash = await SETUPS[setup]();
			const trashed = await mailIn(trash, 1);
			const kept = await mailIn(inbox, 1);
			assert.deepEqual(await empty(), { deletedCount: 1 });
			assert.equal((await placeOf(trashed))?.isHidden, true);
			assert.equal((await placeOf(kept))?.isHidden, false);
			assert.deepEqual(
				queue.sent.map(({ body }) => [body.type, body.mailboxId]),
				[["ERASE_MAIL", trash.mailboxId]],
			);
		});
	}

	for (const [setup, error] of [
		["none", NoTrashMailboxError],
		["proposed", UnconfirmedTrashMailboxError],
		["stale", StaleTrashAppointmentError],
	] as const) {
		it(`erases nothing when the Trash is ${setup}`, async () => {
			const trash = await SETUPS[setup]();
			const kept = await mailIn(trash ?? inbox, 1);
			await assert.rejects(empty(), error);
			await assert.rejects(
				service.erase(account.accountId, [kept], { onlyInTrash: true }),
				error,
			);
			assert.equal((await placeOf(kept))?.isHidden, false);
			assert.deepEqual(queue.sent, []);
		});
	}
});
