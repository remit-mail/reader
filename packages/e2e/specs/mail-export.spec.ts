/**
 * A copy of all mail comes back as a ZIP (#1760). The account worker writes the
 * archive and the backend serves it, so this is the one place that shows both
 * read the same storage and that the link opens without a sign-in.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { ApiClient } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";

const STATUS_READS = 10;

interface MailCopy {
	state: string;
	downloadUrl?: string;
	errorMessage?: string;
}

const readCopy = async (
	api: ApiClient,
	exportId: string,
): Promise<MailCopy> => {
	const response = await api.request("GET", `/me/export/${exportId}`);
	expect(response.status).toBe(200);
	return (await response.json()) as MailCopy;
};

/** Ten reads over about 25 seconds. A read that fails ends the wait. */
const settledCopy = async (
	api: ApiClient,
	exportId: string,
): Promise<MailCopy> => {
	let copy = await readCopy(api, exportId);
	for (let read = 1; read < STATUS_READS; read += 1) {
		if (copy.state === "Ready" || copy.state === "Failed") break;
		await delay(25 * 2 ** read);
		copy = await readCopy(api, exportId);
	}
	return copy;
};

test("a finished copy of all mail downloads as a ZIP that holds it", async ({
	api,
	run,
}) => {
	const messageId = await api.messageIdForSubject(
		run.inboxId,
		run.seededSubjects[0],
	);
	// The worker leaves out mail whose body isn't stored yet. Reading the source
	// stores it.
	await api.getRawMessage(messageId);

	const created = await api.request("POST", "/me/export");
	expect(created.status).toBe(202);
	const { exportId } = (await created.json()) as { exportId: string };

	const copy = await settledCopy(api, exportId);
	expect(copy.state, copy.errorMessage).toBe("Ready");

	const download = await fetch(copy.downloadUrl as string);
	expect(download.status).toBe(200);
	expect(download.headers.get("content-type")).toBe("application/zip");
	const archive = Buffer.from(await download.arrayBuffer());
	expect(archive.subarray(0, 4).toString("latin1")).toBe("PK\u0003\u0004");
	expect(archive.includes(`/INBOX/${messageId}.eml`)).toBe(true);
});
