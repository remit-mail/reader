import type { BrowserContext, Page } from "@playwright/test";
import { ApiClient } from "../src/api.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";

const DESKTOP = { width: 1512, height: 864 };
const MAIL_SCOPES = [
	"https://outlook.office.com/IMAP.AccessAsUser.All",
	"https://outlook.office.com/SMTP.Send",
];

/** The list of steps has an entry with the same words. */
const SIGN_IN = { name: "Sign in with Microsoft", exact: true };

const consentCode = (scope: string, email: string): string =>
	Buffer.from(JSON.stringify({ scope, email })).toString("base64url");

const answerMicrosoft = async (
	page: Page,
	email: string,
	grant: (requested: string[]) => string[],
): Promise<{ requested: string[] }> => {
	const seen = { requested: [] as string[] };
	await page.route("https://login.microsoftonline.com/**", async (route) => {
		const authorize = new URL(route.request().url());
		seen.requested = (authorize.searchParams.get("scope") ?? "").split(" ");
		const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
		callback.searchParams.set(
			"code",
			consentCode(grant(seen.requested).join(" "), email),
		);
		callback.searchParams.set(
			"state",
			authorize.searchParams.get("state") ?? "",
		);
		await route.fulfill({
			status: 302,
			headers: { location: callback.toString() },
		});
	});
	return seen;
};

const signIn = async (page: Page): Promise<void> => {
	await page.goto("/settings/accounts");
	await page.getByRole("button", { name: "Add account" }).first().click();
	await page.getByRole("button", { name: /^Microsoft/ }).click();
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	await page.getByRole("button", SIGN_IN).click();
};

test.describe("Adding a Microsoft account", () => {
	test.describe.configure({ mode: "serial" });
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Microsoft");
		api = new ApiClient(run);
		context = await browser.newContext({
			storageState: run.storageState,
			baseURL: baseUrl,
			viewport: DESKTOP,
		});
	});

	test.afterAll(async () => {
		await context.close();
	});

	const email = `outlook-${Date.now()}@outlook.e2e`;

	test("asks Microsoft for the mail and adds the account", async () => {
		test.setTimeout(120_000);
		const page = await context.newPage();
		const microsoft = await answerMicrosoft(page, email, (requested) =>
			requested.filter((scope) => scope.includes("://")),
		);

		await signIn(page);

		await page.waitForURL("**/mail**", { timeout: 30_000 });
		expect(microsoft.requested).toEqual([
			...MAIL_SCOPES,
			"offline_access",
			"openid",
			"email",
		]);

		const config = await api.getConfig();
		const account = config.accounts.find(
			(candidate) => candidate.email === email,
		);
		expect(account?.syncedServices).toEqual(["Mail"]);
		expect(account?.grantedScopes).toEqual(MAIL_SCOPES);
	});

	test("says Microsoft withheld the mail and keeps no account", async () => {
		test.setTimeout(120_000);
		const page = await context.newPage();
		const deniedEmail = `outlook-denied-${Date.now()}@outlook.e2e`;
		await answerMicrosoft(page, deniedEmail, () => []);

		await signIn(page);

		await expect(
			page.getByText("Microsoft didn't share your mail."),
		).toBeVisible({ timeout: 30_000 });
		await expect(page.getByText(`Choose ${deniedEmail}.`)).toBeVisible();
		await expect(page.getByRole("button", SIGN_IN)).toBeEnabled();

		const config = await api.getConfig();
		expect(config.accounts.map((account) => account.email)).not.toContain(
			deniedEmail,
		);
	});

	test("a second sign-in of the same person keeps the account", async () => {
		test.setTimeout(120_000);
		const page = await context.newPage();
		const before = await api.getConfig();
		const connected = before.accounts.find(
			(candidate) => candidate.email === email,
		);
		expect(connected).toBeDefined();
		await answerMicrosoft(page, email, (requested) =>
			requested.filter((scope) => scope.includes("://")),
		);

		await signIn(page);

		await page.waitForURL("**/mail**", { timeout: 30_000 });
		const after = await api.getConfig();
		expect(
			after.accounts.filter((candidate) => candidate.email === email),
		).toHaveLength(1);
		expect(
			after.accounts.find((candidate) => candidate.email === email)?.accountId,
		).toBe(connected?.accountId);
	});
});
