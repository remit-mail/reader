/**
 * One mail account from its first day to its last: added, changed, imported
 * over and removed, all in the app. The end is read in the database, because
 * the API can't show what an account left behind.
 *
 * Another account of the same person stands beside it from start to end, and
 * must not notice any of it.
 */
import { readFileSync } from "node:fs";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { ApiClient, waitFor } from "../src/api.js";
import { rowsHolding } from "../src/database.js";
import {
	imap,
	imapFromStack,
	mintImapUser,
	namedTrashImapLane,
	rejectingSmtpFromStack,
	smtpFromStack,
} from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { expectSameFolders } from "../src/folders.js";
import { choose } from "../src/form-controls.js";
import {
	appendMessages,
	appendRawMessage,
	createServerMailbox,
	listServerFolders,
	waitForServerMailbox,
} from "../src/imap.js";
import {
	connectIsolatedAccount,
	type IsolatedAccount,
	type IsolatedRun,
	mintStoredId,
	provisionIsolatedRun,
} from "../src/provision.js";
import { waitForAcceptedMessage } from "../src/smtp-sink.js";
import { databaseOnly } from "../src/stack.js";
import { centerOf, swipe } from "../src/touch.js";

const STAMP = Date.now();
const SWIPED_SUBJECT = `Swiped away ${STAMP}`;
const LABELLED_SUBJECT = `Kept with a label ${STAMP}`;
const FILED_SUBJECT = `Filed in a folder ${STAMP}`;
const SENT_SUBJECT = `Sent over the new server ${STAMP}`;
const FOLDER = `Receipts ${STAMP}`;
const LABEL_NAME = `Household ${STAMP}`;
const FILTER_NAME = `Turned off ${STAMP}`;
const INVITATION = readFileSync(
	new URL(
		"../fixtures/mime-adversarial/03-calendar-invite.eml",
		import.meta.url,
	),
	"utf8",
);
const INVITATION_SUBJECT = "Adversarial fixture 03 calendar invite + html";

/** An account in the settings: the smallest box with its address and its buttons. */
const accountCard = (page: Page, email: string): Locator =>
	page
		.locator("div")
		.filter({ hasText: email })
		.filter({ has: page.getByRole("button", { name: "Remove account" }) })
		.last();

/** Walks through the wizard, up to the step that shows the first sync. */
const addAccount = async (page: Page, imapUser: string): Promise<void> => {
	const next = page.getByRole("button", { name: "Continue", exact: true });
	await page.goto("/settings/accounts");
	await page.getByRole("button", { name: "Add account" }).click();
	await page.getByRole("button", { name: /^another mail account/i }).click();
	await next.click();
	await page.getByLabel("Email address").fill(imapUser);
	await next.click();
	for (const [server, { host, port }] of [
		[page.getByRole("group", { name: /^IMAP/ }), imapFromStack],
		[page.getByRole("group", { name: /^SMTP/ }), rejectingSmtpFromStack],
	] as const) {
		await server.getByLabel("Host").fill(host);
		await choose(server.getByLabel("Security"), "None (insecure)");
		await server.getByLabel("Port").fill(String(port));
	}
	await next.click();
	await page.getByLabel("Password or app password").fill(imap.password);
	await page.getByRole("button", { name: "Test connection" }).click();
	await page.getByRole("button", { name: "Start syncing" }).click();
};

