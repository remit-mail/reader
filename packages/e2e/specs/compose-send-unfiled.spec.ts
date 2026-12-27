/**
 * Issue #824: a message the recipient received and the sender could reach in no
 * view. Filing the copy in Sent is the last hop of a send, and an account with
 * no Sent folder has nowhere to put it — so the outbox row settles at `unfiled`
 * and stays listed, saying what happened, instead of being deleted the way a
 * filed send's row is.
 *
 * The account's Sent folder is removed through the app, which is the whole of
 * what the worker resolves. Dovecot re-materialises its own `Sent` on the next
 * login — the e2e fixture declares it `auto = subscribe` — so the folder that
 * went missing is the account's, and the server still has one for this spec to
 * read back and find empty.
 *
 * The other way to make the APPEND impossible is to appoint a folder and delete
 * it off the server: what that produces is an APPEND the server refuses, which
 * is retried to the redrive budget a visibility timeout apart, so the row would
 * settle minutes later. Nothing here is refused; the account simply has no
 * folder, which is what #824 delivered mail into.
 *
 * The folder made behind the app's back marks the opening sync: once it is
 * listed, that sync has enumerated the folders. Deleting Sent before then would
 * not hold, because the sync's own login makes Dovecot recreate it.
 *
 * Its own throwaway user, which is also what makes the folder expendable.
 */

import type { BrowserContext } from "@playwright/test";
import { ApiClient, type Mailbox, waitFor } from "../src/api.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import {
	createServerMailbox,
	listServerMailboxes,
	listServerSubjects,
} from "../src/imap.js";
import {
	outboxReason,
	outboxRow,
	waitForSettledOutboxRow,
} from "../src/outbox.js";
import { expectNoFatalOverlay } from "../src/overlay.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import {
	countAcceptedMessages,
	waitForAcceptedMessage,
} from "../src/smtp-sink.js";

const DESKTOP = { width: 1512, height: 864 };

const SEND_REQUEST = /\/api\/outbox\/([^/?]+)\/send(?:\?|$)/;

/** Longer than the five seconds after which the app reads the Outbox again. */
const QUIET_WINDOW_MS = 6_000;

const SENT_FOLDER = "Sent";

/** The server's own sentence, which the app shows word for word. */
const REASON =
	"This message was sent, but remit found no Sent folder in this account for the copy. Choose one in Settings for your next messages.";

const BODY = "Delivered to a recipient, and filed in no folder of mine.";

/**
 * Every leaf name the Sent role is resolved by when nobody appointed a folder
 * (`ROLE_NAME_HINTS` in data-ports/folder-role.ts). The spec is about an account
 * with no Sent folder, and a folder named like one is a Sent folder as far as
 * the worker is concerned.
 */
const SENT_LEAF_NAMES = new Set([
	"sent",
	"sent items",
	"sent messages",
	"sent mail",
]);

const couldHoldTheSentRole = (mailbox: Mailbox): boolean =>
	(mailbox.specialUse ?? []).some(
		(designation) => designation.toLowerCase() === "\\sent",
	) ||
	SENT_LEAF_NAMES.has(
		(mailbox.fullPath.split("/").pop() ?? "").toLowerCase().trim(),
	);

/**
 * A folder's row is dropped by the worker that confirms the IMAP delete, and
 * the account's mailbox list stops reporting it the moment the delete is
 * accepted — so the list cannot say whether the row is gone. Role resolution
 * reads the row, so this asks for the row.
 */
const mailboxRowStatus = async (
	api: ApiClient,
	accountId: string,
	mailboxId: string,
): Promise<number> => {
	const response = await api.request(
		"GET",
		`/accounts/${accountId}/mailboxes/${mailboxId}`,
	);
	await response.text();
	return response.status;
};

