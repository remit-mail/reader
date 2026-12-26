/**
 * A copy of all mail, from the request to the ZIP. The worker writes the
 * archive and the backend serves it, so this is the one place that shows both
 * read the same storage and that the link opens without a sign-in. What the ZIP
 * holds is compared with the mail server, mail by mail.
 */
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiClient, TEN_READS, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { expectSameFolders } from "../src/folders.js";
import {
	appendMessages,
	listServerFolders,
	serverRawSourceForSubject,
} from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";

interface MailCopy {
	state: string;
	downloadUrl?: string;
	errorMessage?: string;
}

/** Every mail in the archive by its name, as `unzip` takes it out. */
const mailInZip = (archive: Buffer): Map<string, string> => {
	const zip = test.info().outputPath("copy.zip");
	const unpacked = test.info().outputPath("copy");
	writeFileSync(zip, archive);
	execFileSync("unzip", ["-q", zip, "-d", unpacked]);
	return new Map(
		globSync("**/*.eml", { cwd: unpacked }).map((name) => [
			name,
			readFileSync(join(unpacked, name), "utf8"),
		]),
	);
};

/** Every mail on the server, under the name it has in the ZIP. */
const mailOnServer = async (
	api: ApiClient,
	run: IsolatedRun,
): Promise<Map<string, string | null>> => {
	const mail = new Map<string, string | null>();
	const mailboxes = await api.listMailboxes(run.accountId);
	for (const [path, held] of Object.entries(
		await listServerFolders(run.imapUser),
	)) {
		for (const { subject } of held) {
			const mailboxId =
				mailboxes.find(({ fullPath }) => fullPath === path)?.mailboxId ?? "";
			const messageId = await api.messageIdForSubject(mailboxId, subject);
			mail.set(
				`accounts/${run.accountId}/${path}/${messageId}.eml`,
				await serverRawSourceForSubject(run.imapUser, path, subject),
			);
			// The worker leaves out mail whose body isn't stored yet. Reading the
			// source stores it.
			await api.getRawMessage(messageId);
		}
	}
	return mail;
};

test("a finished copy of all mail downloads as a ZIP that holds what the mail server holds", async () => {
	const run = await provisionIsolatedRun("E2E Mail Copy", [
		{ subject: "Plain mail to copy", body: "Une crème brûlée, 4 €." },
		{
			subject: "Mail with a file to copy",
			attachments: [
				{
					filename: "list.txt",
					contentType: "text/plain",
					content: "Bread and cheese.",
				},
			],
		},
	]);
	const api = new ApiClient(run);
	await appendMessages(
		run.imapUser,
		[
			{
				subject: "Filed mail to copy",
				body: "<p>Filed.</p>",
				contentType: "text/html",
			},
			{ subject: "Read mail to copy", flags: ["\\Seen"] },
		],
		"Archive",
	);
	await expectSameFolders(api, run);
	const mail = await mailOnServer(api, run);
	expect(mail.size).toBe(4);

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
	expect(mailInZip(Buffer.from(await download.arrayBuffer()))).toEqual(mail);
});
