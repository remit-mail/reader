/**
 * A plain-text draft that is opened and sent arrives with the text that was on
 * the screen (reader-ui#344).
 */
import { ApiClient } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { readMimeShapeOfRaw } from "../src/imap.js";
import { provisionIsolatedRun } from "../src/provision.js";
import { waitForAcceptedMessage } from "../src/smtp-sink.js";

test("a plain-text draft that is opened and sent arrives with its text", async ({
	browser,
}) => {
	const run = await provisionIsolatedRun("E2E Plain Draft");
	const api = new ApiClient(run);
	const context = await browser.newContext({ storageState: run.storageState });
	const page = await context.newPage();
	const subject = `A plain draft ${Date.now()}`;
	const { outboxMessageId } = await api.createDraft({
		accountId: run.accountId,
		toAddresses: ["ada@remit.test"],
		subject,
		textBody: "Shall we meet?",
	});

	await page.goto(`/mail/${run.accountId}/compose/${outboxMessageId}`);
	const body = page.getByTestId("compose-body-plain");
	await expect(body).toHaveValue("Shall we meet?");
	await page.getByRole("button", { name: "Send", exact: true }).click();

	const { raw } = await waitForAcceptedMessage(subject);
	const { parts } = await readMimeShapeOfRaw(raw);
	expect(parts.map(({ content }) => content.trim())).toEqual([
		"Shall we meet?",
	]);
	await context.close();
});