test.describe("A send with no Sent folder to file into (#824)", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;

	test.beforeAll(async ({ browser }) => {
		test.setTimeout(180_000);
		run = await provisionIsolatedRun("E2E Send Unfiled");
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

	test("the message goes out and its row stays, saying it was not filed", async () => {
		test.setTimeout(300_000);

		const stamp = Date.now();
		const subject = `Sent but unfiled ${stamp}`;
		const syncMarker = `INBOX/Sync marker ${stamp}`;

		// Made behind the app's back, so its arrival in the account is the boot's
		// folder sync finishing — the one that would put a deleted Sent back.
		await createServerMailbox(run.imapUser, syncMarker);

		const page = await context.newPage();

		let outboxMessageId: string | undefined;
		page.on("request", (request) => {
			const send = SEND_REQUEST.exec(request.url());
			if (request.method() === "POST" && send) outboxMessageId = send[1];
		});

		await page.goto("/mail");
		await expect(
			page.getByRole("button", { name: "Compose", exact: true }),
		).toBeVisible({ timeout: 60_000 });
		await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) => list.some((box) => box.fullPath === syncMarker),
			{
				timeoutMs: 120_000,
				what: "the folder list the app re-derives when it boots",
			},
		);
		await api.waitForSyncIdle(
			run.accountId,
			"every boot sync round to settle before the folder goes",
		);

		const mailboxes = await api.listMailboxes(run.accountId);
		const sent = mailboxes.find((box) => box.fullPath === SENT_FOLDER);
		if (!sent) throw new Error(`the account has no ${SENT_FOLDER} folder`);

		const deleted = await api.deleteMailbox(run.accountId, sent.mailboxId, {
			permanent: true,
		});
		expect(deleted.status).toBe(204);
		await waitFor(
			() => mailboxRowStatus(api, run.accountId, sent.mailboxId),
			(status) => status === 404,
			{ timeoutMs: 90_000, what: "the Sent folder to leave the account" },
		);
		await api.waitForSyncIdle(
			run.accountId,
			"any sync round to settle after the folder went",
		);

		// The role falls back to the server's flag and then to a conventional
		// name, so "no Sent folder" is a claim about every folder the account has.
		const left = await api.listMailboxes(run.accountId);
		expect(left.filter(couldHoldTheSentRole)).toEqual([]);

		await page.getByRole("button", { name: "Compose", exact: true }).click();

		const body = page.getByTestId("compose-body");
		await expect(body).toBeVisible({ timeout: 30_000 });

		await page.getByPlaceholder("Recipients").fill("ada@remit.test");
		await page.getByPlaceholder("Recipients").press("Enter");
		await page.locator("[data-subject-field]").fill(subject);
		await body.click();
		await page.keyboard.type(BODY);

		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(body).toBeHidden({ timeout: 30_000 });

		await expect.poll(() => outboxMessageId, { timeout: 30_000 }).toBeDefined();
		if (!outboxMessageId) {
			throw new Error("unreachable: the send was matched but not captured");
		}

		// `sent` is a status the row holds for well under a second on its way
		// through; `unfiled` is where the filing stops, and it is what the user is
		// left with.
		const settled = await waitForSettledOutboxRow(
			api,
			outboxMessageId,
			"unfiled",
		);
		expect(settled.lastError).toBe(REASON);

		// The message did go out, so no notice says that it wasn't.
		await expectNoFatalOverlay(page, QUIET_WINDOW_MS);
		await expect(
			page.getByText(/^Message (not|may have been) sent$/),
		).toHaveCount(0);

		// The recipient's half: the message left the process. Counted under this
		// run's own subject, because the sink is shared and never emptied.
		await waitForAcceptedMessage(subject);
		expect(await countAcceptedMessages(subject)).toBe(1);

		// Read off Dovecot behind the settled row, which is where the filing
		// stopped: no copy in the folder the server keeps making, and none
		// anywhere else either.
		expect(await listServerSubjects(run.imapUser, SENT_FOLDER)).not.toContain(
			subject,
		);
		const everythingOnTheServer: string[] = [];
		for (const path of await listServerMailboxes(run.imapUser)) {
			everythingOnTheServer.push(
				...(await listServerSubjects(run.imapUser, path)),
			);
		}
		expect(everythingOnTheServer).not.toContain(subject);

		// The outbox row is the only copy of a delivered message, so it is listed.
		// The opened message says which folder is missing and how to give the
		// account one, and offers nothing that sends it a second time.
		await page.goto("/mail/outbox");
		const row = outboxRow(page, subject);
		await expect(row).toContainText("Sent, not filed", { timeout: 30_000 });
		await row.click();
		await expect(outboxReason(page, REASON)).toBeVisible();
		await expect(page.getByRole("button", { name: "Delete" })).toBeVisible();
		await expect(
			page.getByRole("button", { name: /^(Send again|Edit as draft)$/ }),
		).toHaveCount(0);
		await expectNoFatalOverlay(page);
	});
});
