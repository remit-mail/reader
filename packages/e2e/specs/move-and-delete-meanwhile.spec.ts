/**
 * Moving and deleting mail in the app while a second mail program works on the
 * same mail, measured in every folder of the mail server.
 *
 * The app shows a list that is a little behind the server. What a person does on
 * that list may never undo what the other program did, and never erase mail.
 */
import type { BrowserContext, Locator, Page } from "@playwright/test";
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
	barDelete,
	barMove,
	commitButton,
	expectRunFinished,
	pickFolder,
} from "../src/wizard.js";

const STAMP = Date.now();
const FOLDER = `Projects ${STAMP}`;

/** What the list on the screen is read from. */
const THREADS = /\/mailboxes\/[^/]+\/threads/;

test.describe("Moving and deleting while another mail program works", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;
	let page: Page;
	let folderId: string;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Move And Delete Meanwhile");
		api = new ApiClient(run);
		folderId = (await api.createSettledMailbox(run.accountId, FOLDER))
			.mailboxId;
		context = await browser.newContext({ storageState: run.storageState });
	});

	test.beforeEach(async () => {
		page = await context.newPage();
	});

	test.afterEach(() => page.close());
	test.afterAll(() => context?.close());

	const row = (subject: string): Locator =>
		page.locator("[data-message-row]").filter({ hasText: subject });

	const folderIdOf = async (path: string): Promise<string> => {
		const folder = (await api.listMailboxes(run.accountId)).find(
			({ fullPath }) => fullPath === path,
		);
		if (!folder) throw new Error(`no folder ${path}`);
		return folder.mailboxId;
	};

	const receive = async (...subjects: string[]): Promise<void> => {
		await appendMessages(
			run.imapUser,
			subjects.map((subject) => ({ subject })),
		);
		await expectSameFolders(api, run);
		await page.goto(`/mail/${run.inboxId}`);
		for (const subject of subjects) await expect(row(subject)).toBeVisible();
	};

	const select = async (...subjects: string[]): Promise<void> => {
		for (const subject of subjects) {
			await row(subject).click({ modifiers: ["ControlOrMeta"] });
		}
	};

	const serverHolds = async (
		folder: string,
		subjects: string[],
	): Promise<void> => {
		expect((await listServerSubjects(run.imapUser, folder)).sort()).toEqual(
			subjects.sort(),
		);
	};

	test("a mail that has just left its folder does not hold up the next move", async () => {
		const gone = `Just left ${STAMP}`;
		const next = `Moved right after ${STAMP}`;
		await receive(gone, next);
		await moveServerMessage(run.imapUser, "INBOX", "Archive", gone);

		for (const subject of [gone, next]) {
			await select(subject);
			await barMove(page).click();
			await advanceTo(page, "Folder");
			await pickFolder(page, FOLDER);
			await commitButton(page, "Move").click();
			await expectRunFinished(page);
		}

		await waitForServerMailbox(
			run.imapUser,
			FOLDER,
			(subjects) => subjects.includes(next),
			{ timeoutMs: 30_000, what: `"${next}" to reach "${FOLDER}"` },
		);
		await expectSameFolders(api, run);
		await serverHolds("Archive", [gone]);
	});

	test("a delete leaves mail alone that is in Trash already, and takes the rest", async () => {
		const trashedElsewhere = `In Trash already ${STAMP}`;
		const trashedHere = `Deleted here ${STAMP}`;
		await receive(trashedElsewhere, trashedHere);

		// The list on the screen stays as it is, however fast the app reads again.
		const pressed = Promise.withResolvers<void>();
		await holdRoute(page, THREADS, { until: pressed.promise });
		await moveServerMessage(run.imapUser, "INBOX", "Trash", trashedElsewhere);
		await expectSameFolders(api, run);

		await select(trashedElsewhere, trashedHere);
		await barDelete(page).click();
		await commitButton(page, "Delete").click();
		pressed.resolve();

		await waitForServerMailbox(
			run.imapUser,
			"Trash",
			(subjects) => subjects.includes(trashedHere),
			{ what: `"${trashedHere}" to reach Trash` },
		);
		await serverHolds("Trash", [trashedElsewhere, trashedHere]);
		await expect(page.getByText("1 of 2 deleted.")).toBeVisible();
		await expectSameFolders(api, run);
	});

	test("mail that another program erased leaves Remit too", async () => {
		const erased = `Erased elsewhere ${STAMP}`;
		await receive(erased);
		await expungeServerMessage(run.imapUser, "INBOX", erased);
		await expectSameFolders(api, run);
	});

	test("a move takes the mail that is still there, and one goes back by hand", async () => {
		const moved = `Moved here ${STAMP}`;
		const movedBack = `Moved here and back ${STAMP}`;
		const erased = `Erased on the phone ${STAMP}`;
		const movedElsewhere = `Moved elsewhere ${STAMP}`;
		const filedElsewhere = `Filed elsewhere ${STAMP}`;
		await receive(moved, movedBack, erased, movedElsewhere);

		const pressed = Promise.withResolvers<void>();
		await holdRoute(page, THREADS, { until: pressed.promise });
		await api.deleteMessages(
			[await api.messageIdForSubject(run.inboxId, erased)],
			{
				permanent: true,
			},
		);
		await waitForServerMailbox(
			run.imapUser,
			"INBOX",
			(subjects) => !subjects.includes(erased),
			{ what: `"${erased}" to be erased` },
		);
		await expectSameFolders(api, run);

		await select(moved, movedBack, erased);
		await barMove(page).click();
		await advanceTo(page, "Folder");
		await pickFolder(page, FOLDER);
		await commitButton(page, "Move").click();
		await moveServerMessage(run.imapUser, "INBOX", "Archive", movedElsewhere);
		await appendMessages(run.imapUser, [{ subject: filedElsewhere }], FOLDER);
		pressed.resolve();

		await expect(page.getByText("2 of 3 moved.")).toBeVisible();
		await waitForServerMailbox(
			run.imapUser,
			FOLDER,
			(subjects) => subjects.length === 3,
			{ what: `both mails to reach "${FOLDER}"` },
		);
		await expectSameFolders(api, run);
		await serverHolds(FOLDER, [moved, movedBack, filedElsewhere]);
		await serverHolds("Archive", [movedElsewhere]);
		await serverHolds("INBOX", []);

		await page.goto(`/mail/${folderId}`);
		await row(movedBack).click();
		await page.getByRole("button", { name: "Move this message" }).click();
		await pickFolder(page, "Inbox");
		await page.getByRole("button", { name: "Move to Inbox" }).click();
		await waitForServerMailbox(
			run.imapUser,
			"INBOX",
			(subjects) => subjects.includes(movedBack),
			{ what: `"${movedBack}" to come back` },
		);
		await expectSameFolders(api, run);
		await serverHolds(FOLDER, [moved, filedElsewhere]);
	});

	test("mail without a Message-ID that is gone can be deleted in Remit", async () => {
		const erased = `No Message-ID ${STAMP}`;
		await appendRawMessage(
			run.imapUser,
			[
				"From: Sender <sender@example.com>",
				`To: <${run.imapUser}>`,
				`Subject: ${erased}`,
				`Date: ${new Date().toUTCString()}`,
				"",
				"This mail has no Message-ID.",
				"",
			].join("\r\n"),
		);
		await api.completeSyncRound(run.accountId);
		await page.goto(`/mail/${run.inboxId}`);
		await row(erased).click();
		await expect(
			page.getByRole("article").getByText("This mail has no Message-ID."),
		).toBeVisible();
		await expungeServerMessage(run.imapUser, "INBOX", erased);

		await page
			.getByRole("article")
			.getByRole("button", { name: "More actions" })
			.click();
		await page.getByRole("menuitem", { name: "Delete" }).click();
		await expect(row(erased)).toHaveCount(0);
		await expectSameFolders(api, run);
	});

	test("emptying Trash erases the mail that was counted, and nothing else", async () => {
		const rescued = `Taken out of Trash ${STAMP}`;
		const counted = `Erased with Trash ${STAMP}`;
		const late = `In Trash after the question ${STAMP}`;
		const trashId = await folderIdOf("Trash");
		await api.emptyTrash(run.accountId);
		await waitForServerMailbox(
			run.imapUser,
			"Trash",
			(subjects) => subjects.length === 0,
			{ what: "Trash to be empty" },
		);
		await appendMessages(
			run.imapUser,
			[{ subject: rescued }, { subject: counted }],
			"Trash",
		);
		await expectSameFolders(api, run);

		await page.goto(`/mail/${trashId}`);
		await expect(row(counted)).toBeVisible();
		await page.getByRole("button", { name: "Empty Trash" }).click();
		await expect(page.getByText(/2 messages are erased/)).toBeVisible();
		await moveServerMessage(run.imapUser, "Trash", "Archive", rescued);
		await appendMessages(run.imapUser, [{ subject: late }], "Trash");
		await page.getByRole("button", { name: "Empty Trash" }).last().click();

		await waitForServerMailbox(
			run.imapUser,
			"Trash",
			(subjects) => !subjects.includes(counted),
			{ what: `"${counted}" to be erased` },
		);
		await serverHolds("Trash", [late]);
		expect(await listServerSubjects(run.imapUser, "Archive")).toContain(
			rescued,
		);
		await expectSameFolders(api, run);
	});

	test("a move leaves mail alone that was filed elsewhere meanwhile", async () => {
		const filed = `Filed elsewhere before the move ${STAMP}`;
		await receive(filed);

		const pressed = Promise.withResolvers<void>();
		await holdRoute(page, THREADS, { until: pressed.promise });
		await moveServerMessage(run.imapUser, "INBOX", "Archive", filed);
		await expectSameFolders(api, run);

		await select(filed);
		await barMove(page).click();
		await advanceTo(page, "Folder");
		await pickFolder(page, FOLDER);
		const answered = page.waitForResponse(/\/messages\/move$/);
		await commitButton(page, "Move").click();
		expect(await (await answered).json()).toMatchObject({ successCount: 0 });
		pressed.resolve();

		await expectSameFolders(api, run);
		expect(await listServerSubjects(run.imapUser, "Archive")).toContain(filed);
	});
});
