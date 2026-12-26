/**
 * From is changed on a saved draft, and a file is taken off while that change is
 * still being saved. The person leaves before the server has answered. The draft
 * keeps the account that was picked, and the file is gone (reader-ui#280).
 */
import type { BrowserContext, Locator, Page, Request } from "@playwright/test";
import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	connectIsolatedAccount,
	type IsolatedAccount,
	type IsolatedRun,
	provisionIsolatedRun,
} from "../src/provision.js";
import { holdRoute } from "../src/routes.js";
import { COMPOSE_URL } from "../src/urls.js";

const STAMP = Date.now();
const RECIPIENT = "ada@remit.test";

test.describe("A file that goes while From is being saved", () => {
	let run: IsolatedRun;
	let second: IsolatedAccount;
	let api: ApiClient;
	let context: BrowserContext;
	let page: Page;
	let firstDraftsId: string;
	let secondDraftsId: string;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E From First");
		api = new ApiClient(run);
		second = await connectIsolatedAccount(api, "E2E From Second");
		firstDraftsId = await draftsFolderOf(run.accountId);
		secondDraftsId = await draftsFolderOf(second.accountId);
		context = await browser.newContext({ storageState: run.storageState });
	});

	test.beforeEach(async () => {
		page = await context.newPage();
	});

	test.afterEach(() => page.close());

	test.afterAll(() => context?.close());

	const draftsFolderOf = async (accountId: string): Promise<string> => {
		const boxes = await waitFor(
			() => api.listMailboxes(accountId),
			(list) => list.some(({ fullPath }) => fullPath === "Drafts"),
			{ what: "the Drafts folder to sync" },
		);
		return boxes.find(({ fullPath }) => fullPath === "Drafts")?.mailboxId ?? "";
	};

	const row = (subject: string): Locator =>
		page.locator("button").filter({ hasText: subject });

	const file = (): Locator => page.getByTestId("compose-attachment");

	const makeDraft = (subject: string) =>
		api.createDraft({
			accountId: run.accountId,
			toAddresses: [RECIPIENT],
			subject,
			textBody: "Here is the plan.",
		});

	/** A draft that changes accounts gets another id, so it is found by subject. */
	const draftsOf = async (subject: string) => {
		const drafts = await api.listRemovableOutboxMessages();
		return Promise.all(
			drafts
				.filter((draft) => draft.subject === subject)
				.map(({ outboxMessageId }) => api.getOutboxMessage(outboxMessageId)),
		);
	};

	for (const [way, leave] of [
		["another draft is opened", (other: string) => row(other).click()],
		[
			"the composer is closed",
			() => page.getByRole("button", { name: "Close", exact: true }).click(),
		],
	] as const) {
		test(`the draft stays on the account that was picked when ${way}`, async () => {
			const subject = `The plan, ${way} ${STAMP}`;
			const other = `Another draft, ${way} ${STAMP}`;
			await makeDraft(subject);
			await makeDraft(other);
			await page.goto(`/mail/${firstDraftsId}`);
			await row(subject).click();
			await page.waitForURL(COMPOSE_URL);
			await page.getByTestId("compose-attach-input").setInputFiles({
				name: "plan.pdf",
				mimeType: "application/pdf",
				buffer: Buffer.from("%PDF-1.4 the plan"),
			});
			await expect(file()).toHaveAttribute("data-state", "attached");

			let lastSave = 0;
			const noteSave = (request: Request) => {
				if (request.url().includes("/api/outbox/")) lastSave = Date.now();
			};
			page.on("request", noteSave);
			page.on("requestfinished", noteSave);
			let release = (): void => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			await holdRoute(page, "**/api/outbox/*", {
				until: held,
				methods: ["PATCH"],
			});
			const changingFrom = page.waitForRequest(
				(request) =>
					request.method() === "PATCH" &&
					request.postDataJSON().accountId === second.accountId,
			);
			await page.locator("#from-account-selector").click();
			await page
				.getByRole("option", { name: second.imapUser, exact: true })
				.click();
			await changingFrom;
			await file().getByRole("button", { name: "Remove plan.pdf" }).click();
			await leave(other);
			await expect(file()).toHaveCount(0);
			lastSave = Date.now();
			release();

			// An autosave waits two seconds, and the one that undoes From comes last.
			await expect
				.poll(() => Date.now() - lastSave, { timeout: 15_000 })
				.toBeGreaterThan(3_000);
			expect(
				(await draftsOf(subject)).map(({ accountId }) => accountId),
			).toEqual([second.accountId]);
			// Drafts shows the drafts of its own account, so this one moved along.
			await page.goto(`/mail/${secondDraftsId}`);
			await row(subject).click();
			await expect(page.locator("#from-account-selector")).toContainText(
				second.imapUser,
			);
			await expect(file()).toHaveCount(0);
		});
	}
});