test.describe("An account from its first day to its last", () => {
	test.describe.configure({ mode: "serial" });

	let run: IsolatedRun;
	let api: ApiClient;
	/** The account that this flow is about, added in the first test. */
	let account: IsolatedAccount;
	/** An account that only the imported file knows, until the import. */
	let imported: IsolatedAccount;
	let context: BrowserContext;
	let page: Page;

	const configOf = async (accountId: string) => {
		const { accounts } = await api.getConfig();
		return accounts.find((one) => one.accountId === accountId);
	};

	const inboxOf = async (accountId: string): Promise<string> => {
		const folders = await waitFor(
			() => api.listMailboxes(accountId),
			(list) => list.some(({ fullPath }) => fullPath === "INBOX"),
			{ what: "the inbox to be found" },
		);
		return folders.find(({ fullPath }) => fullPath === "INBOX")
			?.mailboxId as string;
	};

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Account Lifecycle", [
			{ subject: `Stays here ${STAMP}` },
		]);
		api = new ApiClient(run);
		context = await browser.newContext({
			viewport: { width: 1440, height: 900 },
			storageState: run.storageState,
		});
		page = await context.newPage();
	});

	test.afterAll(() => context?.close());

	test("a new account shows its mail, and a swipe works at once", async ({
		browser,
	}) => {
		const imapUser = mintImapUser();
		await createServerMailbox(imapUser, FOLDER);
		await appendMessages(imapUser, [
			{ subject: SWIPED_SUBJECT },
			{ subject: LABELLED_SUBJECT },
		]);
		await appendMessages(imapUser, [{ subject: FILED_SUBJECT }], FOLDER);
		await appendRawMessage(imapUser, INVITATION);

		const phone = await browser.newContext({
			viewport: { width: 390, height: 844 },
			hasTouch: true,
			isMobile: true,
			storageState: run.storageState,
		});
		const page = await phone.newPage();
		// The mail view goes on with what the wizard last read, so it has to have
		// read that every folder is there.
		const synced = page.waitForResponse(
			async (response) =>
				response.url().endsWith("/sync/status") &&
				(await response.json()).syncPhase === "complete",
		);
		await addAccount(page, imapUser);
		await synced;
		await page.getByRole("button", { name: "Go to inbox" }).click();
		await page.getByRole("button", { name: "Back to mail" }).click();

		const row = page
			.locator("[data-message-row]")
			.filter({ hasText: SWIPED_SUBJECT });
		await expect(row).toBeVisible({ timeout: 30_000 });
		const from = await centerOf(row);
		await swipe(page, from, { x: from.x - 160, y: from.y });
		await expect(row).toHaveCount(0);
		await waitForServerMailbox(
			imapUser,
			"Trash",
			(subjects) => subjects.includes(SWIPED_SUBJECT),
			{ what: "the swiped mail in Trash" },
		);
		await phone.close();

		const added = (await api.getConfig()).accounts.find(
			({ email }) => email === imapUser,
		);
		if (!added) throw new Error("the new account is not in the settings");
		account = {
			accountId: added.accountId,
			imapUser,
			inboxId: await inboxOf(added.accountId),
		};
		await expectSameFolders(api, account);
	});

	test("another mail server or login asks for the password, and saves nothing without it", async () => {
		await page.goto("/settings/accounts");
		const manage = accountCard(page, account.imapUser).getByRole("button", {
			name: "Manage",
		});
		const save = page.getByRole("button", { name: "Save Account" });
		const password = page.getByLabel("Password", { exact: true });
		const before = await configOf(account.accountId);

		// Another server for incoming mail.
		await manage.click();
		await page.locator("#imap-host").fill(namedTrashImapLane.stack.host);
		await page
			.locator("#imap-port")
			.fill(String(namedTrashImapLane.stack.port));
		await save.click();
		await expect(page.getByText(/^Enter the password of/)).toBeVisible();
		await expect(password).toBeFocused();
		expect(await configOf(account.accountId)).toEqual(before);
		await page.getByRole("button", { name: "Cancel" }).click();

		// Another server for sending, which works once it has the password.
		await manage.click();
		await page.locator("#smtp-host").fill(smtpFromStack.host);
		await page.locator("#smtp-port").fill(String(smtpFromStack.port));
		await save.click();
		await expect(page.getByText(/^Enter the password of/)).toBeVisible();
		expect(await configOf(account.accountId)).toEqual(before);
		await password.fill(imap.password);
		await save.click();
		await expect(save).toBeHidden();
		expect(await configOf(account.accountId)).toMatchObject({
			smtpHost: smtpFromStack.host,
			smtpPort: smtpFromStack.port,
		});
		await api.sendMessage({
			accountId: account.accountId,
			toAddresses: ["somebody@remit.test"],
			subject: SENT_SUBJECT,
			textBody: "Over the new server.",
		});
		await waitForAcceptedMessage(SENT_SUBJECT);

		// Another login for sending asks for the password of that login.
		await manage.click();
		await page
			.getByRole("checkbox", { name: "Use different credentials for SMTP" })
			.click();
		await page.getByLabel("SMTP Username").fill("sender@remit.test");
		await page.getByLabel("SMTP Password").fill("one-password");
		await save.click();
		await expect(save).toBeHidden();
		await manage.click();
		await page.getByLabel("SMTP Username").fill("other-sender@remit.test");
		await save.click();
		await expect(
			page.getByText(/^Enter the password of other-sender@remit.test/),
		).toBeVisible();
		await expect(page.getByLabel("SMTP Password")).toBeFocused();
	});

	test("an import over what is there lists every account that needs a password", async () => {
		const archive = (await api.listMailboxes(run.accountId)).find(
			({ fullPath }) => fullPath === "Archive",
		);
		const filter = await api.createFilter(run.accountId, {
			name: FILTER_NAME,
			scope: "Standing",
			literalClauses: [{ field: "Subject", value: "nothing has this" }],
			actionMailboxId: archive?.mailboxId,
		});
		await api.updateFilter(run.accountId, filter.filterId, {
			state: "Disabled",
		});

		// The file is from now, with one account more. After it the filter goes,
		// and the account sends over another server, with its own login.
		const { document } = await api.exportConfig();
		imported = {
			accountId: mintStoredId(),
			imapUser: mintImapUser(),
			inboxId: "",
		};
		const accounts = document.accounts as Array<Record<string, unknown>>;
		const file = {
			...document,
			accounts: [
				...accounts,
				{
					...accounts.find(({ accountId }) => accountId === run.accountId),
					accountId: imported.accountId,
					email: imported.imapUser,
					username: imported.imapUser,
				},
			],
		};
		await appendMessages(imported.imapUser, [
			{ subject: `Of the imported account ${STAMP}` },
		]);
		await api.deleteFilter(run.accountId, filter.filterId);
		await api.updateAccount(account.accountId, {
			smtpHost: rejectingSmtpFromStack.host,
			smtpPort: rejectingSmtpFromStack.port,
			smtpUsername: "",
			password: imap.password,
		});

		await page.goto("/import");
		await page.locator('input[type="file"]').setInputFiles({
			name: "reader-config.json",
			mimeType: "application/json",
			buffer: Buffer.from(JSON.stringify(file)),
		});
		await page.getByRole("button", { name: "Check the file" }).click();
		await expect(
			page.getByRole("heading", { name: "What this file will change" }),
		).toBeVisible();
		// The first import writes, but its answer says that it stopped. The second
		// answer is the server's own.
		await page.route(
			"**/api/config/import",
			async (route) => {
				const response = await route.fetch();
				await route.fulfill({
					response,
					json: {
						...(await response.json()),
						errors: [
							{
								code: "import_write_failed",
								message: "The import stopped.",
								details: { section: "settings" },
							},
						],
					},
				});
			},
			{ times: 1 },
		);
		await page.getByRole("button", { name: /^Import \d+ changes$/ }).click();
		await page.getByRole("button", { name: "Try the import again" }).click();

		const waiting = page
			.getByRole("listitem")
			.filter({ hasText: "credentials needed" });
		await expect(waiting).toHaveCount(2);
		for (const email of [account.imapUser, imported.imapUser]) {
			await waiting
				.filter({ hasText: email })
				.getByRole("button", { name: "Enter password" })
				.click();
			await page.getByLabel("Password or app password").fill(imap.password);
			if (email === account.imapUser)
				await page.getByLabel("Password for sending mail").fill("one-password");
			await page.getByRole("button", { name: "Test and continue" }).click();
			await page.getByRole("button", { name: "Save and continue" }).click();
			await expect(
				page.getByRole("listitem").filter({ hasText: email }),
			).toContainText("ready");
		}
		await page.getByRole("button", { name: "All accounts connected" }).click();
		await page.getByRole("button", { name: "Go to inbox" }).click();

		imported.inboxId = await inboxOf(imported.accountId);
		await expectSameFolders(api, account);
		await expectSameFolders(api, imported);
		expect(await configOf(account.accountId)).toMatchObject({
			connectionState: "authenticated",
			smtpPort: smtpFromStack.port,
		});
		expect(await api.listFilters(run.accountId)).toContainEqual(
			expect.objectContaining({
				name: FILTER_NAME,
				state: "Disabled",
				disabledReason: "UserDisabled",
			}),
		);
	});

	test("a removed account leaves nothing in the database", async () => {
		databaseOnly("what an account left behind is on no public surface");

		const { accountId, imapUser } = account;
		const folders = await api.listMailboxes(accountId);
		const labelled = await api.messageIdForSubject(
			account.inboxId,
			LABELLED_SUBJECT,
		);
		const invited = await api.messageIdForSubject(
			account.inboxId,
			INVITATION_SUBJECT,
		);
		const { labelId } = await api.createLabel(accountId, LABEL_NAME, "Blue");
		await api.applyLabel([labelled], labelId);
		await waitFor(
			() => api.listMessageCalendarSuggestions(invited),
			(suggestions) => suggestions.length > 0,
			{ what: "the invitation to be read" },
		);
		const draft = await api.createDraft({
			accountId,
			toAddresses: ["somebody@remit.test"],
			subject: `Never sent ${STAMP}`,
		});
		await api.appointFolderRole(
			accountId,
			"Archive",
			folders.find(({ fullPath }) => fullPath === FOLDER)?.mailboxId ?? null,
		);
		const mail = await Promise.all(
			folders.map(({ mailboxId }) => api.searchThreads(mailboxId)),
		);
		const ids = [
			accountId,
			draft.outboxMessageId,
			...folders.map(({ mailboxId }) => mailboxId),
			...mail.flat().map(({ messageId }) => messageId),
		];
		const onServer = await listServerFolders(imapUser);
		expect(rowsHolding(ids)).not.toEqual({});

		await page.goto("/settings/accounts");
		await accountCard(page, imapUser)
			.getByRole("button", { name: "Remove account" })
			.click();
		const question = page.getByRole("dialog", {
			name: "Remove this account?",
		});
		await expect(question).toContainText(imapUser);
		await question.getByRole("button", { name: "Remove", exact: true }).click();
		await expect(accountCard(page, imapUser)).toHaveCount(0);

		await expect.poll(() => rowsHolding(ids), { timeout: 30_000 }).toEqual({});

		// Nothing changed on the mail server, nor for the accounts beside it.
		expect(await listServerFolders(imapUser)).toEqual(onServer);
		await expectSameFolders(api, run);
		await expectSameFolders(api, imported);
	});
});

