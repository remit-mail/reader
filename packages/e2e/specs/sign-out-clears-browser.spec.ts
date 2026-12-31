/**
 * A browser keeps copies of what it loads, also for somebody who doesn't keep mail
 * for reading without a connection. Nobody may get to them after a sign-out.
 */

import { signIn } from "../src/api.js";
import {
	ATTACHMENT_PDF,
	attachmentMessage,
} from "../src/attachment-fixture.js";
import { expect, test } from "../src/fixtures.js";
import { stillKept, watchReads } from "../src/kept.js";
import {
	cookiesToStorageState,
	provisionIsolatedRun,
} from "../src/provision.js";

const SUBJECT = "The board meets on Thursday";

test("signing out also clears the mail and the files that the browser kept", async ({
	browser,
}) => {
	test.setTimeout(120_000);
	const message = attachmentMessage(SUBJECT);
	const run = await provisionIsolatedRun("Signing out", [message]);
	// A session of its own, because this one ends.
	const context = await browser.newContext({
		storageState: cookiesToStorageState(await signIn(run)),
	});
	const page = await context.newPage();
	const reads = watchReads(page);
	await page.goto("/mail/inbox");
	await page.getByText(SUBJECT, { exact: true }).first().click();
	const files = page.getByTestId("attachment-list");
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		files
			.getByRole("button", { name: `Download ${ATTACHMENT_PDF.filename}` })
			.click(),
	]);
	await download.path();
	const kinds = [...reads].map((url) => new URL(url).pathname.split("/", 3)[2]);
	expect(kinds).toEqual(expect.arrayContaining(["threads", "messages"]));
	expect([...reads].some((url) => url.includes("/content/"))).toBe(true);

	await page.getByRole("button", { name: "Account", exact: true }).click();
	await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
	const signInForm = page.getByLabel("Email", { exact: true });
	await expect(signInForm).toBeVisible();
	expect(await stillKept(page, reads)).toEqual([]);

	await page.goBack();
	await expect(signInForm).toBeVisible();
	await expect(page.getByText(SUBJECT, { exact: true })).toHaveCount(0);
	await context.close();
});
