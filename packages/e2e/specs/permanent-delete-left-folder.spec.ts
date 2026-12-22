import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	appendMessages,
	appendRawMessage,
	expungeServerMessage,
	moveServerMessage,
	serverUidsForSubject,
	waitForServerMailbox,
} from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";

const TRASH = "Trash";
const STAMP = Date.now();
const SYNCED_SUBJECT = `Rescued before the request ${STAMP}`;
const QUEUED_SUBJECT = `Rescued before the erase ${STAMP}`;
const ERASED_SUBJECT = `Still in Trash ${STAMP}`;
const REFILED_SUBJECT = `Filed again before the erase ${STAMP}`;
const ERASED_LATER_SUBJECT = `Still in Trash after that ${STAMP}`;

/** Issue #1734: the user confirms an erase in Trash, and another client moves the mail out. */
test.describe("A permanent delete of a message that has left Trash", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let trashId: string;
	const ids = new Map<string, string>();

	const erase = (subject: string) =>
		api.deleteMessages([ids.get(subject) ?? ""], {
			permanent: true,
			expectedMailboxId: trashId,
		});

	test.beforeAll(async () => {
		test.setTimeout(300_000);
		run = await provisionIsolatedRun("E2E Permanent Delete Left Folder", []);
		api = new ApiClient(run);
		const mailboxes = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) => list.some((mailbox) => mailbox.fullPath === TRASH),
			{ timeoutMs: 90_000, what: "the Trash folder to sync" },
		);
		trashId =
			mailboxes.find((mailbox) => mailbox.fullPath === TRASH)?.mailboxId ?? "";

		const subjects = [SYNCED_SUBJECT, QUEUED_SUBJECT, ERASED_SUBJECT];
		await appendMessages(
			run.imapUser,
			subjects.map((subject) => ({ subject })),
			TRASH,
		);
		await api.completeSyncRound(run.accountId);
		for (const subject of subjects) {
			ids.set(subject, await api.messageIdForSubject(trashId, subject));
		}
	});

	test("erases only what is still in Trash, and says what was not erased", async () => {
		test.setTimeout(300_000);

		await moveServerMessage(run.imapUser, TRASH, "INBOX", SYNCED_SUBJECT);
		await api.completeSyncRound(run.accountId);
		expect(await api.messageIdForSubject(run.inboxId, SYNCED_SUBJECT)).toBe(
			ids.get(SYNCED_SUBJECT),
		);
		expect(await erase(SYNCED_SUBJECT)).toEqual({
			successCount: 0,
			failureCount: 1,
		});

		// Remit has not seen this move, so only the worker can find it.
		await moveServerMessage(run.imapUser, TRASH, "INBOX", QUEUED_SUBJECT);
		expect(await erase(QUEUED_SUBJECT)).toEqual({
			successCount: 1,
			failureCount: 0,
		});

		// Last in the account's queue: once it is erased, the others had their turn.
		expect(await erase(ERASED_SUBJECT)).toEqual({
			successCount: 1,
			failureCount: 0,
		});
		await waitForServerMailbox(
			run.imapUser,
			TRASH,
			(subjects) => !subjects.includes(ERASED_SUBJECT),
			{ timeoutMs: 120_000, what: "the message left in Trash to be erased" },
		);

		// The same row, so what Remit knew about the message is still there.
		await api.completeSyncRound(run.accountId);
		expect(await api.messageIdForSubject(run.inboxId, QUEUED_SUBJECT)).toBe(
			ids.get(QUEUED_SUBJECT),
		);
		for (const subject of [SYNCED_SUBJECT, QUEUED_SUBJECT]) {
			expect(
				await serverUidsForSubject(run.imapUser, "INBOX", subject),
			).toHaveLength(1);
		}
	});

	// The server decodes a header before it searches, so it does not find this Date
	// as it was written. Nor by its day of arrival, which is another one now.
	test("keeps a message without a Message-ID that another client filed again on another day", async () => {
		test.setTimeout(300_000);

		const raw = [
			"From: Correspondent <sender@remit.test>",
			`To: ${run.imapUser}`,
			`Subject: ${REFILED_SUBJECT}`,
			"Date: Tue, 14 Nov 2023 22:13:20 +0000 (=?utf-8?Q?heure_d=27=C3=A9t=C3=A9_de_Paris?=)",
			"",
			"Moved with an APPEND and an EXPUNGE.",
			"",
		].join("\r\n");
		await appendRawMessage(run.imapUser, raw, TRASH);
		await appendMessages(
			run.imapUser,
			[{ subject: ERASED_LATER_SUBJECT }],
			TRASH,
		);
		await api.completeSyncRound(run.accountId);
		for (const subject of [REFILED_SUBJECT, ERASED_LATER_SUBJECT]) {
			ids.set(subject, await api.messageIdForSubject(trashId, subject));
		}
		// Reading it stores its body, which is all that tells it from another mail.
		await api.getRawMessage(ids.get(REFILED_SUBJECT) ?? "");

		await appendRawMessage(
			run.imapUser,
			raw,
			"INBOX",
			new Date("2024-02-01T12:00:00Z"),
		);
		await expungeServerMessage(run.imapUser, TRASH, REFILED_SUBJECT);
		await erase(REFILED_SUBJECT);
		await erase(ERASED_LATER_SUBJECT);
		await waitForServerMailbox(
			run.imapUser,
			TRASH,
			(subjects) => !subjects.includes(ERASED_LATER_SUBJECT),
			{ timeoutMs: 120_000, what: "the message behind it to be erased" },
		);

		await api.completeSyncRound(run.accountId);
		expect(await api.messageIdForSubject(run.inboxId, REFILED_SUBJECT)).toBe(
			ids.get(REFILED_SUBJECT),
		);
	});
});
