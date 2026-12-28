/**
 * Mail that this browser keeps: it opens without a connection, a picture in it
 * comes through the server, and none of it is left for the next person.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BrowserContext,
	chromium,
	expect,
	type Page,
	test,
} from "@playwright/test";
import { ApiClient, signIn } from "../src/api.js";
import {
	cookiesToStorageState,
	type IsolatedRun,
	provisionIsolatedRun,
} from "../src/provision.js";
import { savedMail, waitForWorker, withServiceWorker } from "../src/pwa.js";

const SUBJECT = "Mail for the train";
const BODY = "These words are here without a connection.";
// Not https: the page may not load it, and the server may.
const PICTURE = "http://pictures.remit.test/seat.png?reader=anna";
const PIXEL = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
	"base64",
);

let anna: IsolatedRun;
let partition: string;
let messageId: string;

const body = (page: Page) =>
	page.frameLocator('iframe[title="Email content"]').getByText(BODY);

/** The browser's own requests for the picture, and what it asked the server. */
const watchPicture = async (context: BrowserContext) => {
	const seen = { direct: 0, proxied: [] as (string | null)[] };
	context.on("request", (request) => {
		if (request.url().startsWith("http://pictures.")) seen.direct++;
	});
	// The server refuses an address on its own network, where a stand-in would be.
	await context.route("**/api/image-proxy", async (route) => {
		seen.proxied.push(route.request().postData());
		await route.fulfill({
			contentType: "image/png",
			headers: { "X-Remit-Partition": partition },
			body: PIXEL,
		});
	});
	return seen;
};

const showPicture = async (page: Page) => {
	await page.getByRole("button", { name: "Load once", exact: true }).click();
	const picture = page
		.frameLocator('iframe[title="Email content"]')
		.getByAltText("Your seat");
	await expect(picture).toHaveJSProperty("naturalWidth", 1);
};

/** Opens the mail in a page that the worker serves, until it is saved. */
const keepMail = async (page: Page) => {
	await page.goto("/mail/inbox");
	await waitForWorker(page);
	await page.reload();
	await page.getByText(SUBJECT, { exact: true }).first().click();
	await expect(body(page)).toBeVisible();
	await expect
		.poll(async () =>
			(await savedMail(page)).some((key) =>
				key.endsWith(`/api/messages/${messageId}`),
			),
		)
		.toBe(true);
};

const signOut = async (page: Page) => {
	await page.getByRole("button", { name: "Account", exact: true }).click();
	await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
};

/** Signing out leaves every tab of the app, so this one is not the app. */
const openObserver = async (context: BrowserContext) => {
	const observer = await context.newPage();
	await observer.goto("/icons/icon-192.png");
	return observer;
};

test.beforeAll(async () => {
	anna = await provisionIsolatedRun("Anna", [
		{
			subject: SUBJECT,
			contentType: "text/html",
			body: `<p>${BODY}</p><img alt="Your seat" src="${PICTURE}">`,
		},
	]);
	const api = new ApiClient(anna);
	messageId = await api.messageIdForSubject(anna.inboxId, SUBJECT);
	const session = await api.request("GET", "/session");
	({ partitionKey: partition } = await session.json());
});

test("a mail that was open is there after a start without a connection, with its picture", async () => {
	const profile = await mkdtemp(join(tmpdir(), "remit-offline-"));
	const { storageState, ...options } = withServiceWorker(anna.storageState);
	const start = async (offline: boolean) => {
		const context = await chromium.launchPersistentContext(profile, {
			...options,
			offline,
			// `offline` can miss the worker of a browser that has just started.
			...(offline && { proxy: { server: "http://127.0.0.1:9" } }),
		});
		return { context, page: await context.newPage() };
	};
	let { context, page } = await start(false);
	try {
		await context.addCookies(storageState.cookies);
		await context.addInitScript(() =>
			localStorage.setItem("remit:offline", "yes"),
		);
		const online = await watchPicture(context);
		await keepMail(page);
		expect(online).toEqual({ direct: 0, proxied: [] });
		await showPicture(page);
		expect(online).toEqual({ direct: 0, proxied: [PICTURE] });
		await context.close();

		({ context, page } = await start(true));
		const offline = await watchPicture(context);
		await page.goto("/");
		await page.getByText(SUBJECT, { exact: true }).first().click();
		await expect(body(page)).toBeVisible();
		await showPicture(page);
		expect(offline).toEqual({ direct: 0, proxied: [] });
	} finally {
		await context.close();
		await rm(profile, { recursive: true, force: true });
	}
});

test("signing out leaves no saved mail", async ({ browser }) => {
	// A session of its own, because this one ends.
	const context = await browser.newContext(
		withServiceWorker(cookiesToStorageState(await signIn(anna))),
	);
	const page = await context.newPage();
	await keepMail(page);
	const observer = await openObserver(context);
	await signOut(page);
	await expect.poll(() => savedMail(observer)).toEqual([]);
	await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
	await context.close();
});

test("signing out also works without a connection, and signing in after it", async ({
	browser,
}) => {
	const context = await browser.newContext(
		withServiceWorker(cookiesToStorageState(await signIn(anna))),
	);
	const page = await context.newPage();
	await keepMail(page);
	const observer = await openObserver(context);
	await context.setOffline(true);
	await signOut(page);
	await expect.poll(() => savedMail(observer)).toEqual([]);
	await observer.close();

	// The connection is back, and the server has a bad moment.
	await context.route("**/api/auth/sign-out", (route) =>
		route.fulfill({ status: 503 }),
	);
	await context.setOffline(false);
	const other = await context.newPage();
	for (const tab of [page, other]) {
		await tab.goto("/mail/inbox");
		await expect(tab.getByText("You signed out")).toBeVisible();
	}

	await context.unroute("**/api/auth/sign-out");
	await other.getByRole("button", { name: "Try again" }).click();
	await other.getByLabel("Email", { exact: true }).fill(anna.email);
	await other.getByLabel("Password", { exact: true }).fill(anna.password);
	await other.locator('form button[type="submit"]').click();
	await other.getByRole("button", { name: "No", exact: true }).click();
	await expect(other.getByText(SUBJECT, { exact: true })).toBeVisible();

	// The tab that waited follows, and leaves the new session alone.
	await page.getByRole("button", { name: "Try again" }).click();
	await expect(page.getByText(SUBJECT, { exact: true })).toBeVisible();
	await other.reload();
	await expect(other.getByText(SUBJECT, { exact: true })).toBeVisible();
	await context.close();
});

test("when somebody else signs in, no saved mail of the first person is left", async ({
	browser,
}) => {
	const bert = await provisionIsolatedRun("Bert");
	const context = await browser.newContext(
		withServiceWorker(anna.storageState),
	);
	const page = await context.newPage();
	await keepMail(page);
	const observer = await openObserver(context);
	await context.addCookies(bert.storageState.cookies);
	await page.goto("/mail/inbox");
	await expect.poll(() => savedMail(observer)).toEqual([]);
	await expect(page.getByText(SUBJECT, { exact: true })).toHaveCount(0);
	await context.close();
});
