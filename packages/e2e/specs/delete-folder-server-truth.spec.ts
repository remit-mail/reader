/**
 * Deleting a folder, measured on the mail server and on the folder's own mail.
 *
 * `delete-folder.spec.ts` drives the wizard; this asserts what the wizard's
 * confirm has to produce. Both halves are read from Dovecot and from the API,
 * because the two defects this closes were invisible from the read model
 * alone: the folder's `message` rows survived a delete keyed to a dead
 * mailboxId — out of every reader — and a
 * `deleting` row was hidden from the listing, so a delete that did not settle
 * looked like a folder that silently vanished while the server still held it.
 *
 * The refusal is measured the same way. Its whole claim is that nothing
 * happened, and a read model that never wrote is no evidence of that: the
 * folder is still on the server afterwards, and the filter bound to it still
 * exists.
 *
 * Runs as its own throwaway user (see `src/provision.ts`). Mailbox management
 * and SYNC_MAILBOXES share one FIFO group per account, so a delete queued
 * behind the shared account's own sync traffic can take longer than the
 * assertion's window to reach the worker (#347).
 */
import { ApiClient, type Mailbox, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	appendMessages,
	listServerMailboxes,
	listServerSubjects,
	setServerMailboxOwnerRights,
} from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { leaveFolderOpen } from "../src/queue.js";

const STAMP = Date.now();

