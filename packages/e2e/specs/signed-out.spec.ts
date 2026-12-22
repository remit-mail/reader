/**
 * A tab whose bearer the server no longer accepts. The session cookie still
 * opens the app and every API call answers 401. The client cannot renew such a
 * session, so it signs the browser out and shows the sign-in form rather than an
 * error page or an empty screen. Signing in from it opens the mail again.
 *
 * Its own browser context and its own session, so the run's session is left
 * alone.
 */

import { CALENDAR_ZONE, weekDay } from "../src/calendar.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

/** What the web client keeps in session storage for its bearer, refused by the server. */
const REVOKED_TOKEN = JSON.stringify({
	value: "eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.revoked",
	expiresAt: 4102444800,
});

test("a 401 signs the browser out, and signing in opens the mail again", async ({
	browser,
	run,
}) => {
	const context = await browser.newContext({
		baseURL: baseUrl,
		storageState: { cookies: [], origins: [] },
		viewport: { width: 1440, height: 900 },
		timezoneId: CALENDAR_ZONE,
		locale: "en-GB",
	});
	const signIn = await context.request.post("/api/auth/sign-in/email", {
		data: { email: run.email, password: run.password },
		headers: { origin: baseUrl },
	});
	expect(signIn.ok()).toBe(true);

	const page = await context.newPage();
	await page.addInitScript((token) => {
		// Signing out clears the page's storage, so the mark is the tab's own name.
		if (window.name === "e2e-revoked") return;
		window.name = "e2e-revoked";
		sessionStorage.setItem("remit.better-auth.token", token);
	}, REVOKED_TOKEN);
	await page.goto(`/calendar/week/${weekDay(0)}`);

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
