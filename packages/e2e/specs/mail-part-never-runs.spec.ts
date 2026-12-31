/**
 * The parts of a mail come from strangers, and the server sends them with their
 * real type from the address of the app. An HTML or SVG part that ran there
 * could read all mail, so it never runs, on any way to reach it.
 *
 * Each part here writes to the storage of the app when its script runs. The last
 * step takes the protection away and sees that happen, so a part that stays
 * quiet before it is the work of the headers.
 */
import type { BrowserContext, Page } from "@playwright/test";
import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { appendMessages } from "../src/imap.js";
import { type RunState, readRunState } from "../src/state.js";

const SUBJECT = `part-as-page ${Date.now()}`;
const RAN = "part-ran";
const SCRIPT = `localStorage.setItem("${RAN}", "yes")`;
const PARTS = [
	{
		filename: "page.html",
		contentType: "text/html",
		content: `<!doctype html><p>part</p><script>${SCRIPT}</script>`,
	},
	{
		filename: "drawing.svg",
		contentType: "image/svg+xml",
		content: `<svg xmlns="http://www.w3.org/2000/svg"><script>${SCRIPT}</script></svg>`,
	},
];

let run: RunState;
let api: ApiClient;
let addresses: Map<string, string>;

test.beforeAll(async () => {
	run = readRunState();
	api = new ApiClient(run);
	await appendMessages(run.imapUser, [
		{ subject: SUBJECT, body: "Two files are attached.", attachments: PARTS },
	]);
	await api.triggerSync(run.accountId);
	const [messageId] = await waitFor(
		() => api.searchMatchingMessageIds(run.inboxId, SUBJECT),
		(ids) => ids.length === 1,
		{ timeoutMs: 90_000, what: "the mail with the two parts" },
	);
	const { bodyParts } = await api.describeMessageContent(messageId);
	addresses = new Map(
		bodyParts.map((part) => [
			`${part.mediaType.toLowerCase()}/${part.mediaSubtype}`,
			part.contentUrl,
		]),
	);
});

test.afterAll(async () => {
	const ids = await api.searchMatchingMessageIds(run.inboxId, SUBJECT);
	await api.deleteMessages(ids, { permanent: true });
});

/** Opens the address on its own and in a frame of the app, then asks the app. */
const ranFrom = async (
	context: BrowserContext,
	app: Page,
	address: string,
): Promise<boolean> => {
	const page = await context.newPage();
	// A link that saves its file ends the navigation with an error.
	await page.goto(address).catch(() => undefined);
	await page.close();
	await app.evaluate(async (src) => {
		const frame = document.createElement("iframe");
		frame.src = src;
		const loaded = new Promise((resolve) => {
			frame.onload = resolve;
			setTimeout(resolve, 2_000);
		});
		document.body.append(frame);
		await loaded;
		frame.remove();
	}, address);
	return app.evaluate((key) => {
		const ran = localStorage.getItem(key) !== null;
		localStorage.removeItem(key);
		return ran;
	}, RAN);
};

for (const { contentType } of PARTS) {
	test(`a ${contentType} part has its type and never runs as a page of the app`, async ({
		page: app,
		context,
	}) => {
		await app.goto("/");
		const address = addresses.get(contentType);
		if (!address) throw new Error(`The mail has no ${contentType} part`);
		const direct = new URL(address);
		const underApi = new URL(direct);
		underApi.pathname = `/api${direct.pathname}`;

		for (const url of [direct, underApi]) {
			const { headers, status } = await fetch(url);
			expect(status).toBe(200);
			expect(headers.get("content-type")).toBe(contentType);
			expect(headers.get("content-security-policy")).toMatch(/^sandbox; /);
			expect(headers.get("content-disposition")).toBe("attachment");
			expect(headers.get("x-content-type-options")).toBe("nosniff");
			expect(headers.get("x-remit-partition")).toBeTruthy();
			expect(headers.get("x-remit-build")).toBeTruthy();
			// WebKit keeps a file that has one, also after a sign-out.
			expect(headers.get("etag")).toBeNull();
			expect(await ranFrom(context, app, url.href)).toBe(false);
		}

		const without = async (...names: string[]) => {
			await context.unrouteAll();
			const isPart = (url: URL) => url.href === direct.href;
			await context.route(isPart, async (route) => {
				const response = await route.fetch();
				const headers = response.headers();
				for (const name of names) delete headers[name];
				await route.fulfill({ response, headers });
			});
			return ranFrom(context, app, direct.href);
		};
		expect(await without("content-disposition")).toBe(false);
		expect(
			await without("content-disposition", "content-security-policy"),
		).toBe(true);
	});
}
