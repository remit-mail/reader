/**
 * Somebody may remove their mail elsewhere because they trust a copy of all
 * their mail. So every mail on the mail server is in the copy, or the copy says
 * that it is missing (#1794). Only one mail is read before.
 */
import { filesIn } from "../../account-worker/src/test-helpers/zip-reader.js";
import { ApiClient, TEN_READS, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	appendMessages,
	listServerSubjects,
	serverRawSourceForSubject,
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
	const [read, ...inbox] = ["Read", "First", "Second"].map(
		(subject) => `${subject} ${stamp}`,
	);
	const filed = `Filed ${stamp}`;
	const run = await provisionIsolatedRun(
		"E2E Mail Export",
		[read, ...inbox].map((subject) => ({ subject })),
	);
	const api = new ApiClient(run);
	const kept = await api.createSettledMailbox(run.accountId, KEPT);
	await appendMessages(run.imapUser, [{ subject: filed }], KEPT);
	await api.completeSyncRound(run.accountId);
	const readId = await api.messageIdForSubject(run.inboxId, read);
	for (const subject of inbox) {
		await api.messageIdForSubject(run.inboxId, subject);
	}
	await api.messageIdForSubject(kept.mailboxId, filed);

	// Its text is stored once it was read.
	await api.getRawMessage(readId);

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
	expect(missing).not.toContain(`INBOX: ${read}`);
	expect(about).toContain(`Mails that are missing: ${missing.length}\n`);
});
