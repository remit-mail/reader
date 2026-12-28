/**
 * Tabs that are open while the server gets another version. The browser loads a
 * new service worker out of Playwright's sight, so a small server stands in front
 * of the app and plays the other versions. The next one is this build with another
 * commit and a later time, in the three places where a browser reads them. The
 * first one is from before the service worker, and answers 404 for all it lacks.
 *
 * This is the browser's side only. A server that goes back also needs its
 * databases from before the update (deploy/vps/README.md, "Rollback").
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { expect, type Page, test } from "@playwright/test";
import { ApiClient } from "../src/api.js";
import { baseUrl } from "../src/env.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { savedMail, waitForWorker, withServiceWorker } from "../src/pwa.js";

interface Build {
	commit: string;
	time: string;
}

let run: IsolatedRun;
let old: Build;
let next: Build;
let version: "first" | "this" | "next";
let front: Server;
let origin: string;

test.beforeAll(async () => {
	run = await provisionIsolatedRun("Upgrade");
	const config = await (await fetch(`${baseUrl}/config.js`)).text();
	const [record] = /\{[^{}]*"commit"[^{}]*\}/.exec(config) ?? [];
	if (!record) throw new Error("config.js says no build");
	old = JSON.parse(record) as Build;
	next = {
		commit: "f".repeat(40),
		time: new Date(Date.parse(old.time) + 60_000).toISOString(),
	};
	front = createServer(async (request, response) => {
		const path = request.url ?? "/";
		if (version === "first" && /^\/(sw\.js|api\/session)$/.test(path)) {
			response.writeHead(404).end();
			return;
		}
		// Without its conditions, because "not modified" is said of this build.
		const {
			host: _,
			connection: __,
			"if-none-match": ___,
			"if-modified-since": ____,
			...headers
		} = request.headers;
		const isRead = request.method === "GET" || request.method === "HEAD";
		const answer = await fetch(new URL(path, baseUrl), {
			method: request.method,
			headers: { ...(headers as Record<string, string>), origin: baseUrl },
			body: isRead ? undefined : new Uint8Array(await buffer(request)),
			redirect: "manual",
		});
		let body = Buffer.from(await answer.arrayBuffer());
		const sent = new Headers(answer.headers);
		sent.delete("content-encoding");
		sent.delete("content-length");
		sent.delete("transfer-encoding");
		if (version === "first")
			for (const name of ["x-remit-build", "x-remit-partition"])
				sent.delete(name);
		if (version === "next") {
			if (sent.has("x-remit-build")) sent.set("x-remit-build", next.commit);
			if (/^\/(sw|config)\.js$/.test(path))
				body = Buffer.from(
					body
						.toString()
						.replaceAll(old.commit, next.commit)
						.replaceAll(old.time, next.time),
				);
		}
		response.writeHead(answer.status, Object.fromEntries(sent));
		response.end(body);
	});
	await new Promise<void>((resolve) =>
		front.listen(0, "127.0.0.1", () => resolve()),
	);
	origin = `http://localhost:${(front.address() as AddressInfo).port}`;
});

test.beforeEach(() => {
	version = "this";
});

test.afterAll(() => {
	front.closeAllConnections();
	front.close();
});

type App = typeof globalThis & { __REMIT_CONFIG__?: { build: Build } };

/** Waits for the build that a tab runs, over the reload that brings it. */
const waitForBuild = (page: Page, { commit }: Build) =>
	page.waitForFunction(
		(expected) =>
			(globalThis as App).__REMIT_CONFIG__?.build.commit === expected,
		commit,
		{ timeout: 30_000 },
	);

test("an open tab moves to the new version by itself, and one with a half-written mail when that is closed", async ({
	browser,
}) => {
	const context = await browser.newContext(
		withServiceWorker(run.storageState, origin),
	);
	const idle = await context.newPage();
	await idle.goto("/mail/inbox");
	await waitForWorker(idle);
	const writing = await context.newPage();
	await writing.goto("/mail/inbox");
	await writing.getByRole("button", { name: "Compose" }).first().click();
	const text = writing.getByTestId("compose-body");
	await text.click();
	await writing.keyboard.type("The first half");
	await waitForBuild(idle, old);

	version = "next";
	// Any answer of the server tells the tab. By itself the app asks twice a minute.
	await idle.getByRole("button", { name: "Refresh all accounts" }).click();
	await waitForBuild(idle, next);

	await writing.bringToFront();
	await writing.keyboard.type(" and the second");
	// Longer than a tab takes to see the new worker: it looks every five seconds.
	await writing.waitForTimeout(7_000);
	await waitForBuild(writing, old);
	await expect(text).toHaveText("The first half and the second");

	await writing.getByRole("button", { name: "Close" }).first().click();
	await waitForBuild(writing, next);
	const drafts = (await new ApiClient(run).listMailboxes(run.accountId)).find(
		({ fullPath }) => fullPath === "Drafts",
	);
	await writing.goto(`/mail/${drafts?.mailboxId}`);
	await writing.getByText("(No subject)").click();
	await expect(text).toHaveText("The first half and the second");
	await context.close();
});

test("when the server went back to a version without a service worker, the browser opens the app of that version", async ({
	browser,
}) => {
	const context = await browser.newContext(
		withServiceWorker(run.storageState, origin),
	);
	const page = await context.newPage();
	await page.goto("/mail/inbox");
	await waitForWorker(page);
	await page.reload();
	await expect.poll(() => savedMail(page)).not.toEqual([]);

	version = "first";
	const served = page.waitForResponse(
		(response) =>
			response.request().isNavigationRequest() && !response.fromServiceWorker(),
	);
	await page.goto("/mail/inbox");
	await served;
	await expect(page.getByRole("button", { name: "Compose" })).toBeVisible();
	expect(await savedMail(page)).toEqual([]);
	expect(
		await page.evaluate(
			async () => (await navigator.serviceWorker.getRegistrations()).length,
		),
	).toBe(0);
	await context.close();
});
