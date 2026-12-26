import { ApiClient } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { expectSameFolders } from "../src/folders.js";
import {
	appendMessages,
	appendRawMessage,
	expungeServerMessage,
	listServerSubjects,
	moveServerMessage,
	waitForServerMailbox,
} from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { holdRoute } from "../src/routes.js";
import {
	advanceTo,
	barMove,
	commitButton,
	expectRunFinished,
	pickFolder,
} from "../src/wizard.js";

const STAMP = Date.now();
const FOLDER = `Projects ${STAMP}`;
const GONE = `Just left ${STAMP}`;
const NEXT = `Moved right after ${STAMP}`;

const ERASED = `Erased elsewhere ${STAMP}`;
const NO_MESSAGE_ID = `No Message-ID ${STAMP}`;

/**
 * Issue #1972: the app shows a list that is a little behind the server, so a
 * person can move a mail that another mail program has just taken away.
 */
test.describe("Moving a mail that has just left its folder", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let archiveId: string;

	test.beforeAll(async () => {
		run = await provisionIsolatedRun("E2E Vanished Mail");
		api = new ApiClient(run);
		await api.createSettledMailbox(run.accountId, FOLDER);
		await appendMessages(
			run.imapUser,
			[GONE, NEXT].map((subject) => ({ subject })),
		);
		await api.completeSyncRound(run.accountId);
		archiveId =
			(await api.listMailboxes(run.accountId)).find(
				({ fullPath }) => fullPath === "Archive",
			)?.mailboxId ?? "";
	});

	test("does not hold up the next move, and the mail shows where it went", async ({
		browser,
	}) => {
		test.setTimeout(180_000);
		const id = await api.messageIdForSubject(run.inboxId, GONE);
		const context = await browser.newContext({
			storageState: run.storageState,
		});
		const page = await context.newPage();
		// The app asks for a sync as it opens, and that sync can follow the mail to
		// Archive before the move below. Then the list is not behind any more.
		await holdRoute(page, /\/accounts\/[^/]+\/sync$/, {
			until: page.waitForEvent("close", { timeout: 0 }),
			methods: ["POST"],
		});
		await page.goto(`/mail/${run.inboxId}`);
		const row = (subject: string) =>
			page.locator("[data-message-row]").filter({ hasText: subject });
		await expect(row(GONE)).toBeVisible();
		await moveServerMessage(run.imapUser, "INBOX", "Archive", GONE);

		for (const subject of [GONE, NEXT]) {
			await row(subject).click({ modifiers: ["ControlOrMeta"] });
			await barMove(page).click();
			await advanceTo(page, "Folder");
			await pickFolder(page, FOLDER);
			await commitButton(page, "Move").click();
			await expectRunFinished(page);
		}

		await waitForServerMailbox(
			run.imapUser,
			FOLDER,
			(subjects) => subjects.includes(NEXT),
			{ timeoutMs: 30_000, what: `"${NEXT}" to reach "${FOLDER}"` },
		);
		// The same row, so what Remit knew about the mail is still there.
		expect(await api.messageIdForSubject(archiveId, GONE)).toBe(id);
		expect(await listServerSubjects(run.imapUser, "Archive")).toEqual([GONE]);
		await context.close();
	});
});

/** Issues #1819 and #1761: what the mail server no longer has, Remit drops too. */
test.describe("Mail that another program erased", () => {
	let run: IsolatedRun;
	let api: ApiClient;

	test.beforeAll(async () => {
		run = await provisionIsolatedRun("E2E Erased Mail");
		api = new ApiClient(run);
	});

	test("leaves Remit too", async () => {
		await appendMessages(run.imapUser, [{ subject: ERASED }]);
		await expectSameFolders(api, run);
		await api.messageIdForSubject(run.inboxId, ERASED);

		await expungeServerMessage(run.imapUser, "INBOX", ERASED);

		await expectSameFolders(api, run);
	});

	test("can be deleted in Remit when it has no Message-ID", async ({
		browser,
	}) => {
		await appendRawMessage(
			run.imapUser,
			[
				"From: Sender <sender@example.com>",
				`To: <${run.imapUser}>`,
				`Subject: ${NO_MESSAGE_ID}`,
				`Date: ${new Date().toUTCString()}`,
				"",
				"This mail has no Message-ID.",
				"",
			].join("\r\n"),
		);
		await api.completeSyncRound(run.accountId);
		const context = await browser.newContext({
			storageState: run.storageState,
		});
		const page = await context.newPage();
		await page.goto(`/mail/${run.inboxId}`);
		const row = page
			.locator("[data-message-row]")
			.filter({ hasText: NO_MESSAGE_ID });
		await row.click();
		const mail = page.getByRole("article");
		await expect(mail.getByText("This mail has no Message-ID.")).toBeVisible();
		await expungeServerMessage(run.imapUser, "INBOX", NO_MESSAGE_ID);

		await mail.getByRole("button", { name: "More actions" }).click();
		await page.getByRole("menuitem", { name: "Delete" }).click();

		await expect(row).toHaveCount(0);
		await expectSameFolders(api, run);
		await context.close();
	});
});
