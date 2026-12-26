/**
 * Long conversations and searches, with a count of what the app asks for.
 *
 * A page that asks for everything twice looks the same as one that asks once, so
 * the numbers stand here. They come from a run on `main`. A change that asks for
 * more has to raise them in plain sight.
 */
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { ApiClient } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { expectSameFolders } from "../src/folders.js";
import {
	appendMessages,
	listServerSubjects,
	type Message,
	serverFlagsForSubject,
	waitForServerMailbox,
} from "../src/imap.js";
import {
	connectIsolatedAccount,
	type IsolatedAccount,
	type IsolatedRun,
	provisionIsolatedRun,
} from "../src/provision.js";
import { countRequests } from "../src/requests.js";
import { holdRoute } from "../src/routes.js";
import { pickFolder } from "../src/wizard.js";

const STAMP = Date.now();
const FOLDER = `Projects ${STAMP}`;

/** How many mails of a conversation the server gives at a time. */
const ONE_PAGE = 100;
const LONGER = 130;

const MINUTE = 60_000;

/** The address of one mail, with its sender, its text and its files. */
const ONE_MAIL = /\/api\/messages\/[a-z0-9]{25}$/;

/** The address of the rows in the unified inbox, without the one that counts. */
const LIST = /\/api\/threads\?(?!.*results=false)/;

/** The part of the app that draws a list. It is loaded as a file of its own. */
const LIST_VIEW = "**/assets/CollectionPane-*.js";

/** A conversation of `length` mails, the newest a minute old. The first is unread. */
const conversation = (subject: string, length: number): Message[] => {
	const id = (turn: number) =>
		`<${subject.replace(/\W+/g, "-")}-${turn}@remit.test>`;
	return Array.from({ length }, (_, index) => ({
		subject: index === 0 ? subject : `Re: ${subject}`,
		from: `Correspondent ${index + 1} <correspondent-${index + 1}@remit.test>`,
		body: `This is mail ${index + 1} of the conversation.`,
		messageIdHeader: id(index),
		date: new Date(STAMP - (length - index) * MINUTE),
		flags: index === 0 ? [] : ["\\Seen"],
		...(index > 0 && { inReplyTo: id(index - 1), references: [id(0)] }),
	}));
};

const count = (subjects: string[], subject: string): number =>
	subjects.filter((seen) => seen.endsWith(subject)).length;

/**
 * The highest number of requests for each address in one step, without the
 * regular question whether there is new mail.
 */
const HIGHEST = {
	openTheApp: {
		"GET /auth/get-session": 1,
		"GET /auth/token": 1,
		"GET /config": 1,
		"GET /me/quarantine": 1,
		"GET /outbox": 1,
		"GET /sidebar": 1,
		"GET /system/update": 1,
		"GET /threads": 1,
		"GET /threads (count)": 1,
	},
	// The conversation is read once to show it and once after it was marked read.
	openAnUnreadMail: {
		"GET /messages/{id}": 1,
		"GET /sidebar": 1,
		"GET /threads": 1,
		"GET /threads (count)": 1,
		"GET /threads/{id}/messages": 2,
		"POST /messages/flags": 1,
	},
	comeBackToNewMailInTwoAccounts: {
		"GET /sidebar": 1,
		"GET /threads": 1,
		"GET /threads (count)": 1,
		"GET /threads/{id}/messages": 1,
	},
	search: {
		"GET /mailboxes/{id}/threads/search": 1,
		"GET /mailboxes/{id}/threads/search (count)": 1,
	},
	// The address is the sender of the mail that is next in the list.
	moveAConversation: {
		"GET /addresses/search": 1,
		"GET /mailboxes/{id}/threads": 1,
		"GET /sidebar": 1,
		"GET /threads (count)": 1,
		"POST /messages/move": 1,
	},
};

