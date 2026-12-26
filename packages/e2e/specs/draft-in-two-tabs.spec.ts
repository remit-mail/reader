/**
 * One draft that is open in two tabs.
 *
 * A tab keeps the text it couldn't save. The other tab can have changed the
 * draft since, so the older text must not take the place of the newer one, not
 * when the draft is opened again and not when it is closed, left with Back or
 * thrown away. What goes out is one mail, with the text that was picked.
 */
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { expectSameFolders } from "../src/folders.js";
import { readMimeShapeOfRaw } from "../src/imap.js";
import { waitForOutboxStatus } from "../src/outbox.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { holdRoute } from "../src/routes.js";
import {
	countAcceptedMessages,
	waitForAcceptedMessage,
} from "../src/smtp-sink.js";
import { COMPOSE_URL } from "../src/urls.js";

const STAMP = Date.now();
const RECIPIENT = "ada@remit.test";
const DRAFT = "**/api/outbox/*";

test.describe("One draft in two tabs", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;
	let draftsId: string;
	let first: Page;
	let second: Page;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Draft In Two Tabs");
		api = new ApiClient(run);
		const boxes = await waitFor(
			() => api.listMailboxes(run.accountId),
			(list) => list.some(({ fullPath }) => fullPath === "Drafts"),
			{ what: "the Drafts folder to sync" },
		);
		draftsId =
			boxes.find(({ fullPath }) => fullPath === "Drafts")?.mailboxId ?? "";
		context = await browser.newContext({ storageState: run.storageState });
	});

	test.beforeEach(async () => {
		first = await context.newPage();
		second = await context.newPage();
	});

	test.afterEach(async () => {
		await first.close();
		await second.close();
	});

	test.afterAll(() => context?.close());

	const row = (page: Page, subject: string): Locator =>
		page.locator("button").filter({ hasText: subject });

	const plainText = (page: Page): Locator =>
		page.getByTestId("compose-body-plain");

	const saved = (page: Page): Locator =>
		page.getByText("Draft saved", { exact: true });

	const otherText = (page: Page): Locator =>
		page.getByTestId("compose-other-text");

	const send = (page: Page): Promise<void> =>
		page.getByRole("button", { name: "Send", exact: true }).click();

	const makeDraft = async (subject: string): Promise<string> => {
		const { outboxMessageId } = await api.createDraft({
			accountId: run.accountId,
			toAddresses: [RECIPIENT],
			subject,
			textBody: "What it said first.",
		});
		return outboxMessageId;
	};

	const openFromDrafts = async (page: Page, subject: string) => {
		await page.goto(`/mail/${draftsId}`);
		await row(page, subject).click();
		await page.waitForURL(COMPOSE_URL);
	};

	/** In the same page: the text that wasn't saved is only there. */
	const openAgain = async (page: Page, subject: string) => {
		await page.getByRole("button", { name: "Close", exact: true }).click();
		await page
			.getByRole("navigation", { name: "Mailboxes", exact: true })
			.getByRole("link", { name: "Drafts" })
			.click();
		await row(page, subject).click();
	};

	const textInRemit = async (draftId: string): Promise<string> =>
		(await api.getOutboxMessage(draftId)).textBody ?? "";

	const draftSubjects = async (): Promise<string[]> =>
		(await api.listRemovableOutboxMessages()).map(({ subject }) => subject);

	/** The text of the one mail that arrived, once its draft is gone. */
	const arrivedOnce = async (subject: string, draftId: string) => {
		const { raw } = await waitForAcceptedMessage(subject);
		await waitForOutboxStatus(api, draftId, 404);
		expect(await countAcceptedMessages(subject)).toBe(1);
		const { parts } = await readMimeShapeOfRaw(raw);
		return parts.find(({ contentType }) => contentType === "text/plain")
			?.content;
	};

	test("both texts are there, the picked one goes out once and no draft comes back", async () => {
		const subject = `Two texts ${STAMP}`;
		await first.goto("/mail");
		await first.getByRole("button", { name: "Compose", exact: true }).click();
		await first.getByPlaceholder("Recipients").fill(RECIPIENT);
		await first.getByPlaceholder("Recipients").press("Enter");
		await first.locator("[data-subject-field]").fill(subject);
		await first.getByTestId("compose-body").click();
		await first.keyboard.type("Shall we meet?");
		await expect(saved(first)).toBeVisible();
		const draftId = new URL(first.url()).pathname.split("/").pop() ?? "";

		await first.route(DRAFT, (route) =>
			route.request().method() === "PATCH" ? route.abort() : route.continue(),
		);
		await first.keyboard.type(" On Monday.");
		await expect(first.getByText("Save failed", { exact: true })).toBeVisible();

		await openFromDrafts(second, subject);
		const secondBody = second.getByTestId("compose-body");
		await expect(secondBody).toContainText("Shall we meet?");
		await secondBody.click();
		await second.keyboard.press("ControlOrMeta+End");
		await second.keyboard.type(" On Friday.");
		await expect(saved(second)).toBeVisible();

		await first.unroute(DRAFT);
		await openAgain(first, subject);
		await expect(first.getByTestId("compose-body")).toContainText("On Friday.");
		await expect(otherText(first)).toContainText(
			"What you typed here isn't in it.",
		);
		expect(await textInRemit(draftId)).toContain("On Friday.");

		await otherText(first)
			.getByRole("button", { name: "Show other text" })
			.click();
		await expect(
			first.getByRole("region", { name: "Other text" }),
		).toContainText("On Monday.");
		await first.getByRole("button", { name: "Use this text" }).click();
		await expect(first.getByTestId("compose-body")).toContainText("On Monday.");
		await send(first);
		await expect(first.getByTestId("compose-body")).toBeHidden();

		const text = await arrivedOnce(subject, draftId);
		expect(text).toContain("Shall we meet? On Monday.");
		expect(text).not.toContain("Friday");

		// The other tab still has the draft open, and doesn't know that it is sent.
		await secondBody.click();
		await second.keyboard.press("ControlOrMeta+End");
		await second.keyboard.type(" Or later.");
		await expect(second.getByTestId("compose-draft-gone")).toBeVisible();
		await expect(secondBody).toContainText("On Friday. Or later.");
		expect(await draftSubjects()).toEqual([]);
		expect(await countAcceptedMessages(subject)).toBe(1);
		await expectSameFolders(api, run);
	});

	for (const [way, leave] of [
		[
			"closed",
			(page: Page) =>
				page.getByRole("button", { name: "Close", exact: true }).click(),
		],
		["left with Back", (page: Page) => page.goBack()],
	] as const) {
		test(`older text that is ${way} does not replace the newer one`, async () => {
			const subject = `Older text ${way} ${STAMP}`;
			const draftId = await makeDraft(subject);
			await openFromDrafts(first, subject);
			await openFromDrafts(second, subject);
			await expect(plainText(first)).toHaveValue("What it said first.");
			await plainText(second).fill("The newer text.");
			await expect(saved(second)).toBeVisible();

			await plainText(first).fill("The older text.");
			await leave(first);
			// Soft, so a run that is red here still says what became of the text.
			await expect.soft(first.getByText("Couldn't save draft")).toBeVisible();
			expect(await textInRemit(draftId)).toBe("The newer text.");

			await row(first, subject).click();
			await expect(plainText(first)).toHaveValue("The newer text.");
			await otherText(first)
				.getByRole("button", { name: "Show other text" })
				.click();
			await expect(
				first.getByRole("region", { name: "Other text" }),
			).toContainText("The older text.");
			await first.getByRole("button", { name: "Delete this text" }).click();
			await first.getByRole("button", { name: "Delete it" }).click();
			await send(first);
			await expect(plainText(first)).toBeHidden();

			expect(await arrivedOnce(subject, draftId)).toContain("The newer text.");
			expect(await draftSubjects()).toEqual([]);
		});
	}

	test("a draft thrown away in one tab stays away, and the other tab keeps its text", async () => {
		const subject = `Thrown away ${STAMP}`;
		const draftId = await makeDraft(subject);
		await openFromDrafts(first, subject);
		await openFromDrafts(second, subject);
		await expect(plainText(first)).toHaveValue("What it said first.");
		await plainText(second).fill("The newer text.");
		await expect(saved(second)).toBeVisible();

		await first.getByRole("button", { name: "Discard", exact: true }).click();
		await expect(plainText(first)).toBeHidden();
		await waitForOutboxStatus(api, draftId, 404);

		await plainText(second).fill("The newer text, and more.");
		await expect(second.getByTestId("compose-draft-gone")).toBeVisible();
		await expect(plainText(second)).toHaveValue("The newer text, and more.");
		expect(await draftSubjects()).toEqual([]);
	});

	test("a draft that is opened while another one is being sent keeps its text", async () => {
		const sentSubject = `Sent slowly ${STAMP}`;
		const openedSubject = `Opened meanwhile ${STAMP}`;
		const sentId = await makeDraft(sentSubject);
		const openedId = await makeDraft(openedSubject);
		let release = (): void => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await holdRoute(first, DRAFT, { until: held, methods: ["PATCH"] });

		await openFromDrafts(first, sentSubject);
		await expect(plainText(first)).toHaveValue("What it said first.");
		await plainText(first).fill("This one goes out.");
		const saving = first.waitForRequest(
			(request) => request.method() === "PATCH",
		);
		await send(first);
		await saving;
		await row(first, openedSubject).click();
		await expect(first.locator("[data-subject-field]")).toHaveValue(
			openedSubject,
		);
		release();

		expect(await arrivedOnce(sentSubject, sentId)).toContain(
			"This one goes out.",
		);
		await expect(plainText(first)).toHaveValue("What it said first.");
		expect(await textInRemit(openedId)).toBe("What it said first.");
		expect(await countAcceptedMessages(openedSubject)).toBe(0);
		await api.deleteOutboxMessage(openedId);
	});

	test("a double press on Delete takes one draft", async () => {
		const subjects = ["one", "two"].map((name) => `Drafts ${name} ${STAMP}`);
		for (const subject of subjects) await makeDraft(subject);
		await first.goto(`/mail/${draftsId}`);
		const rows = row(first, "Drafts ").filter({ hasText: String(STAMP) });
		await expect(rows).toHaveCount(2);

		const deleted: string[] = [];
		first.on("request", (request) => {
			if (request.method() === "DELETE") deleted.push(request.url());
		});
		await rows.first().hover();
		await rows.first().getByTitle("Delete draft").hover();
		await first.mouse.down({ clickCount: 1 });
		await first.mouse.up({ clickCount: 1 });
		await expect(rows).toHaveCount(1);
		const settled = await draftSubjects();
		await first.mouse.down({ clickCount: 2 });
		await first.mouse.up({ clickCount: 2 });

		// The list has asked for everything it had to by the time it is read again.
		await first.reload();
		await expect(rows).toHaveCount(1);
		expect(await draftSubjects()).toEqual(settled);
		expect(settled).toHaveLength(1);
		expect(deleted).toHaveLength(1);
		await expectSameFolders(api, run);
	});
});
