/**
 * The outbox row a send is carried by, and what the app shows of it.
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { type ApiClient, type OutboxRow, waitFor } from "./api.js";

/**
 * Poll one outbox row until the API answers with this HTTP status.
 *
 * A send ends with the row deleted, so 404 is the settled state; 200 is the row
 * still in the process.
 * The status is what is waited on rather than the body, because the row a send
 * has finished with no longer has one.
 */
export const waitForOutboxStatus = async (
	api: ApiClient,
	outboxMessageId: string,
	status: number,
	{ timeoutMs = 120_000 }: { timeoutMs?: number } = {},
): Promise<void> => {
	const read = async (): Promise<number> => {
		const response = await api.request("GET", `/outbox/${outboxMessageId}`);
		await response.text();
		return response.status;
	};
	await waitFor(read, (seen) => seen === status, {
		timeoutMs,
		what: `the outbox row to answer ${status}`,
	});
};

/**
 * Poll one outbox row until it settles on this status, and answer with the row.
 *
 * The row's own status, not the HTTP one: a send that ends badly leaves the row
 * where it was, and what it settled on — with whatever reason it carries — is
 * the whole of what the user is left holding.
 *
 * Never waited on for `sent`. That one lives for well under a second before the
 * filing deletes the row, so a poll that catches it does so by luck and a poll
 * that misses it fails a spec about something else entirely.
 */
export const waitForSettledOutboxRow = (
	api: ApiClient,
	outboxMessageId: string,
	status: string,
	{ timeoutMs = 120_000 }: { timeoutMs?: number } = {},
): Promise<OutboxRow> =>
	waitFor(
		() => api.getOutboxMessage(outboxMessageId),
		(row) => row.status === status,
		{ timeoutMs, what: `the outbox row to settle ${status}` },
	);

/** A message in the Outbox list. */
export const outboxRow = (page: Page, subject: string): Locator =>
	page.locator("[data-list-row]").filter({ hasText: subject });

/** The reason in the opened message. Its row has the same words in one line. */
export const outboxReason = (page: Page, reason: string): Locator =>
	page.getByRole("paragraph").filter({ hasText: reason });

/**
 * From the notice that a message wasn't sent, which shows on any screen, to that
 * message in the Outbox.
 */
export const openNotSentMessage = async (
	page: Page,
	{ subject, reason }: { subject: string; reason: string },
): Promise<void> => {
	await expect(page.getByText("Message not sent", { exact: true })).toBeVisible(
		{ timeout: 30_000 },
	);
	await page.getByRole("button", { name: "Open message" }).click();
	await expect(
		page.getByRole("heading", { name: subject, exact: true }),
	).toBeVisible({ timeout: 30_000 });
	await expect(outboxReason(page, reason)).toBeVisible();
	await expect(outboxRow(page, subject)).toContainText(`Not sent${reason}`);
};
