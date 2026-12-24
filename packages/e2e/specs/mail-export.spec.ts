/**
 * A copy of all mail, from the request to the ZIP. The worker writes the
 * archive and the backend serves it, so this is the one place that shows both
 * read the same storage and that the link opens without a sign-in.
 *
 * Somebody may remove their mail elsewhere because they trust this copy. So
 * every mail on the mail server is in it, or it says that the mail is missing
 * (#1794).
 */
import { filesIn } from "../../account-worker/src/test-helpers/zip-reader.js";
import { ApiClient, TEN_READS, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	appendMessages,
	listServerSubjects,
	serverRawSourceForSubject,
	waitForServerMailbox,
} from "../src/imap.js";
import { provisionIsolatedRun } from "../src/provision.js";

interface MailCopy {
	state: string;
	downloadUrl?: string;
	missingMailCount?: number;
	errorMessage?: string;
}

const KEPT = "Kept";

test("a copy of all mail holds what the mail server has, or says what is missing", async () => {
	test.setTimeout(300_000);
	const stamp = Date.now();
	const [copied, ...inbox] = ["Copied", "First", "Second"].map(
		(subject) => `${subject} ${stamp}`,
	);
	const filed = `Filed ${stamp}`;
	const run = await provisionIsolatedRun(
		"E2E Mail Export",
		[copied, ...inbox].map((subject) => ({ subject })),
	);
	const api = new ApiClient(run);
	const kept = await api.createSettledMailbox(run.accountId, KEPT);
	await appendMessages(run.imapUser, [{ subject: filed }], KEPT);
	await api.completeSyncRound(run.accountId);
	const copiedId = await api.messageIdForSubject(run.inboxId, copied);
	for (const subject of inbox) {
		await api.messageIdForSubject(run.inboxId, subject);
	}
	await api.messageIdForSubject(kept.mailboxId, filed);

	// Its text is stored once it was read. The other mails are left as they are.
	await api.getRawMessage(copiedId);
	const copying = await api.request("POST", "/messages/copy", {
		messageIds: [copiedId],
		destinationMailboxId: kept.mailboxId,
	});
	expect(copying.status).toBe(200);
	await waitForServerMailbox(
		run.imapUser,
		KEPT,
		(subjects) => subjects.includes(copied),
		{ what: "the copied mail" },
	);

	const created = await api.request("POST", "/me/export");
	expect(created.status).toBe(202);
	const { exportId } = (await created.json()) as { exportId: string };
	const copy = await waitFor(
		async () => {
			const response = await api.request("GET", `/me/export/${exportId}`);
			expect(response.status).toBe(200);
			return (await response.json()) as MailCopy;
		},
		({ state }) => state === "Ready" || state === "Failed",
		{ ...TEN_READS, what: "the copy of all mail" },
	);
	expect(copy.state, copy.errorMessage).toBe("Ready");

	const download = await fetch(copy.downloadUrl as string);
	expect(download.status).toBe(200);
	expect(download.headers.get("content-type")).toBe("application/zip");
	const files = filesIn(Buffer.from(await download.arrayBuffer()));
	const about = files.get("about-this-copy.txt") ?? "";

	const missing: string[] = [];
	for (const folder of ["INBOX", KEPT]) {
		const mails = [...files]
			.filter(([name]) =>
				name.startsWith(`accounts/${run.accountId}/${folder}/`),
			)
			.map(([, source]) => source);
		for (const subject of await listServerSubjects(run.imapUser, folder)) {
			const source = await serverRawSourceForSubject(
				run.imapUser,
				folder,
				subject,
			);
			if (source !== null && mails.includes(source)) continue;
			missing.push(`${folder}: ${subject}`);
			expect(about, `${subject} in ${folder}`).toMatch(
				new RegExp(`\\| ${folder} \\|.*\\| ${subject}$`, "m"),
			);
		}
	}
	expect(copy.missingMailCount).toBe(missing.length);
	expect(missing).not.toContain(`${KEPT}: ${copied}`);
	expect(about).toContain(`Mails that are missing: ${missing.length}\n`);
});
