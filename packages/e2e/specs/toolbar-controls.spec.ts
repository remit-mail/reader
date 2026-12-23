/**
 * The reading-pane toolbar's control set is fixed (#52). Buttons do not enter
 * and leave the bar as the view or the selection changes; a button that cannot
 * act right now is disabled and still there.
 *
 * The unified inbox is asserted alongside a mailbox to show the two agree.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../src/fixtures.js";
import {
	closeIntelligence,
	openIntelligence,
	SHOW_INTELLIGENCE,
} from "../src/intelligence.js";
import { INBOX_LINK, INBOX_LIST, listOnScreen } from "../src/lists.js";
import {
	MAILBOX_ROW_LINK,
	MAILBOX_THREAD_URL,
	MAILBOX_URL,
	UNIFIED_INBOX_THREAD_URL,
} from "../src/urls.js";

const HIDE_INFO = "Hide intelligence sidebar";

/**
 * The unified inbox's rows are buttons, not links — their accessible name is
 * the sender, subject and snippet the row renders. Addressing them by subject
 * is what makes a failure here mean "the row did not open" rather than "the
 * selector was written against markup that never existed".
 */
const openUnifiedInboxMessage = async (
	page: Page,
	subject: string,
): Promise<void> => {
	const row = page.getByRole("button").filter({ hasText: subject }).first();
	await expect(row).toBeVisible({ timeout: 30_000 });
	await row.click();
	await page.waitForURL(UNIFIED_INBOX_THREAD_URL);
};

const openInboxMessage = async (page: Page): Promise<void> => {
	const sidebar = page.getByRole("navigation", {
		name: "Mailboxes",
		exact: true,
	});
	await expect(sidebar).toBeVisible({ timeout: 20_000 });
	await sidebar.getByRole("link", { name: INBOX_LINK }).click();
	await page.waitForURL(MAILBOX_URL);
	await listOnScreen(page, INBOX_LIST);
	const row = page.locator(MAILBOX_ROW_LINK).first();
	await expect(row).toBeVisible({ timeout: 30_000 });
	await row.click();
	await page.waitForURL(MAILBOX_THREAD_URL);
};

test.describe("Reading-pane toolbar", () => {
	test.describe("in a wide window", () => {
		test.use({ viewport: { width: 1440, height: 900 } });

		test("the unified inbox offers the info button with nothing selected, disabled", async ({
			page,
		}) => {
			await page.goto("/mail");

			const info = page.getByRole("button", { name: SHOW_INTELLIGENCE });
			await expect(info).toBeVisible({ timeout: 20_000 });
			await expect(info).toBeDisabled();
		});

		test("opening a message from the unified inbox enables the info button and its panel", async ({
			page,
			run,
		}) => {
			await page.goto("/mail");

			const info = page.getByRole("button", { name: SHOW_INTELLIGENCE });
			await expect(info).toBeVisible({ timeout: 20_000 });
			await expect(info).toBeDisabled();

			await openUnifiedInboxMessage(page, run.seededSubjects[0]);

			await expect(info).toBeEnabled({ timeout: 15_000 });
			await openIntelligence(page);
			await closeIntelligence(page);
			await expect(info).toBeEnabled();
		});

		test("a mailbox offers the info button with nothing selected, disabled", async ({
			page,
		}) => {
			await page.goto("/mail");
			const sidebar = page.getByRole("navigation", {
				name: "Mailboxes",
				exact: true,
			});
			await expect(sidebar).toBeVisible({ timeout: 20_000 });
			await sidebar.getByRole("link", { name: INBOX_LINK }).click();
			await page.waitForURL(MAILBOX_URL);
			await listOnScreen(page, INBOX_LIST);

			const info = page.getByRole("button", { name: SHOW_INTELLIGENCE });
			await expect(info).toBeVisible({ timeout: 20_000 });
			await expect(info).toBeDisabled();
		});
	});

	// What the control opens here, and what closes it again, is
	// `mid-width-intelligence.spec.ts`.
	test.describe("in a narrower window", () => {
		test.use({ viewport: { width: 1100, height: 900 } });

		test("an open message in the unified inbox leaves the info button enabled and unpressed", async ({
			page,
			run,
		}) => {
			await page.goto("/mail");
			await openUnifiedInboxMessage(page, run.seededSubjects[0]);

			const info = page.getByRole("button", { name: SHOW_INTELLIGENCE });
			await expect(info).toBeVisible({ timeout: 20_000 });
			await expect(info).toBeEnabled();
			await expect(info).toHaveAttribute("aria-pressed", "false");
			await expect(page.getByRole("button", { name: HIDE_INFO })).toHaveCount(
				0,
			);
		});

		test("an open message in a mailbox leaves the info button enabled and unpressed", async ({
			page,
		}) => {
			await page.goto("/mail");
			await openInboxMessage(page);

			const info = page.getByRole("button", { name: SHOW_INTELLIGENCE });
			await expect(info).toBeVisible({ timeout: 20_000 });
			await expect(info).toBeEnabled();
			await expect(info).toHaveAttribute("aria-pressed", "false");
			await expect(page.getByRole("button", { name: HIDE_INFO })).toHaveCount(
				0,
			);
		});
	});
});