test("an erased mail takes its invitation and its labels along", async () => {
	databaseOnly("what a mail left behind is on no public surface");

	const run = await provisionIsolatedRun("E2E Erased Invitation");
	const api = new ApiClient(run);
	await appendRawMessage(run.imapUser, INVITATION);
	await api.completeSyncRound(run.accountId);
	const messageId = await api.messageIdForSubject(
		run.inboxId,
		INVITATION_SUBJECT,
	);
	const { labelId } = await api.createLabel(run.accountId, LABEL_NAME, "Blue");
	await api.applyLabel([messageId], labelId);
	await waitFor(
		() => api.listMessageCalendarSuggestions(messageId),
		(suggestions) => suggestions.length > 0,
		{ what: "the invitation to be read" },
	);

	await api.deleteMessages([messageId]);
	await waitForServerMailbox(
		run.imapUser,
		"Trash",
		(subjects) => subjects.includes(INVITATION_SUBJECT),
		{ what: "the invitation in Trash" },
	);
	await expectSameFolders(api, run);
	await api.emptyTrash(run.accountId);
	await waitForServerMailbox(
		run.imapUser,
		"Trash",
		(subjects) => subjects.length === 0,
		{ what: "an empty Trash" },
	);

	await expect
		.poll(() => rowsHolding([messageId]), { timeout: 15_000 })
		.toEqual({});
});

