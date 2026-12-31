/**
 * What a caller has to show before the API answers. If it stops asking, every
 * other guarantee in this suite is decoration.
 */
import type { Page } from "@playwright/test";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { imageStackOnly } from "../src/stack.js";

const browserFetch = (
	page: Page,
	path: string,
	init?: { method: string; headers: Record<string, string>; body: string },
): Promise<number> =>
	page.evaluate(async ([url, options]) => (await fetch(url, options)).status, [
		path,
		init,
	] as const);

test("a browser with only the session cookie reads and writes, and a page elsewhere can't write with it", async ({
	page,
	context,
}) => {
	// Only the check of a document: nothing is written.
	const write = {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ mode: "validate", document: {} }),
	};
	await page.goto("/");

	expect(await browserFetch(page, "/api/config")).toBe(200);
	expect(await browserFetch(page, "/api/config/import", write)).toBe(200);

	const session = await page.evaluate(async () => {
		const response = await fetch("/api/session");
		return {
			body: await response.json(),
			partition: response.headers.get("x-remit-partition"),
		};
	});
	expect(session.partition).toBeTruthy();
	expect(session.body.partitionKey).toBe(session.partition);
	expect(session.body.expiresAt).toBeGreaterThan(Date.now());

	const cookies = await context.cookies(baseUrl);
	const fromElsewhere = await fetch(`${baseUrl}/api/config/import`, {
		...write,
		headers: {
			...write.headers,
			cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
			origin: "https://elsewhere.example",
		},
	});
	expect(fromElsewhere.status).toBe(403);

	await context.clearCookies();
	expect(await browserFetch(page, "/api/config")).toBe(401);
	expect(await browserFetch(page, "/api/session")).toBe(401);
});

test.describe("the edge", () => {
	imageStackOnly("only the packaged edge compresses");

	// The browser keeps no copy of these, so each one comes whole.
	test("compresses the answers with mail", async ({ page }) => {
		await page.goto("/");
		const headers = await page.evaluate(async () => {
			const { headers } = await fetch("/api/threads?order=desc");
			return ["content-encoding", "cache-control"].map((name) =>
				headers.get(name),
			);
		});
		expect(headers).toEqual([
			expect.stringMatching(/^(zstd|gzip)$/),
			"no-store",
		]);
	});
});

test.describe("the build", () => {
	imageStackOnly("only an image has its commit put into the server");

	// An open tab takes itself for old when the two differ.
	test("is the same for the server and for the app it comes with", async ({
		page,
	}) => {
		await page.goto("/");
		const [server, app] = await page.evaluate(async () => {
			const response = await fetch("/api/config");
			const { build } = (
				window as unknown as { __REMIT_CONFIG__: { build: { commit: string } } }
			).__REMIT_CONFIG__;
			return [response.headers.get("x-remit-build"), build.commit];
		});
		expect(server).toBe(app);
	});
});

test.describe("the API", () => {
	test("rejects an unauthenticated business request", async ({ run }) => {
		const response = await fetch(
			`${baseUrl}/api/mailboxes/${run.inboxId}/threads`,
		);
		expect(response.status).toBe(401);
	});

	test("rejects a forged bearer token", async ({ run }) => {
		const response = await fetch(
			`${baseUrl}/api/mailboxes/${run.inboxId}/threads`,
			{ headers: { authorization: "Bearer not-a-real-token" } },
		);
		expect(response.status).toBe(401);
	});

	// Asserting the status alone would not distinguish an authorised read from a
	// rejected one: this endpoint answers 200 with an empty list for any mailbox
	// id, including one the caller cannot see. The run's own mail has to come
	// back for the token to have done anything.
	test("accepts the token the session exchange issued", async ({
		api,
		run,
	}) => {
		const subjects = async () => {
			const response = await api.request(
				"GET",
				`/mailboxes/${run.inboxId}/threads`,
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				items?: { subject?: string }[];
			};
			return (body.items ?? []).map((item) => item.subject);
		};
		// The first sync may still be busy.
		await expect
			.poll(subjects, { timeout: 30_000 })
			.toEqual(expect.arrayContaining(run.seededSubjects));
	});

	// The same read against a mailbox this caller does not own must not return
	// another tenant's mail. An unknown id answers with an empty list, which is
	// the same shape as "no access" — either way there is nothing in it.
	test("returns nothing for a mailbox the caller does not own", async ({
		api,
	}) => {
		const response = await api.request(
			"GET",
			"/mailboxes/0000000000000000000000000/threads",
		);
		expect([200, 403, 404]).toContain(response.status);
		if (response.status !== 200) return;

		const body = (await response.json()) as { items?: unknown[] };
		expect(body.items ?? []).toHaveLength(0);
	});
});
