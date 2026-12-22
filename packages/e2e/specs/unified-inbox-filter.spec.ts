/**
 * The unified inbox's filter surface on desktop (#559).
 *
 * Its list header carries the same filter caret every other list view carries,
 * and the caret opens the panel: category pills and attribute chips. Toggling a
 * chip narrows the list.
 *
 * "Unread" is the chip under test because its input is set on the server at
 * APPEND time: one seeded message arrives already `\Seen`, the other does not,
 * so what the chip must hide is decided before the app has seen either.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../src/fixtures.js";
import { appendMessages, waitForServerMailbox } from "../src/imap.js";

const DESKTOP = { width: 1512, height: 864 };

const inboxRow = (page: Page, subject: string): Locator =>
	page.locator("[data-message-row]").filter({ hasText: subject });

const filterCaret = (page: Page): Locator =>
	page.getByRole("button", { name: "Expand filters" });

const chip = (page: Page, label: string): Locator =>
	page.getByRole("button", { name: label, exact: true });

test.describe("Unified inbox filter surface (#559)", () => {
	test.use({ viewport: DESKTOP });

	const tag = `unifiedfilter${Date.now()}`;
	const readSubject = `Unified filter read ${tag}`;
	const unreadSubject = `Unified filter unread ${tag}`;

	test.beforeEach(async ({ run, api }) => {
		await appendMessages(run.imapUser, [
			{ subject: readSubject, flags: ["\\Seen"] },
			{ subject: unreadSubject },
		]);
		await api.triggerSync(run.accountId);
	});

	// The wait is on Dovecot: a delete is answered off the read model and pushed
	// to IMAP behind it, and a later spec's sync re-derives the inbox from the
	// server — so a scratch message still there comes back.
	test.afterEach(async ({ api, run }) => {
		const leftover = await api.searchMatchingMessageIds(run.inboxId, tag);
		if (leftover.length > 0) await api.deleteMessages(leftover);
		await waitForServerMailbox(
			run.imapUser,
			"INBOX",
			(subjects) => !subjects.some((subject) => subject.includes(tag)),
			{ what: `the ${tag} fixtures to leave the inbox` },
		);
	});

	test("the header caret opens a panel that narrows the unified inbox", async ({
		page,
	}) => {
		await page.goto("/mail");
		await expect(async () => {
			await page.reload();
			for (const subject of [readSubject, unreadSubject]) {
				await expect(inboxRow(page, subject)).toBeVisible({ timeout: 5_000 });
			}
		}).toPass({ timeout: 60_000 });

		await expect(filterCaret(page)).toBeVisible();
		await filterCaret(page).click();

		// The panel holds the category scope and the attribute chips, in one place.
		await expect(chip(page, "Newsletter")).toBeVisible();
		await expect(chip(page, "Has attachment")).toBeVisible();

		// One axis at a time: the chip is the only thing that moves, so what it
		// hides and gives back is the chip's doing and not the category's.
		await chip(page, "Unread").click();
		await expect(inboxRow(page, unreadSubject)).toBeVisible();
		await expect(inboxRow(page, readSubject)).toHaveCount(0);

		await chip(page, "Unread").click();
		await expect(inboxRow(page, readSubject)).toBeVisible();
		await expect(inboxRow(page, unreadSubject)).toBeVisible();
	});
});
