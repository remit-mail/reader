/** The client's own select boxes and confirmations, which are not native ones. */
import { expect, type Locator } from "@playwright/test";

/** What a select box shows as chosen, without its arrow. */
export const chosen = (field: Locator): Locator =>
	field.locator("[data-slot=select-value]");

/** Picks an option from a select box. */
export const choose = async (field: Locator, option: string): Promise<void> => {
	await field.click();
	await field.page().getByRole("option", { name: option, exact: true }).click();
	await expect(chosen(field)).toHaveText(option);
};

/** Picks an option from a box that searches as you type. */
export const search = async (field: Locator, option: string): Promise<void> => {
	await field.fill(option);
	await field.page().getByRole("option", { name: option, exact: true }).click();
	await expect(field).toHaveValue(option);
};

/** Presses a button and confirms the question that takes its place. */
export const confirmInPlace = async (
	scope: Locator,
	name: string,
): Promise<void> => {
	const button = scope.getByRole("button", { name, exact: true });
	await button.click();
	await expect(scope.getByRole("button", { name: "Cancel" })).toBeVisible();
	await button.click();
};