test.describe("Long conversations, searches and the count of requests", () => {
	const LONG = `Roof repairs ${STAMP}`;
	const UNREAD = `Not read yet ${STAMP}`;
	const OLD = `Harbour permit ${STAMP}`;

	let run: IsolatedRun;
	let second: IsolatedAccount;
	let api: ApiClient;
	let context: BrowserContext;
	let page: Page;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Long Conversations", [
			{
				subject: OLD,
				date: new Date(STAMP - 2 * ONE_PAGE * MINUTE),
				flags: ["\\Seen"],
			},
			...conversation(LONG, ONE_PAGE),
			{ subject: UNREAD },
		]);
		api = new ApiClient(run);
		second = await connectIsolatedAccount(api, "E2E Second Account");
		await api.createSettledMailbox(run.accountId, FOLDER);
		await expectSameFolders(api, run);
		await expectSameFolders(api, second);
		context = await browser.newContext({ storageState: run.storageState });
	});

	test.beforeEach(async () => {
		page = await context.newPage();
	});

	test.afterEach(() => page.close());
	test.afterAll(() => context?.close());

	const row = (subject: string): Locator =>
		page.locator("[data-message-row]").filter({ hasText: subject });

	const folderLink = (path: string): Locator =>
		page.getByLabel("Sidebar").locator(`a[href="/mail/${path}"]`);

	/**
	 * The unread number beside the unified inbox. It is asked for last, together
	 * with the sidebar, and moves only with the answer, so a step ends here.
	 */
	const expectUnread = (unread: number): Promise<void> =>
		expect(folderLink("inbox")).toHaveText(`Unified inbox${unread}`);

	/** Off the list: a row under the pointer has its mail read ahead. */
	const restPointer = (): Promise<void> => page.mouse.move(0, 0);

	const moveOpenConversation = async (): Promise<void> => {
		await page.getByRole("button", { name: "Move to mailbox" }).click();
		await pickFolder(page, FOLDER);
		await page.getByRole("button", { name: `Move to ${FOLDER}` }).click();
	};

	test("the app asks once for what it shows, also when two accounts have new mail", async () => {
		const requests = countRequests(page);
		await page.clock.install();

		// The app reads ahead what it is about to show. When it draws the page or the
		// mail before that answer is in, it reads it a second time (reader-ui#347). So
		// the answer comes first here, for the list and for the mail.
		const listAnswered = page
			.waitForResponse(LIST)
			.then((response) => response.finished());
		await holdRoute(page, LIST_VIEW, { until: listAnswered });
		await requests.during("opening the app", HIGHEST.openTheApp, async () => {
			await page.goto("/mail");
			await expect(row(UNREAD)).toBeVisible();
			await expectUnread(2);
		});

		await requests.during(
			"opening an unread mail",
			HIGHEST.openAnUnreadMail,
			async () => {
				const readAhead = page.waitForResponse(ONE_MAIL);
				await row(UNREAD).hover();
				await (await readAhead).finished();
				await row(UNREAD).click();
				await restPointer();
				await expect(
					page.getByRole("article").getByText(`Body of ${UNREAD}.`),
				).toBeVisible();
				await expectUnread(1);
			},
		);
		await expect
			.poll(() => serverFlagsForSubject(run.imapUser, "INBOX", UNREAD))
			.toContain("\\Seen");

		const newInFirst = `New in the first account ${STAMP}`;
		const newInSecond = `New in the second account ${STAMP}`;
		await appendMessages(run.imapUser, [{ subject: newInFirst }]);
		await appendMessages(second.imapUser, [{ subject: newInSecond }]);
		await expectSameFolders(api, run);
		await expectSameFolders(api, second);

		// The second account answers a moment after the first, as in real use: the
		// sign of new mail is on the screen by then.
		const firstAnswered = Promise.withResolvers<void>();
		await holdRoute(page, `**/accounts/${second.accountId}/sync/status`, {
			until: firstAnswered.promise,
		});
		await requests.during(
			"coming back to new mail in two accounts",
			HIGHEST.comeBackToNewMailInTwoAccounts,
			async () => {
				await page.clock.fastForward(MINUTE);
				await expect(
					page.getByRole("button", { name: /^Refresh all.*new mail$/ }),
				).toBeVisible();
				firstAnswered.resolve();
				await expect(row(newInFirst)).toBeVisible();
				await expect(row(newInSecond)).toBeVisible();
				await expectUnread(3);
				await expect(folderLink(run.inboxId)).toHaveText("Inbox2");
				await expect(folderLink(second.inboxId)).toHaveText("Inbox1");
			},
		);
		await expectSameFolders(api, run);
		await expectSameFolders(api, second);
	});

	test("a search finds a mail that is far down the list, and moves it", async () => {
		const requests = countRequests(page);
		await page.goto(`/mail/${run.inboxId}`);
		await expect(row(LONG).first()).toBeVisible();
		await expect(row(OLD)).toHaveCount(0);

		await requests.during("searching", HIGHEST.search, async () => {
			await page.getByLabel("Search mail").fill("harbour permit");
			await expect(row(OLD)).toBeVisible();
			await expect(row(LONG)).toHaveCount(0);
		});

		await row(OLD).click();
		await expect(
			page.getByRole("article").getByText(`Body of ${OLD}.`),
		).toBeVisible();
		await moveOpenConversation();
		await waitForServerMailbox(
			run.imapUser,
			FOLDER,
			(subjects) => subjects.includes(OLD),
			{ what: "the mail from the search to move" },
		);
		await expectSameFolders(api, run);
	});

	test("a conversation of a hundred mails opens on its newest and moves as a whole", async () => {
		const requests = countRequests(page);
		await page.goto(`/mail/${run.inboxId}`);
		await row(LONG).first().click();
		const article = page.getByRole("article");
		await expect(article.getByText(`${ONE_PAGE} messages`)).toBeVisible();
		await expect(
			article.getByText(`This is mail ${ONE_PAGE} of the conversation.`),
		).toBeVisible();

		const unreadBefore = Number(
			(await folderLink("inbox").innerText()).replace(/\D/g, ""),
		);
		await requests.during(
			"moving a conversation",
			HIGHEST.moveAConversation,
			async () => {
				await moveOpenConversation();
				await restPointer();
				await expect(row(LONG)).toHaveCount(0);
				await expectUnread(unreadBefore - 1);
			},
		);
		await waitForServerMailbox(
			run.imapUser,
			FOLDER,
			(subjects) => count(subjects, LONG) === ONE_PAGE,
			{ what: "every mail of the conversation to move" },
		);
		expect(count(await listServerSubjects(run.imapUser, "INBOX"), LONG)).toBe(
			0,
		);
		await expectSameFolders(api, run);
	});

	/** Longer than a page, open on the screen with its count. */
	const receiveLongerConversation = async (subject: string): Promise<void> => {
		await appendMessages(run.imapUser, conversation(subject, LONGER));
		await expectSameFolders(api, run);
		await page.goto(`/mail/${run.inboxId}`);
		await row(subject).first().click();
		await expect(
			page.getByRole("article").getByText(/^\d+\+? messages$/),
		).toBeVisible();
	};

	test("a conversation of more than a hundred mails opens on its newest", async () => {
		await receiveLongerConversation(`Garden fence ${STAMP}`);
		await expect(
			page
				.getByRole("article")
				.getByText(`This is mail ${LONGER} of the conversation.`),
		).toBeVisible();
	});

	test("a conversation of more than a hundred mails moves as a whole", async () => {
		const subject = `Street party ${STAMP}`;
		await receiveLongerConversation(subject);
		await moveOpenConversation();
		await expect
			.poll(
				async () =>
					count(await listServerSubjects(run.imapUser, FOLDER), subject),
				{ message: "mails of the conversation that moved", timeout: 20_000 },
			)
			.toBe(LONGER);
		await expectSameFolders(api, run);
	});

	test("a list that is slow to arrive is asked for once", async () => {
		const requests = countRequests(page);
		// A list that is drawn before its request is on its way drops that request in
		// the browser, where nobody can count it.
		await holdRoute(page, LIST_VIEW, { until: page.waitForRequest(LIST) });
		const onScreen = Promise.withResolvers<void>();
		await holdRoute(page, LIST, { until: onScreen.promise });
		await requests.during(
			"opening the app while its list is slow to arrive",
			HIGHEST.openTheApp,
			async () => {
				await page.goto("/mail");
				await expect(
					page.getByRole("status", { name: "Loading messages" }),
				).toBeVisible();
				onScreen.resolve();
				await expect(row(UNREAD)).toBeVisible();
			},
		);
	});

	test("a mail that is slow to arrive is asked for once", async () => {
		const subject = `Slow to arrive ${STAMP}`;
		await appendMessages(run.imapUser, [{ subject, flags: ["\\Seen"] }]);
		await expectSameFolders(api, run);
		const requests = countRequests(page);
		await page.goto("/mail");
		await expect(row(subject)).toBeVisible();

		const article = page.getByRole("article");
		const onScreen = Promise.withResolvers<void>();
		await holdRoute(page, ONE_MAIL, { until: onScreen.promise });
		await requests.during(
			"opening a mail that is slow to arrive",
			{ "GET /messages/{id}": 1, "GET /threads/{id}/messages": 1 },
			async () => {
				await row(subject).click();
				await restPointer();
				await expect(article.getByText("1 message")).toBeVisible();
				onScreen.resolve();
				await expect(article.getByText(`Body of ${subject}.`)).toBeVisible();
			},
		);
	});

	for (const [device, width] of [
		["desktop", 1280],
		["phone", 390],
	] as const) {
		test(`a search in Drafts finds a draft that was written in Remit, on a ${device}`, async () => {
			const matching = `Harbour party ${device} ${STAMP}`;
			const other = `Shopping list ${device} ${STAMP}`;
			for (const subject of [matching, other]) {
				await api.createDraft({
					accountId: run.accountId,
					toAddresses: ["guest@remit.test"],
					subject,
				});
			}
			const drafts = (await api.listMailboxes(run.accountId)).find(
				({ fullPath }) => fullPath === "Drafts",
			);
			if (!drafts) throw new Error("the account has no Drafts");

			await page.setViewportSize({ width, height: 844 });
			await page.goto(`/mail/${drafts.mailboxId}`);
			await expect(page.getByText(matching)).toBeVisible();
			await expect(page.getByText(other)).toBeVisible();

			if (device === "phone") {
				await page.getByRole("button", { name: "Search", exact: true }).click();
			}
			await page.getByLabel("Search mail").fill("harbour party");
			await expect(page.getByText(other)).toBeHidden();
			await expect(page.getByText(matching)).toBeVisible();
		});
	}
});