test("the stored copy of an import forgets a removed account, also in the rules", async () => {
	databaseOnly("the stored copy of an import is on no public surface");

	const run = await provisionIsolatedRun("E2E Copy Of An Import");
	const api = new ApiClient(run);
	const removed = await connectIsolatedAccount(api, "E2E Removed");
	const folders = await waitFor(
		() => api.listMailboxes(removed.accountId),
		(list) => list.some(({ fullPath }) => fullPath === "Archive"),
		{ what: "the Archive to be found" },
	);
	// A rule of the account that stays files into a folder of the other one.
	await api.createFilter(run.accountId, {
		name: FILTER_NAME,
		scope: "Standing",
		literalClauses: [{ field: "Subject", value: "nothing has this" }],
		actionMailboxId: folders.find(({ fullPath }) => fullPath === "Archive")
			?.mailboxId,
	});
	const { document } = await api.exportConfig();
	const report = await api.importConfig({
		document,
		mode: "apply",
		onExisting: "merge",
	});
	expect(report.errors).toEqual([]);

	expect((await api.deleteAccount(removed.accountId)).ok).toBe(true);
	await expect
		.poll(() => rowsHolding([removed.accountId]), { timeout: 15_000 })
		.toEqual({});
});

test("an import that is sent again after a lost answer still asks for the password", async ({
	browser,
}) => {
	const run = await provisionIsolatedRun("E2E Lost Answer");
	const { document } = await new ApiClient(run).exportConfig();
	const imapUser = mintImapUser();
	const [account] = document.accounts as Array<Record<string, unknown>>;
	const file = {
		...document,
		accounts: [
			account,
			{
				...account,
				accountId: mintStoredId(),
				email: imapUser,
				username: imapUser,
			},
		],
	};
	const page = await browser.newPage({ storageState: run.storageState });
	const check = page.getByRole("button", { name: "Check the file" });
	const apply = page.getByRole("button", { name: /^Import \d+ changes$/ });

	await page.goto("/import");
	await page.locator('input[type="file"]').setInputFiles({
		name: "reader-config.json",
		mimeType: "application/json",
		buffer: Buffer.from(JSON.stringify(file)),
	});
	await check.click();
	await expect(apply).toBeVisible();
	// The server writes the file, and its answer never arrives.
	await page.route(
		"**/api/config/import",
		async (route) => {
			await route.fetch();
			await route.abort();
		},
		{ times: 1 },
	);
	await apply.click();
	await expect(
		page.getByText("The import ended without a report"),
	).toBeVisible();

	// The page says to import the same file again.
	await check.click();
	await apply.click();
	await expect(
		page.getByRole("listitem").filter({ hasText: imapUser }),
	).toContainText("credentials needed");
	await page.close();
});
