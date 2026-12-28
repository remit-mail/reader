/**
 * A tab whose session ended on the server while the app was open. The browser
 * still has its cookie, and the next API call answers 401. The app signs the
 * browser out and shows the sign-in form rather than an error page or an empty
 * screen. Signing in from it opens the mail again.
 *
 * Its own browser context and its own session, so the run's session is left
 * alone.
 */

import { signIn } from "../src/api.js";
import { CALENDAR_ZONE, weekDay } from "../src/calendar.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { cookiesToStorageState } from "../src/provision.js";

test("a 401 signs the browser out, and signing in opens the mail again", async ({
	browser,
	run,
}) => {
	const cookie = await signIn(run);
	const context = await browser.newContext({
		baseURL: baseUrl,
		storageState: cookiesToStorageState(cookie),
		viewport: { width: 1440, height: 900 },
		timezoneId: CALENDAR_ZONE,
		locale: "en-GB",
	});
	const page = await context.newPage();
	await page.goto(`/calendar/week/${weekDay(0)}`);
	const nextWeek = page.getByRole("button", { name: "Next week" });
	await expect(nextWeek).toBeVisible({ timeout: 30_000 });
	// The weeks on either side are read ahead. They have to be in, or one of them
	// gets the 401 and the button is gone before the click.
	await page.waitForLoadState("networkidle");

	const ended = await fetch(`${baseUrl}/api/auth/sign-out`, {
		method: "POST",
		headers: { cookie, origin: baseUrl },
	});
	expect(ended.ok).toBe(true);
	await nextWeek.click();

	const email = page.getByLabel("Email", { exact: true });
	await expect(email).toBeVisible({ timeout: 30_000 });
	await expect(page).toHaveURL(new URL("/", baseUrl).href);
	await expect(page.getByText(/something went wrong|unexpected/i)).toHaveCount(
		0,
	);

	await email.fill(run.email);
	await page.getByLabel("Password", { exact: true }).fill(run.password);
	await page.locator('form button[type="submit"]').click();

	await expect(
		page.getByRole("navigation", { name: "Mailboxes", exact: true }),
	).toBeVisible({ timeout: 30_000 });
	await expect(email).toHaveCount(0);
	await context.close();
});