test.describe("Deleting a folder", () => {
	let run: IsolatedRun;
	let api: ApiClient;

	test.beforeAll(async () => {
		run = await provisionIsolatedRun("E2E Delete Folder Server Truth");
		api = new ApiClient(run);
	});

	/** Reads the folder until the app has its first `count` mails. A delete takes only those. */
	const readMail = async (
		{ mailboxId, fullPath }: Mailbox,
		count: number,
	): Promise<void> => {
		await api.triggerSync(run.accountId);
		await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) =>
				list.some(
					(box) => box.mailboxId === mailboxId && box.highWaterMarkUid >= count,
				),
			{ timeoutMs: 120_000, what: `the app to read "${fullPath}"` },
		);
	};

	/** The folder's row once its delete has ended, or nothing when it is gone. */
	const settledDelete = async ({
		mailboxId,
		fullPath,
	}: Mailbox): Promise<Mailbox | undefined> => {
		const settled = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) =>
				list.every(
					(box) => box.mailboxId !== mailboxId || box.syncStatus !== "deleting",
				),
			{ timeoutMs: 120_000, what: `the delete of "${fullPath}" to settle` },
		);
		return settled.find((box) => box.mailboxId === mailboxId);
	};

	test("takes the folder's mail with it, off the server and out of the account", async () => {
		test.setTimeout(240_000);

		const path = `Bonnen ${STAMP}`;
		const subject = `Delete takes the mail ${STAMP}`;

		const folder = await api.createSettledMailbox(run.accountId, path);
		await appendMessages(run.imapUser, [{ subject }], path);
		await readMail(folder, 1);
		expect((await api.listThreads(folder.mailboxId)).length).toBeGreaterThan(0);
		await waitFor(
			() => api.listAllThreads({ query: subject, accountId: run.accountId }),
			(threads) => threads.some((thread) => thread.subject === subject),
			{ timeoutMs: 120_000, what: `a search to find "${subject}"` },
		);

		const response = await api.deleteMailbox(run.accountId, folder.mailboxId, {
			permanent: true,
		});
		expect(response.status).toBe(204);

		// The row stays, marked, until the mail server confirms. Hiding it
		// is what made a stuck delete look like a folder that vanished.
		const recorded = await api.listMailboxes(run.accountId);
		const marked = recorded.find((box) => box.mailboxId === folder.mailboxId);
		if (marked) expect(marked.syncStatus).toBe("deleting");

		await waitFor(
			() => listServerMailboxes(run.imapUser),
			(paths) => !paths.includes(path),
			{ timeoutMs: 120_000, what: `Dovecot to drop "${path}"` },
		);

		await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) => !list.some((box) => box.mailboxId === folder.mailboxId),
			{ timeoutMs: 120_000, what: "the folder row to go with it" },
		);

		// The mail went with the folder rather than being orphaned under a dead
		// mailboxId, where it stayed searchable forever.
		expect(await api.listThreads(folder.mailboxId)).toHaveLength(0);
		expect(
			await api.listAllThreads({ query: subject, accountId: run.accountId }),
		).toHaveLength(0);
	});

	// The mail that a person deletes is the mail the app had read by then. Only the
	// mail server knows of the later one, because no sync is asked for after it.
	test("keeps a folder with only the mail that came later, as an ordinary folder", async () => {
		test.setTimeout(240_000);

		const path = `Newer ${STAMP}`;
		const agreed = [`Read one ${STAMP}`, `Read two ${STAMP}`];
		const late = `Came later ${STAMP}`;

		const folder = await api.createSettledMailbox(run.accountId, path);
		await appendMessages(
			run.imapUser,
			agreed.map((subject) => ({ subject })),
			path,
		);
		await readMail(folder, agreed.length);
		await appendMessages(run.imapUser, [{ subject: late }], path);

		const response = await api.deleteMailbox(run.accountId, folder.mailboxId, {
			permanent: true,
		});
		expect(response.status).toBe(204);
		const row = await settledDelete(folder);

		expect(await listServerSubjects(run.imapUser, path)).toEqual([late]);
		expect(row?.syncStatus).toBe("synced");

		await api.triggerSync(run.accountId);
		const threads = await waitFor(
			() => api.listThreads(folder.mailboxId),
			(list) => list.some(({ subject }) => subject === late),
			{ timeoutMs: 120_000, what: `the app to show "${late}"` },
		);
		expect(threads.map(({ subject }) => subject)).toEqual([late]);
	});

	// What the app does for "move the mail and delete the folder".
	test("deletes the folder right after the app moved its mail out", async () => {
		test.setTimeout(240_000);

		const path = `Emptied ${STAMP}`;
		const subject = `Moved out before the delete ${STAMP}`;

		const kept = await api.createSettledMailbox(run.accountId, `Kept ${STAMP}`);
		const folder = await api.createSettledMailbox(run.accountId, path);
		await appendMessages(run.imapUser, [{ subject }], path);
		await readMail(folder, 1);
		const threads = await api.listThreads(folder.mailboxId);

		await api.moveMessages(
			threads.map(({ messageId }) => messageId),
			kept.mailboxId,
		);
		const response = await api.deleteMailbox(run.accountId, folder.mailboxId);
		expect(response.status).toBe(204);

		expect(await settledDelete(folder)).toBeUndefined();
		expect(await listServerMailboxes(run.imapUser)).not.toContain(path);
		expect(await listServerSubjects(run.imapUser, kept.fullPath)).toEqual([
			subject,
		]);
	});

	test("keeps a folder that got mail the app has not seen", async () => {
		test.setTimeout(240_000);

		const path = `Late ${STAMP}`;
		const subject = `Arrived before the delete ${STAMP}`;

		// No sync is asked for after the append, so only the mail server knows.
		const folder = await api.createSettledMailbox(run.accountId, path);
		expect(folder.messageCount).toBe(0);
		await appendMessages(run.imapUser, [{ subject }], path);

		const response = await api.deleteMailbox(run.accountId, folder.mailboxId);
		expect(response.status).toBe(204);

		const row = await settledDelete(folder);
		expect(row?.syncStatus).toBe("failed");
		expect(row?.syncFailureReason).toContain("still holds 1 message");

		expect(await listServerSubjects(run.imapUser, path)).toContain(subject);
	});

	// Dovecot counts mail in a folder a connection has open from the last time
	// that connection looked, so the count before the delete can be an old 0.
	test("keeps a folder that got mail while the app had it open (#1766)", async () => {
		test.setTimeout(240_000);

		const path = `Open ${STAMP}`;
		const subject = `Arrived while the folder was open ${STAMP}`;

		const folder = await api.createSettledMailbox(run.accountId, path);
		await leaveFolderOpen(api, run.accountId, folder.mailboxId);
		await appendMessages(run.imapUser, [{ subject }], path);

		const response = await api.deleteMailbox(run.accountId, folder.mailboxId);
		expect(response.status).toBe(204);
		const row = await settledDelete(folder);

		expect(await listServerMailboxes(run.imapUser)).toContain(path);
		expect(await listServerSubjects(run.imapUser, path)).toEqual([subject]);
		expect(row?.syncStatus).toBe("failed");
		expect(row?.syncFailureReason).toContain("still holds 1 message");
	});

	test("refuses while a filter is bound to it, and leaves both standing", async () => {
		test.setTimeout(240_000);

		const path = `Facturen ${STAMP}`;
		const folder = await api.createSettledMailbox(run.accountId, path);
		const filter = await api.createFilter(run.accountId, {
			name: `Invoices ${STAMP}`,
			scope: "Standing",
			literalClauses: [{ field: "Subject", value: "invoice" }],
			actionMailboxId: folder.mailboxId,
		});

		const response = await api.deleteMailbox(run.accountId, folder.mailboxId);
		expect(response.status).toBe(400);
		expect(await response.text()).toContain(`Invoices ${STAMP}`);

		// Nothing happened, on either side of the binding.
		expect(await listServerMailboxes(run.imapUser)).toContain(path);
		const filters = await api.listFilters(run.accountId);
		expect(
			filters.find((row) => row.filterId === filter.filterId)?.actionMailboxId,
		).toBe(folder.mailboxId);

		// Unbind it, and the same request goes through.
		await api.deleteFilter(run.accountId, filter.filterId);
		expect(
			(await api.deleteMailbox(run.accountId, folder.mailboxId)).status,
		).toBe(204);
		await waitFor(
			() => listServerMailboxes(run.imapUser),
			(paths) => !paths.includes(path),
			{ timeoutMs: 120_000, what: `Dovecot to drop "${path}"` },
		);
	});

	test("keeps a folder whose mail the server refused to erase, until a retry", async () => {
		test.setTimeout(240_000);

		const path = `Locked ${STAMP}`;
		const subject = `Refused delete keeps the mail ${STAMP}`;

		const folder = await api.createSettledMailbox(run.accountId, path);
		await appendMessages(run.imapUser, [{ subject }], path);
		await readMail(folder, 1);

		await setServerMailboxOwnerRights(run.imapUser, path, "lrwstipkxa");

		const refused = await api.deleteMailbox(run.accountId, folder.mailboxId, {
			permanent: true,
		});
		expect(refused.status).toBe(204);

		const failed = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) =>
				list.some(
					(box) =>
						box.mailboxId === folder.mailboxId && box.syncStatus === "failed",
				),
			{ timeoutMs: 120_000, what: `"${path}" to report the refused delete` },
		);
		const row = failed.find((box) => box.mailboxId === folder.mailboxId);
		expect(row?.fullPath).toBe(path);
		expect(row?.pendingPath).toBeUndefined();
		expect(row?.syncFailureReason).toContain("would not erase the mail");

		expect(await listServerMailboxes(run.imapUser)).toContain(path);
		expect(await listServerSubjects(run.imapUser, path)).toContain(subject);
		expect((await api.listThreads(folder.mailboxId)).length).toBeGreaterThan(0);

		await setServerMailboxOwnerRights(run.imapUser, path, "lrwstipekxa");

		const retried = await api.deleteMailbox(run.accountId, folder.mailboxId, {
			permanent: true,
		});
		expect(retried.status).toBe(204);

		await waitFor(
			() => listServerMailboxes(run.imapUser),
			(paths) => !paths.includes(path),
			{ timeoutMs: 120_000, what: `Dovecot to drop "${path}" on the retry` },
		);
		await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) => !list.some((box) => box.mailboxId === folder.mailboxId),
			{ timeoutMs: 120_000, what: "the folder row to go with it" },
		);
		expect(await api.listThreads(folder.mailboxId)).toHaveLength(0);
	});
});
