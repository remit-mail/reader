/**
 * The first save of a new message reaches Remit, but its answer is lost. The app
 * saves again, and that makes no second draft (reader-ui#278).
 */
import { ApiClient } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { provisionIsolatedRun } from "../src/provision.js";

test("a first save without an answer leaves one draft", async ({ browser }) => {
	const run = await provisionIsolatedRun("E2E First Save");
	const api = new ApiClient(run);
	const context = await browser.newContext({ storageState: run.storageState });
	const page = await context.newPage();
	const subject = `Saved without an answer ${Date.now()}`;
	const drafts = async () =>
		(await api.listRemovableOutboxMessages()).filter(
			(draft) => draft.subject === subject,
		);

	let isLost = false;
	await page.route("**/api/outbox", async (route) => {
		if (isLost || route.request().method() !== "POST") return route.continue();
		isLost = true;
		await route.fetch();
		await route.abort();
	});
	await page.goto(`/mail/${run.inboxId}`);
	await page.getByRole("button", { name: "Compose", exact: true }).click();
	await page.getByPlaceholder("Recipients").fill("ada@remit.test");
	await page.getByPlaceholder("Recipients").press("Enter");
	await page.locator("[data-subject-field]").fill(subject);
	await page.getByTestId("compose-body").click();
	await page.keyboard.type("Shall we meet?");
	await expect(page.getByText("Save failed", { exact: true })).toBeVisible();
	expect(await drafts()).toHaveLength(1);

	await page.keyboard.type(" On Monday.");
	await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
	const [draft, ...others] = await drafts();
	expect(others).toEqual([]);
	expect(
		(await api.getOutboxMessage(draft?.outboxMessageId ?? "")).textBody,
	).toContain("On Monday.");
	await context.close();
});
