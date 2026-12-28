/**
 * The selection wizard, as a spec drives it (#477). Every verb on the selection
 * bar opens it, so these locators are shared rather than re-derived per spec.
 */
import { expect, type Locator, type Page } from "@playwright/test";

/** The step line under the rail: "Step 2 of 4 · Folder". */
export const wizardStep = (page: Page): Locator =>
	page.getByText(/^Step \d+ of \d+ · /);

export const wizardContinue = (page: Page): Locator =>
	page.getByRole("button", { name: "Continue" });

/** Advance one step and wait for the screen the answer leads to. */
export const advanceTo = async (page: Page, step: string): Promise<void> => {
	await wizardContinue(page).click();
	await expect(wizardStep(page)).toHaveText(new RegExp(` · ${step}$`), {
		timeout: 20_000,
	});
};

/**
 * The announcement a blocked control makes when it is pressed. The reason is on
 * the control the whole time it applies, for anything reading the page through
 * the accessibility tree; the live region it is written into is empty until the
 * press, which is what these two assert either side of. An open list of
 * suggestions hides the region, so it is looked for there as well.
 */
const announcedReason = (page: Page, reason: string): Locator =>
	page.getByRole("status", { includeHidden: true }).filter({ hasText: reason });

export const expectBlockedReason = async (
	page: Page,
	reason: string,
): Promise<void> => {
	await expect(announcedReason(page, reason)).toBeVisible();
};

/** Nothing has been announced yet, because nothing has been pressed. */
export const expectNoBlockedReason = async (
	page: Page,
	reason: string,
): Promise<void> => {
	await expect(announcedReason(page, reason)).toHaveCount(0);
};

/**
 * Choose a match door on the "Apply to" step, by the card's title. The card
 * carries its one-line hint in the same accessible name, so the title matches as
 * a substring rather than as the whole name.
 */
export const pickMatchDoor = async (
	page: Page,
	title: string,
): Promise<void> => {
	await page.getByRole("button", { name: title }).click();
};

/** Pick a destination on the folder step's tree. */
export const pickFolder = async (page: Page, label: string): Promise<void> => {
	await page.getByRole("treeitem", { name: `Move to ${label}` }).click();
};

/**
 * Make a folder from a picker and take it as the destination. The name is typed
 * into the form the "New folder" row opens, not into the filter box.
 */
export const createFolderInPicker = async (
	page: Page,
	name: string,
): Promise<void> => {
	await page.getByRole("button", { name: "New folder", exact: true }).click();
	await page.getByLabel("Folder name").fill(name);
	await page.getByRole("button", { name: "Create folder" }).click();
};

/**
 * The commit control, named for what it commits. It sits on the review screen,
 * or on the last step of a reversible verb over ticked rows, which has none.
 */
export const commitButton = (page: Page, label: string): Locator =>
	page.getByRole("button", { name: label, exact: true });

/**
 * Save a rule once its matches are counted. Until then the app holds the save back,
 * and the button carries the reason as its description.
 */
export const saveRule = async (page: Page, label: string): Promise<void> => {
	const button = commitButton(page, label);
	await expect(button).toHaveAccessibleDescription("", { timeout: 20_000 });
	await button.click();
};

/**
 * A run that covered everything closes the wizard by itself. One that failed or
 * left mail behind stays open and says so.
 */
export const expectRunFinished = (
	page: Page,
	timeout = 30_000,
): Promise<void> => expect(wizardStep(page)).toHaveCount(0, { timeout });

/**
 * The bar's verbs. Delete, Move and Organize carry a glyph; Junk and Mark read
 * live in the overflow menu.
 */
export const barDelete = (page: Page): Locator =>
	page.getByRole("button", { name: "Move selected messages to Trash" });

export const barMove = (page: Page): Locator =>
	page.getByRole("button", { name: "Move selected messages", exact: true });

export const barOrganize = (page: Page): Locator =>
	page.getByRole("button", { name: "Organize selected messages" });
