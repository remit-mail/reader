/** The intelligence panel: it opens over the page, and only when it is asked for. */
import { expect, type Locator, type Page } from "@playwright/test";

export const SHOW_INTELLIGENCE = "Show intelligence sidebar";

export const intelligencePanel = (page: Page): Locator =>
	page.getByRole("dialog", { name: "Message details" });

/** The panel's own button. The scrim beside it is "Close the panel". */
export const closeIntelligence = async (page: Page): Promise<void> => {
	await intelligencePanel(page)
		.getByRole("button", { name: "Close", exact: true })
		.click();
	await expect(intelligencePanel(page)).toHaveCount(0);
};

export const openIntelligence = async (page: Page): Promise<Locator> => {
	await page
		.getByRole("button", { name: SHOW_INTELLIGENCE })
		.click({ timeout: 30_000 });
	const panel = intelligencePanel(page);
	await expect(panel).toBeVisible({ timeout: 15_000 });
	return panel;
};
