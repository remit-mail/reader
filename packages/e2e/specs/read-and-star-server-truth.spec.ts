/**
 * Read and star, on and off, measured on the mail server.
 *
 * `starred.spec.ts` asks whether a star shows in the app. This asks whether it
 * reached the server, for mail that a second mail program had already read and
 * starred, and for a folder that refuses the change.
 */
import type { BrowserContext, Locator, Page, Response } from "@playwright/test";
import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { expectSameFolders } from "../src/folders.js";
import {
	appendMessages,
	serverFlagsForSubject,
	setServerMailboxOwnerRights,
} from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";

const STAMP = Date.now();
const HANDLED_SUBJECT = `Read and starred elsewhere ${STAMP}`;
const NEW_SUBJECT = `Not read yet ${STAMP}`;
const LOCKED_FOLDER = `Look only ${STAMP}`;
const LOCKED_SUBJECT = `Nobody may change this ${STAMP}`;

/** Mail whose own changes the server has to take before the refused one. */
const AHEAD = Array.from({ length: 40 }, (_, i) => `Ahead ${i} ${STAMP}`);

/** Every right but the two that change a flag: `s` for read, `w` for the rest. */
const RIGHTS_WITHOUT_FLAGS = "lrtipekxa";

test.describe("Read and star on the mail server", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;
	let page: Page;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Read And Star");
		api = new ApiClient(run);
		context = await browser.newContext({ storageState: run.storageState });
		page = await context.newPage();
	});

	test.afterAll(() => context?.close());

	const row = (subject: string): Locator =>
		page.locator("[data-message-row]").filter({ hasText: subject });

	const open = async (mailboxId: string, subject: string): Promise<Locator> => {
		await page.goto(`/mail/${mailboxId}`);
		await row(subject).click();
		const article = page.getByRole("article");
		await expect(article.getByRole("heading", { name: subject })).toBeVisible();
		return article;
	};

	const flagsAnswer = (): Promise<Response> =>
		page.waitForResponse((response) =>
			/\/messages\/.*flags$/.test(response.url()),
		);

	const waitForServerFlags = async (
		subject: string,
		flags: string[],
	): Promise<void> => {
		await expect
			.poll(
				async () =>
					(await serverFlagsForSubject(run.imapUser, "INBOX", subject))
						.filter((flag) => flag === "\\Seen" || flag === "\\Flagged")
						.sort(),
				{ timeout: 30_000 },
			)
			.toEqual(flags);
	};

	test("mail that came in read and starred loses both, and gets both back", async () => {
		await appendMessages(run.imapUser, [
			{ subject: HANDLED_SUBJECT, flags: ["\\Seen", "\\Flagged"] },
			{ subject: NEW_SUBJECT },
		]);
		await expectSameFolders(api, run);

		const article = await open(run.inboxId, HANDLED_SUBJECT);
		await article.getByRole("button", { name: "Remove star" }).click();
		await expect(
			article.getByRole("button", { name: "Add star" }),
		).toBeVisible();
		await waitForServerFlags(HANDLED_SUBJECT, ["\\Seen"]);

		const answered = flagsAnswer();
		await article.getByRole("button", { name: "More actions" }).click();
		await page.getByRole("menuitem", { name: "Mark as unread" }).click();
		await answered;
		await page.goto(`/mail/${run.inboxId}`);
		await waitForServerFlags(HANDLED_SUBJECT, []);
		await expectSameFolders(api, run);

		// Opening a mail reads it.
		await open(run.inboxId, HANDLED_SUBJECT);
		await waitForServerFlags(HANDLED_SUBJECT, ["\\Seen"]);
		await article.getByRole("button", { name: "Add star" }).click();
		await waitForServerFlags(HANDLED_SUBJECT, ["\\Flagged", "\\Seen"]);
		await waitForServerFlags(NEW_SUBJECT, []);
		await expectSameFolders(api, run);
	});

	test("an open mail that is marked unread stays unread", async () => {
		const subject = `Marked unread while open ${STAMP}`;
		await appendMessages(run.imapUser, [{ subject, flags: ["\\Seen"] }]);
		await expectSameFolders(api, run);

		await page.clock.install();
		const article = await open(run.inboxId, subject);
		const answered = flagsAnswer();
		await article.getByRole("button", { name: "More actions" }).click();
		await page.getByRole("menuitem", { name: "Mark as unread" }).click();
		await answered;
		const changes: unknown[] = [];
		page.on("request", (request) => {
			if (/\/messages\/.*flags$/.test(request.url())) {
				changes.push(request.postDataJSON());
			}
		});
		await page.clock.runFor(10_000);
		expect(changes).toEqual([]);
		await waitForServerFlags(subject, []);
	});

	test("a star that the mail server refuses is not kept", async () => {
		const { mailboxId } = await api.createSettledMailbox(
			run.accountId,
			LOCKED_FOLDER,
		);
		await appendMessages(
			run.imapUser,
			[{ subject: LOCKED_SUBJECT, flags: ["\\Seen"] }],
			LOCKED_FOLDER,
		);
		await appendMessages(
			run.imapUser,
			AHEAD.map((subject) => ({ subject })),
		);
		await expectSameFolders(api, run);
		await setServerMailboxOwnerRights(
			run.imapUser,
			LOCKED_FOLDER,
			RIGHTS_WITHOUT_FLAGS,
		);

		await page.clock.install();
		const article = await open(mailboxId, LOCKED_SUBJECT);

		// The app reads the conversation again right after the change. A refusal that
		// comes before that puts the star back by luck, so the server is kept busy
		// until the app has read the star.
		const ahead = (await api.searchThreads(run.inboxId)).filter(({ subject }) =>
			AHEAD.includes(subject ?? ""),
		);
		await Promise.all(
			ahead.map(({ messageId }) =>
				api.updateMessageFlags(messageId, { isStarred: true }),
			),
		);
		const answered = flagsAnswer();
		const readAgain = answered.then(() =>
			page.waitForResponse(/\/threads\/[^/]+\/messages/),
		);
		await article.getByRole("button", { name: "Add star" }).click();
		expect(await (await answered).json()).toMatchObject({ isStarred: true });
		expect(await (await readAgain).json()).toMatchObject({
			items: [{ hasStars: true }],
		});

		await waitFor(
			() => api.listThreads(mailboxId),
			(mail) => mail.every(({ hasStars }) => !hasStars),
			{ what: "the refused star to go back" },
		);
		// The server says so just after it put the star back, and the app asks by the
		// clock.
		await waitFor(
			() => api.getSyncStatus(run.accountId),
			({ lastChangeUndoneAt }) => lastChangeUndoneAt !== undefined,
			{ what: "the server to say that it put a change back" },
		);
		await page.clock.fastForward(60_000);
		await expect(
			article.getByRole("button", { name: "Add star" }),
			"the star goes back on the screen without a reload",
		).toBeVisible();
		await expectSameFolders(api, run);
		await open(mailboxId, LOCKED_SUBJECT);
		await expect(
			article.getByRole("button", { name: "Add star" }),
		).toBeVisible();
	});
});
