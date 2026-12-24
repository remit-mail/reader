/**
 * A forward of a mail that has only an attachment holds nothing of that mail.
 * The app saves which mail the draft misses, and the server refuses to send it
 * for every client, so an assistant can't send it either (#1857). Neither half
 * shows that alone: the app's own tests fake the server, and the server's make
 * the draft themselves.
 */
import { ApiClient, waitFor } from "../src/api.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { appendRawMessage } from "../src/imap.js";
import { provisionIsolatedRun } from "../src/provision.js";
import { MAILBOX_THREAD_URL, REPLY_DRAFT_URL } from "../src/urls.js";

const SUBJECT = `Only a scan ${Date.now()}`;
const RECIPIENT = "ada@remit.test";

const attachmentOnly = [
	"From: Correspondent <sender@remit.test>",
	`Subject: ${SUBJECT}`,
	`Date: ${new Date().toUTCString()}`,
	`Message-ID: <only-a-scan-${Date.now()}@remit.test>`,
	"MIME-Version: 1.0",
	"Content-Type: application/pdf",
	"Content-Transfer-Encoding: base64",
	'Content-Disposition: attachment; filename="scan.pdf"',
	"",
	Buffer.from("%PDF-1.4 a scan").toString("base64"),
	"",
].join("\r\n");

test("a forward saved in the app without its original is refused by the server", async ({
	browser,
}) => {
	test.setTimeout(180_000);
	const run = await provisionIsolatedRun("E2E Forward Without Original");
	const api = new ApiClient(run);
	await appendRawMessage(run.imapUser, attachmentOnly);
	await api.triggerSync(run.accountId);
	const messageId = await api.messageIdForSubject(run.inboxId, SUBJECT);

	const context = await browser.newContext({
		storageState: run.storageState,
		baseURL: baseUrl,
		viewport: { width: 1512, height: 864 },
	});
	try {
		const page = await context.newPage();
		await page.goto(`/mail/${run.inboxId}`);
		await page.getByText(SUBJECT, { exact: true }).first().click();
		await page.waitForURL(MAILBOX_THREAD_URL);
		await page.getByRole("button", { name: "Forward", exact: true }).click();
		await expect(page.getByTestId("compose-quote-missing")).toBeVisible({
			timeout: 30_000,
		});
		await page.getByPlaceholder("Recipients").fill(RECIPIENT);
		await page.getByPlaceholder("Recipients").press("Enter");
		await page.waitForURL(REPLY_DRAFT_URL, { timeout: 30_000 });

		const draftId = new URL(page.url()).pathname.split("/").pop() ?? "";
		const draft = await waitFor(
			() => api.getOutboxMessage(draftId),
			(row) => row.toAddresses?.includes(RECIPIENT) ?? false,
			{ what: "the forward to be saved with its recipient" },
		);
		expect(draft.missingOriginalId).toBe(messageId);

		const refused = await api.request("POST", `/outbox/${draftId}/send`);
		expect(refused.status).toBe(400);
		expect(await refused.json()).toMatchObject({
			code: "forward_original_missing",
			details: { messageId },
		});
		expect((await api.getOutboxMessage(draftId)).status).toBe("draft");
	} finally {
		await context.close();
	}
});
