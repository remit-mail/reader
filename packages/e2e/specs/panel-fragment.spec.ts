/**
 * The fragment carries panel visibility (#722).
 *
 * The shortcuts sheet, the nav slide-over and the intelligence panel used to be
 * React state, so what a reader had open was reproducible only by opening it
 * again. Every assertion below therefore reloads: a panel that survives the
 * reload is one the address is genuinely carrying, and a panel the address
 * carries is one a shared link lands on.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../src/fixtures.js";
import {
	closeIntelligence,
	intelligencePanel,
	openIntelligence,
} from "../src/intelligence.js";
import { INBOX_LINK, INBOX_LIST, listOnScreen } from "../src/lists.js";
import {
	MAILBOX_ROW_LINK,
	MAILBOX_THREAD_URL,
	MAILBOX_URL,
	UNIFIED_INBOX_URL,
} from "../src/urls.js";

const shortcutsSheet = (page: Page): Locator =>
	page.getByRole("dialog", { name: "Keyboard shortcuts" });

const navSlideOver = (page: Page): Locator =>
	page.getByRole("dialog", { name: "Folders" });

const openMessage = async (page: Page, subject: string): Promise<void> => {
	const row = page.locator(MAILBOX_ROW_LINK).filter({ hasText: subject });
	await expect(row).toBeVisible({ timeout: 30_000 });
	await row.click();
	await page.waitForURL(MAILBOX_THREAD_URL);
	await expect(
		page
			.getByRole("article")
			.getByRole("heading", { name: subject, exact: true }),
	).toBeVisible({ timeout: 15_000 });
};

const openInbox = async (page: Page): Promise<void> => {
	await page.goto("/mail");
	const sidebar = page.getByRole("navigation", {
		name: "Mailboxes",
		exact: true,
	});
	await expect(sidebar).toBeVisible({ timeout: 20_000 });
	await sidebar.getByRole("link", { name: INBOX_LINK }).click();
	await page.waitForURL(MAILBOX_URL);
	await listOnScreen(page, INBOX_LIST);
};

test.describe("Panels the address carries", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("the shortcuts sheet reloads with the address", async ({ page }) => {
		await openInbox(page);

		await page.keyboard.press("?");
		await expect(shortcutsSheet(page)).toBeVisible({ timeout: 15_000 });
		await expect(page).toHaveURL(/#shortcuts$/);

		await page.reload();
		await expect(shortcutsSheet(page)).toBeVisible({ timeout: 30_000 });

		await page.keyboard.press("Escape");
		await expect(shortcutsSheet(page)).toHaveCount(0);
		await expect(page).not.toHaveURL(/#shortcuts/);
	});

	test("the intelligence panel is in the address while it is open", async ({
		page,
		run,
	}) => {
		await openInbox(page);
		await openMessage(page, run.seededSubjects[0]);
		await expect(intelligencePanel(page)).toHaveCount(0);
		await expect(page).not.toHaveURL(/#/);

		await openIntelligence(page);
		await expect(page).toHaveURL(/#intelligence$/);

		await page.reload();
		await expect(intelligencePanel(page)).toBeVisible({ timeout: 30_000 });

		await closeIntelligence(page);
		await expect(page).not.toHaveURL(/#/);
	});
});

test.describe("The nav slide-over on a phone", () => {
	test.use({ viewport: { width: 390, height: 844 } });

	test("it is in the address, and going somewhere closes it", async ({
		page,
		run,
	}) => {
		await page.goto(`/mail/${run.inboxId}`);

		await page
			.getByRole("navigation", { name: "Main" })
			.getByRole("button", { name: "Mail", exact: true })
			.click({ timeout: 30_000 });
		await expect(navSlideOver(page)).toBeVisible({ timeout: 15_000 });
		await expect(page).toHaveURL(/#nav$/);

		await page.reload();
		await expect(navSlideOver(page)).toBeVisible({ timeout: 30_000 });

		// Going somewhere is what closes it: the slide-over is not a panel a
		// reader takes with them.
		await navSlideOver(page)
			.getByRole("link", { name: /unified inbox/i })
			.click();
		await page.waitForURL(UNIFIED_INBOX_URL);
		await expect(navSlideOver(page)).toHaveCount(0);
		await expect(page).not.toHaveURL(/#nav/);
	});
});
