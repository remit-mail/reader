/**
 * A copy of all mail, from the request to the ZIP. The worker writes the
 * archive and the backend serves it, so this is the one place that shows both
 * read the same storage and that the link opens without a sign-in.
 */
import { TEN_READS, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";

interface MailCopy {
	state: string;
	downloadUrl?: string;
	errorMessage?: string;
}

test("a finished copy of all mail downloads as a ZIP that holds it", async ({
	api,
	run,
}) => {
	const messageId = await api.messageIdForSubject(
		run.inboxId,
		run.seededSubjects[0],
		TEN_READS,
	);
	// The worker leaves out mail whose body isn't stored yet. Reading the source
	// stores it.
	await api.getRawMessage(messageId);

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
	const archive = Buffer.from(await download.arrayBuffer());
	expect(archive.subarray(0, 4).toString("latin1")).toBe("PK\u0003\u0004");
	expect(archive.includes(`/INBOX/${messageId}.eml`)).toBe(true);
});
