/**
 * One erase whose job comes again, twice, and the other mail in Trash stays.
 *
 * The queue can deliver a job a second time, also when the first one did its work. A
 * job erases the mails that a person confirmed and no other. So one that comes late
 * finds nothing to do.
 *
 * Nothing that a person can press sends a job again, so the spec puts it on the queue
 * itself. The changes of an account run in order. When a mail that is deleted after
 * these jobs reaches Trash, they have run.
 *
 * It has a user of its own, because it erases mail.
 */
import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	listServerSubjects,
	serverUidValidity,
	waitForServerMailbox,
} from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { enqueueEraseMail } from "../src/queue.js";

/** Dovecot gives every maildir a `\Trash`-flagged `Trash`, at the root. */
const TRASH = "Trash";

const STAMP = Date.now();
const ERASED = `Erased once ${STAMP}`;
const KEPT = `Kept in Trash ${STAMP}`;
const LAST = `Deleted after the jobs ${STAMP}`;

test.describe("An erase whose job comes again (#845)", () => {
	let run: IsolatedRun;
	let api: ApiClient;

	test.beforeAll(async () => {
		test.setTimeout(180_000);
		run = await provisionIsolatedRun(
			"E2E Redelivered Erase",
			[ERASED, KEPT, LAST].map((subject) => ({ subject, body: subject })),
		);
		api = new ApiClient(run);
	});

	test("takes no other mail along", async () => {
		test.setTimeout(600_000);
		const ids = new Map<string, string>();
		for (const subject of [ERASED, KEPT, LAST]) {
			ids.set(subject, await api.messageIdForSubject(run.inboxId, subject));
		}
		const idFor = (subject: string) => ids.get(subject) ?? "";
		const reachesTrash = (subject: string) =>
			waitForServerMailbox(
				run.imapUser,
				TRASH,
				(subjects) => subjects.includes(subject),
				{ timeoutMs: 120_000, what: `"${subject}" to reach Trash` },
			);
		const mailboxes = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) => list.some(({ fullPath }) => fullPath === TRASH),
			{ timeoutMs: 90_000, what: "the Trash folder to sync" },
		);
		const mailboxId =
			mailboxes.find(({ fullPath }) => fullPath === TRASH)?.mailboxId ?? "";

		await api.deleteMessages([idFor(ERASED), idFor(KEPT)]);
		await reachesTrash(ERASED);
		await reachesTrash(KEPT);
		await waitFor(
			() => api.deleteMessages([idFor(ERASED)], { permanent: true }),
			({ successCount }) => successCount === 1,
			{ timeoutMs: 90_000, what: `"${ERASED}" to be erased` },
		);
		await waitForServerMailbox(
			run.imapUser,
			TRASH,
			(subjects) => !subjects.includes(ERASED),
			{ timeoutMs: 120_000, what: `"${ERASED}" to leave Trash` },
		);

		const uidValidity = await serverUidValidity(run.imapUser, TRASH);
		const { accountId } = run;
		await enqueueEraseMail({ accountId, mailboxId, uidValidity });
		await enqueueEraseMail({ accountId, mailboxId, uidValidity });
		await api.deleteMessages([idFor(LAST)]);
		await reachesTrash(LAST);

		const onServer = await listServerSubjects(run.imapUser, TRASH);
		expect(onServer.sort()).toEqual([KEPT, LAST].sort());
		const listed = await api.listThreads(mailboxId);
		expect(listed.map(({ subject }) => subject)).toContain(KEPT);
	});
});
