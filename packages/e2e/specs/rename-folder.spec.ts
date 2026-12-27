/**
 * Renaming a folder, measured on the mail server.
 *
 * The row never claims a path that Dovecot does not hold, so a read model that
 * asserts its own write proves nothing here. Both ends are read: Dovecot's own
 * LIST, and the folder listing the client sees.
 *
 * The second test asks for a folder sync while the rename runs. Dovecot can have
 * the new path before the row does, and a second row for it would leave every
 * mail, filter and role at the old one. The proof is the mailboxId surviving the
 * rename, with no second row for the new path.
 *
 * Runs as its own throwaway user (see `src/provision.ts`). Mailbox management
 * and SYNC_MAILBOXES share one FIFO group per account, so a rename queued
 * behind the shared account's sync traffic can take longer than the assertion's
 * window to reach the worker (#347).
 */
import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	appendMessages,
	listServerMailboxes,
	listServerSubjects,
} from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";

const STAMP = Date.now();

test.describe("Renaming a folder", () => {
	let run: IsolatedRun;
	let api: ApiClient;

	test.beforeAll(async () => {
		run = await provisionIsolatedRun("E2E Rename Folder");
		api = new ApiClient(run);
	});

	test("moves the folder and its subfolder on the server, and settles both rows", async () => {
		test.setTimeout(240_000);

		const parentPath = `Work ${STAMP}`;
		const childPath = `${parentPath}/2026`;
		const parent = await api.createSettledMailbox(run.accountId, parentPath);
		const child = await api.createSettledMailbox(run.accountId, childPath);

		const renamedParent = `Projects ${STAMP}`;
		const renamedChild = `${renamedParent}/2026`;

		const recorded = await api.renameMailbox(
			run.accountId,
			parent.mailboxId,
			renamedParent,
		);

		// The intent, not the move: the row still names the path the server holds.
		expect(recorded.fullPath).toBe(parentPath);
		expect(recorded.pendingPath).toBe(renamedParent);

		await waitFor(
			() => listServerMailboxes(run.imapUser),
			(paths) => paths.includes(renamedParent) && paths.includes(renamedChild),
			{
				timeoutMs: 120_000,
				what: `Dovecot to hold "${renamedParent}" and "${renamedChild}"`,
			},
		);
		expect(await listServerMailboxes(run.imapUser)).not.toContain(parentPath);

		const settled = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) =>
				list.some(
					(box) =>
						box.mailboxId === parent.mailboxId &&
						box.fullPath === renamedParent &&
						box.syncStatus === "synced",
				) &&
				list.some(
					(box) =>
						box.mailboxId === child.mailboxId &&
						box.fullPath === renamedChild &&
						box.syncStatus === "synced",
				),
			{ timeoutMs: 120_000, what: "both rows to settle on the renamed paths" },
		);

		// The subtree moved on the same ids, so nothing bound to either folder is
		// left pointing at a row that no longer exists.
		for (const box of settled) {
			if (box.mailboxId === parent.mailboxId) {
				expect(box.pendingPath).toBeUndefined();
			}
		}
	});

	test("keeps the folder's mail on the same row, with no second row for the new path", async () => {
		test.setTimeout(240_000);

		const before = `Receipts ${STAMP}`;
		const after = `Bonnen ${STAMP}`;
		const subject = `Rename keeps the mail ${STAMP}`;

		const folder = await api.createSettledMailbox(run.accountId, before);
		await appendMessages(run.imapUser, [{ subject }], before);
		await api.triggerSync(run.accountId);

		// The account's own rows, not the folder's `messageCount`: that figure is
		// what the mail server reported at the last sweep, so it reads 1 while the
		// message rows this test is about may not have arrived yet. Waiting on the
		// listing is what makes the assertion after the rename mean anything.
		await waitFor(
			() => api.listThreads(folder.mailboxId),
			(threads) => threads.length > 0,
			{ timeoutMs: 120_000, what: `"${before}" to hold its message locally` },
		);

		await api.renameMailbox(run.accountId, folder.mailboxId, after);
		// Dovecot may already hold the new path while the row still has the old one.
		await api.triggerSync(run.accountId);

		const settled = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) =>
				list.some(
					(box) =>
						box.mailboxId === folder.mailboxId &&
						box.fullPath === after &&
						box.syncStatus === "synced",
				),
			{ timeoutMs: 120_000, what: `"${after}" to settle on the same row` },
		);

		const atNewPath = settled.filter((box) => box.fullPath === after);
		expect(atNewPath).toHaveLength(1);
		expect(atNewPath[0]?.mailboxId).toBe(folder.mailboxId);
		expect(settled.some((box) => box.fullPath === before)).toBe(false);

		// The mail travelled with the row rather than being initial-synced into a
		// duplicate the sweep inserted.
		expect((await api.listThreads(folder.mailboxId)).length).toBeGreaterThan(0);
	});

	test("refuses a delete while the rename is still in flight, and the rename lands untouched", async () => {
		test.setTimeout(240_000);

		const before = `Contracts ${STAMP}`;
		const after = `Agreements ${STAMP}`;
		const subject = `Conflict keeps the mail ${STAMP}`;

		const folder = await api.createSettledMailbox(run.accountId, before);
		await appendMessages(run.imapUser, [{ subject }], before);

		await api.triggerSync(run.accountId);
		const recorded = await api.renameMailbox(
			run.accountId,
			folder.mailboxId,
			after,
		);
		const refused = await api.deleteMailbox(run.accountId, folder.mailboxId);

		expect(recorded.syncStatus).toBe("pending");
		expect(refused.status).toBe(409);

		await waitFor(
			() => listServerMailboxes(run.imapUser),
			(paths) => paths.includes(after) && !paths.includes(before),
			{ timeoutMs: 120_000, what: `Dovecot to hold "${after}" alone` },
		);
		expect(await listServerSubjects(run.imapUser, after)).toContain(subject);

		const settled = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) =>
				list.some(
					(box) =>
						box.mailboxId === folder.mailboxId &&
						box.fullPath === after &&
						box.syncStatus === "synced",
				),
			{ timeoutMs: 120_000, what: `"${after}" to settle on the same row` },
		);
		expect(settled.filter((box) => box.fullPath === after)).toHaveLength(1);
		expect(settled.some((box) => box.fullPath === before)).toBe(false);
	});

	test("refuses to rename or delete INBOX, or to take the INBOX name", async () => {
		test.setTimeout(240_000);

		const subject = `Inbox stays put ${STAMP}`;
		await appendMessages(run.imapUser, [{ subject }]);

		const mailboxes = await api.listMailboxes(run.accountId);
		const inbox = mailboxes.find((box) => box.fullPath === "INBOX");
		if (!inbox) throw new Error(`no INBOX row in ${JSON.stringify(mailboxes)}`);

		const path = `Plans ${STAMP}`;
		const folder = await api.createSettledMailbox(run.accountId, path);

		const renameInbox = await api.attemptRenameMailbox(
			run.accountId,
			inbox.mailboxId,
			`Old inbox ${STAMP}`,
		);
		expect(renameInbox.status).toBe(400);

		const deleteInbox = await api.deleteMailbox(run.accountId, inbox.mailboxId);
		expect(deleteInbox.status).toBe(400);

		const reserved = await api.attemptRenameMailbox(
			run.accountId,
			folder.mailboxId,
			"inbox",
		);
		expect(reserved.status).toBe(400);
		expect(await reserved.text()).toContain("reserved");

		const serverPaths = await listServerMailboxes(run.imapUser);
		expect(serverPaths).toContain("INBOX");
		expect(serverPaths).toContain(path);
		expect(await listServerSubjects(run.imapUser, "INBOX")).toContain(subject);

		const after = await api.listMailboxes(run.accountId);
		for (const id of [inbox.mailboxId, folder.mailboxId]) {
			const row = after.find((box) => box.mailboxId === id);
			expect(row?.syncStatus).toBe("synced");
			expect(row?.pendingPath).toBeUndefined();
		}
		expect(
			after.find((box) => box.mailboxId === inbox.mailboxId)?.fullPath,
		).toBe("INBOX");
		expect(
			after.find((box) => box.mailboxId === folder.mailboxId)?.fullPath,
		).toBe(path);
	});
});
