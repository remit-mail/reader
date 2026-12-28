/**
 * A move or an erase that finds its source folder gone: another mail program removed
 * or renamed the folder while the job waited. The mail is shown where it is now.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { MailboxSpecialUse, MessageCategory } from "@remit/domain-enums";
import { mail, openStore } from "../test-helpers/test-world.js";
import { syncMailboxes } from "./sync-mailboxes.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

/** A mail in Projects with a category and a label, and a job that waits for it. */
const arrange = async (change: "move to Trash" | "erase") => {
	const w = await store.world();
	const { accountConfigId, accountId } = w.account;
	await w.folder("INBOX");
	const projects = await w.folder("Projects");
	await w.folder("Archive");
	await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
	const { messageId, messageIdHeader } = await w.message(projects);
	await w.client.message.update(messageId, {
		category: MessageCategory.newsletter,
	});
	const { labelId } = await w.client.label.create({
		accountConfigId,
		name: "Bills",
	});
	await w.client.messageLabel.apply({ accountConfigId, messageId, labelId });
	if (change === "erase") {
		await w.client.trash.erase(accountId, [messageId]);
	} else {
		await w.client.trash.moveToTrash(accountId, [messageId]);
	}

	const syncFolders = () =>
		syncMailboxes(
			{
				type: "SYNC_MAILBOXES",
				explicitRequest: true,
				eventId: "round",
				timestamp: Date.now(),
				accountId,
			},
			w.ctx(),
		);
	/** The same mail, with what Remit knows about it, in this folder and no other. */
	const assertShownIn = async (path: string): Promise<void> => {
		const mailbox = (await w.client.mailbox.listAllByAccount(accountId)).find(
			({ fullPath }) => fullPath === path,
		);
		assert.ok(mailbox, `${path} has a row`);
		await w.sync(mailbox.mailboxId);
		const { mailboxId } = mailbox;
		const [uid] = w.imap.uids(path, messageIdHeader);
		const row = await w.row(messageId);
		assert.deepEqual([row?.mailboxId, row?.uid], [mailboxId, uid]);
		assert.equal(row?.category, MessageCategory.newsletter);
		const [listed] = await w.threadRows(messageId);
		assert.deepEqual(
			[listed?.mailboxId, listed?.isDeleted],
			[mailboxId, false],
		);
		const labels = await w.client.messageLabel.listByMessageId(messageId);
		assert.deepEqual(
			labels.map((label) => label.labelId),
			[labelId],
		);
		assert.deepEqual(w.imap.commands("MOVE"), []);
		assert.deepEqual(w.imap.commands("EXPUNGE"), []);
	};
	return { w, messageIdHeader, syncFolders, assertShownIn };
};

const ORDERS = ["before", "after"] as const;

for (const change of ["move to Trash", "erase"] as const) {
	describe(`the ${change} of a mail whose folder is gone`, () => {
		for (const order of ORDERS) {
			it(`shows it in the renamed folder when its job runs ${order} the folder sync`, async () => {
				const { w, syncFolders, assertShownIn } = await arrange(change);
				w.imap.renameFolder("Projects", "Work");
				if (order === "before") await w.runChanges().catch(() => {});
				await syncFolders();
				await w.runChanges();
				await assertShownIn("Work");
			});
		}

		for (const isKept of [false, true]) {
			it(`shows it where another program put it${isKept ? ", when the folder only stays for its subfolders" : ""}`, async () => {
				const { w, messageIdHeader, syncFolders, assertShownIn } =
					await arrange(change);
				w.imap.deliver("Archive", mail(messageIdHeader));
				w.imap.removeFolder("Projects");
				if (isKept)
					w.imap.addFolder("Projects", { attributes: ["\\Noselect"] });
				await syncFolders();
				await w.runChanges();
				await assertShownIn("Archive");
			});
		}
	});
}
