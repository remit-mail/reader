/**
 * Issue #921: a message that was sent, delivered and filed put the full-screen
 * fatal page over the app anyway, dozens of times.
 *
 * The app reads the Outbox every few seconds for as long as a message is on its
 * way. A message that is filed ends with its outbox row deleted, so what tells the
 * app that it can stop is a list without that row. A watch on the one row read its
 * 404 as a failure, and asked again until its time was up.
 *
 * The draft is also a path segment, so Back after a send reopens the composer on
 * the id that was just deleted; the second test is that address, and it has to
 * close the surface rather than fail on it.
 */

import type { BrowserContext } from "@playwright/test";
import { ApiClient, waitFor } from "../src/api.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { listServerSubjects } from "../src/imap.js";
import { waitForOutboxStatus } from "../src/outbox.js";
import { expectNoFatalOverlay } from "../src/overlay.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { waitForAcceptedMessage } from "../src/smtp-sink.js";
import { COMPOSE_URL } from "../src/urls.js";

const DESKTOP = { width: 1512, height: 864 };

const OUTBOX_LIST = /\/api\/outbox(?:\?|$)/;

const SEND_REQUEST = /\/api\/outbox\/([^/?]+)\/send(?:\?|$)/;

/** Longer than the five seconds after which the app reads the Outbox again. */
const QUIET_WINDOW_MS = 6_000;

const BODY = "Filed and forgotten, which is the whole point.";

test.describe("A send settled by its outbox row disappearing (#921)", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;

	test.beforeAll(async ({ browser }) => {
		test.setTimeout(180_000);
		run = await provisionIsolatedRun("E2E Send Poll Settles");
		api = new ApiClient(run);

		// With no Sent folder the worker skips the APPEND, and with it the delete
		// this spec is about. Dovecot creates one on first login, so this is a wait
		// on the sync having seen it, not on it existing.
		await waitFor(
			() => api.listMailboxes(run.accountId),
			(boxes) => boxes.some((box) => box.fullPath === "Sent"),
			{ timeoutMs: 90_000, what: "the Sent folder to sync" },
		);

		context = await browser.newContext({
			storageState: run.storageState,
			baseURL: baseUrl,
			viewport: DESKTOP,
		});
	});

	test.afterAll(async () => {
		await context.close();
	});

	test("the app stops asking once the message is filed, and stays standing", async () => {
		test.setTimeout(240_000);

		const page = await context.newPage();
		const subject = `Poll settles ${Date.now()}`;

		let reads = 0;
		let sentOutboxMessageId: string | undefined;
		page.on("request", (request) => {
			const send = SEND_REQUEST.exec(request.url());
			if (request.method() === "POST" && send) sentOutboxMessageId = send[1];
			if (request.method() === "GET" && OUTBOX_LIST.test(request.url())) {
				reads += 1;
			}
		});

		await page.goto("/mail");
		await page.getByRole("button", { name: "Compose", exact: true }).click();

		const body = page.getByTestId("compose-body");
		await expect(body).toBeVisible({ timeout: 30_000 });

		await page.getByPlaceholder("Recipients").fill("ada@remit.test");
		await page.getByPlaceholder("Recipients").press("Enter");
		await page.locator("[data-subject-field]").fill(subject);
		await body.click();
		await page.keyboard.type(BODY);

		const readsBeforeSend = reads;
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(body).toBeHidden({ timeout: 30_000 });

		await expect
			.poll(() => sentOutboxMessageId, { timeout: 30_000 })
			.toBeDefined();
		if (!sentOutboxMessageId) {
			throw new Error("unreachable: the send was matched but not captured");
		}
		await waitForOutboxStatus(api, sentOutboxMessageId, 404);

		// The first read after this one no longer has the message.
		await expectNoFatalOverlay(page, QUIET_WINDOW_MS);
		const readsWhenFiled = reads;
		expect(readsWhenFiled).toBeGreaterThan(readsBeforeSend);

		await expectNoFatalOverlay(page, QUIET_WINDOW_MS);
		expect(reads).toBe(readsWhenFiled);
		await expect(
			page.getByText(/^Message (not|may have been) sent$/),
		).toHaveCount(0);

		// And the absence really was settlement, not a give-up: the message left the
		// process and its copy is on the server.
		await waitForAcceptedMessage(subject);
		const filed = await waitFor(
			() => listServerSubjects(run.imapUser, "Sent"),
			(subjects) => subjects.includes(subject),
			{ timeoutMs: 120_000, what: "the Sent copy to be filed on the server" },
		);
		expect(filed).toContain(subject);
	});

	test("reopening the composer on a sent message closes it instead of failing", async () => {
		test.setTimeout(240_000);

		const subject = `Poll settles reopen ${Date.now()}`;
		const { outboxMessageId } = await api.sendMessage({
			accountId: run.accountId,
			toAddresses: ["ada@remit.test"],
			subject,
			textBody: BODY,
		});

		await waitForOutboxStatus(api, outboxMessageId, 404);

		// The draft is a path segment, so this address is what Back after a send
		// lands on, and what a restored tab reopens.
		const page = await context.newPage();
		await page.goto(`/mail/inbox/compose/${outboxMessageId}`);

		await expect(page).not.toHaveURL(COMPOSE_URL, { timeout: 30_000 });
		await expectNoFatalOverlay(page);
	});
});
