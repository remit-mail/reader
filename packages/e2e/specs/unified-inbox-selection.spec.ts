/**
 * Selection in the unified inbox (#203).
 *
 * The list spans accounts and renders its own rows, a different surface from the
 * mailbox list's virtualizer. These assert its selection behaves exactly as the
 * mailbox's does: the header carries the count and the verbs from the first
 * ticked row, and its Delete acts on the selection.
 *
 * Driven at the tablet width the bug was reported on (800×1106): still a
 * single-pane layout (< 1024px), and wide enough (≥ 640px) that the row's
 * leading selection toggle is laid out and tappable — so selection is entered
 * with a tap on it, not a long press.
 * Scratch messages, tagged per run, are appended and deleted through the UI so
 * the shared serial inbox other specs count exactly is left as it was.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../src/fixtures.js";
import { appendMessages, waitForServerMailbox } from "../src/imap.js";
import { UNIFIED_INBOX_THREAD_URL } from "../src/urls.js";
import {
	barDelete,
	commitButton,
	dismissRun,
	wizardStep,
} from "../src/wizard.js";

const TABLET = { width: 800, height: 1106 };
const DESKTOP = { width: 1512, height: 864 };
test.use({ viewport: TABLET });

const inboxRow = (page: Page, subject: string): Locator =>
	page.locator("[data-message-row]").filter({ hasText: subject });

/**
 * The row's leading selection toggle — a `role="button"` labelled "Select
 * message" / "Deselect message" (`ui/message-row.tsx`). Tapping it enters
 * selection mode and toggles the row.
 */
const rowToggle = (row: Locator): Locator =>
	row.getByRole("button", { name: /^(Select|Deselect) message$/ });

/** The bar's count line, which is up only while rows are ticked. Located by
 *  its own hook: the bar also holds the search field, whose own live region
 *  would otherwise answer to `role="status"` first. */
const selectionStatus = (page: Page): Locator =>
	page.locator("[data-selection-count]");

test.describe("Unified inbox selection (#203)", () => {
	const tag = `unifiedsel${Date.now()}`;
	const subjects = [
		`Unified selection alpha ${tag}`,
		`Unified selection beta ${tag}`,
	];

	test.beforeEach(async ({ page, run, api }) => {
		await appendMessages(
			run.imapUser,
			subjects.map((subject) => ({ subject })),
		);
		await api.triggerSync(run.accountId);

		await page.goto("/mail");
		await expect(async () => {
			await page.reload();
			for (const subject of subjects) {
				await expect(inboxRow(page, subject)).toBeVisible({ timeout: 5_000 });
			}
		}).toPass({ timeout: 60_000 });
	});

	test.afterEach(async ({ api, run }) => {
		// Remove any scratch message the test did not delete, restoring the inbox
		// the rest of the serial suite counts exactly. The wait is on Dovecot,
		// including for the rows the test itself deleted: a delete is answered off
		// the read model and pushed to IMAP behind it, and a later spec's sync
		// re-derives the inbox from the server.
		const leftover = await api.searchMatchingMessageIds(run.inboxId, tag);
		if (leftover.length > 0) await api.deleteMessages(leftover);
		await waitForServerMailbox(
			run.imapUser,
			"INBOX",
			(subjects) => !subjects.some((subject) => subject.includes(tag)),
			{ what: `the ${tag} fixtures to leave the inbox` },
		);
	});

	test("selecting in the unified inbox raises the action bar and Delete acts on the selection", async ({
		page,
		run,
		api,
	}) => {
		await rowToggle(inboxRow(page, subjects[0])).click();
		// The bar takes the header's place from the first ticked row.
		await expect(rowToggle(inboxRow(page, subjects[0]))).toHaveAccessibleName(
			"Deselect message",
		);
		await expect(selectionStatus(page)).toBeVisible();
		await expect(selectionStatus(page)).toHaveText("1 message selected");

		await rowToggle(inboxRow(page, subjects[1])).click();
		// The action bar exists at all — the whole of #203.
		await expect(selectionStatus(page)).toHaveText("2 messages selected");
		await expect(page).not.toHaveURL(UNIFIED_INBOX_THREAD_URL);

		// Delete opens the wizard, the same surface every other verb opens, and
		// names what it covers before it commits (#477 1.4).
		await barDelete(page).click();
		await expect(wizardStep(page)).toHaveText(/^Step 1 of 2 · Apply to$/, {
			timeout: 20_000,
		});
		await expect(page.getByText("These 2 messages")).toBeVisible();
		await commitButton(page, "Delete").click();
		await expect(page.getByText("Deleted 2")).toBeVisible({ timeout: 30_000 });
		await dismissRun(page);

		// The list stays up — no message opens — and the selected rows
		// leave it.
		await expect(page).not.toHaveURL(UNIFIED_INBOX_THREAD_URL);
		await expect(selectionStatus(page)).toBeHidden();
		await expect(inboxRow(page, subjects[0])).toBeHidden();
		await expect(inboxRow(page, subjects[1])).toBeHidden();

		// The backend agrees the two scratch messages are gone, not just the UI.
		await expect(async () => {
			const remaining = await api.searchMatchingMessageIds(run.inboxId, tag);
			expect(remaining).toHaveLength(0);
		}).toPass({ timeout: 30_000 });
	});
});

/**
 * A committed search does not stop the rows from being selectable.
 *
 * `MailListHeader` shows a read-only results panel while a query is being typed.
 * Once the query is committed to `?q=` the body is the list's own rows again,
 * narrowed by the query, the same as the mailbox list.
 *
 * Driven at desktop width, where the search field lives in the app top bar
 * rather than the list header's own magnifier.
 */
test.describe("Unified inbox selection under a committed search (#527)", () => {
	test.use({ viewport: DESKTOP });

	const tag = `unifiedsearchsel${Date.now()}`;
	const subjects = [
		`Unified search selection alpha ${tag}`,
		`Unified search selection beta ${tag}`,
	];
	// A third row that matches the query but stays unticked, so selecting the
	// other two lands on "2 messages selected" rather than "All N loaded
	// selected" — ticking every loaded row is a real, distinct state the bar
	// reports differently (`SelectionTopBar`'s `selectAll.checked`), and this
	// test is asserting the plain count, not that state.
	const untickedSubject = `Unified search selection gamma ${tag}`;

	test.beforeEach(async ({ run, api }) => {
		await appendMessages(
			run.imapUser,
			[...subjects, untickedSubject].map((subject) => ({ subject })),
		);
		await api.triggerSync(run.accountId);
	});

	test.afterEach(async ({ api, run }) => {
		const leftover = await api.searchMatchingMessageIds(run.inboxId, tag);
		if (leftover.length > 0) await api.deleteMessages(leftover);
		await waitForServerMailbox(
			run.imapUser,
			"INBOX",
			(subjects) => !subjects.some((subject) => subject.includes(tag)),
			{ what: `the ${tag} fixtures to leave the inbox` },
		);
	});

	test("ticking rows under a committed search still raises the action bar", async ({
		page,
	}) => {
		await page.goto("/mail");
		await expect(async () => {
			await page.reload();
			for (const subject of [...subjects, untickedSubject]) {
				await expect(inboxRow(page, subject)).toBeVisible({ timeout: 5_000 });
			}
		}).toPass({ timeout: 60_000 });

		const field = page.getByRole("textbox", { name: "Search mail" });
		await field.fill(tag);
		await page.waitForURL(new RegExp(`[?&]q=${tag}`));

		await expect(inboxRow(page, subjects[0])).toBeVisible();
		await expect(inboxRow(page, subjects[1])).toBeVisible();
		await expect(inboxRow(page, untickedSubject)).toBeVisible();

		await rowToggle(inboxRow(page, subjects[0])).click();
		await expect(selectionStatus(page)).toHaveText("1 message selected");

		await rowToggle(inboxRow(page, subjects[1])).click();
		await expect(selectionStatus(page)).toHaveText("2 messages selected");
	});
});

/**
 * A committed search holds Spam out the same way the read-only panel does
 * (#527).
 *
 * The unified inbox is the one global-scope search: its widened query reaches
 * every folder, Spam included. A search that matches only Spam mail shows
 * nothing inline and offers "Go to Spam".
 */
test.describe("Unified inbox search holds Spam out (#527)", () => {
	test.use({ viewport: DESKTOP });

	test("a committed search does not surface Spam rows inline", async ({
		page,
		run,
	}) => {
		await page.goto("/mail");
		await expect(async () => {
			await page.reload();
			await expect(inboxRow(page, run.seededSubjects[0])).toBeVisible({
				timeout: 5_000,
			});
		}).toPass({ timeout: 60_000 });

		const field = page.getByRole("textbox", { name: "Search mail" });
		await field.fill("verify your account");
		await page.waitForURL(/[?&]q=/);

		// Offered instead of inlined, with a way back to it — the widened search
		// takes a moment to come back with the Junk match.
		await expect(page.getByText(/from Spam/)).toBeVisible({ timeout: 20_000 });
		await expect(
			page.getByRole("button", { name: "Go to Spam" }),
		).toBeVisible();

		// Held out of the body, never rendered inline as an ordinary row.
		await expect(inboxRow(page, run.spamSubject)).toHaveCount(0);
	});
});

/**
 * A search hit from another folder opens (#635).
 *
 * The list is the inbox mail of every account; a search from it reaches every
 * other folder too. The row carries its thread, so it opens by the same route
 * every other row does; `detail-routes.spec.ts` loads one cold.
 *
 * The fixture is the starred message filed in Sent, seeded pre-onboarding: mail
 * outside INBOX that the widened search reaches and the unsearched list cannot.
 */
test.describe("Unified inbox opens a search hit from another folder (#635)", () => {
	test.use({ viewport: DESKTOP });

	test("a row found outside the inbox opens in the reading pane", async ({
		api,
		page,
		run,
	}) => {
		const subject = run.starredElsewhereSubject;

		// Asserted first: nothing in the listing the pane resolves against answers
		// to this message, so opening it can only work on what the row carries.
		const unified = await api.listAllThreads();
		expect(unified.map((thread) => thread.subject)).not.toContain(subject);

		await page.goto("/mail");
		await expect(async () => {
			await page.reload();
			await expect(inboxRow(page, run.seededSubjects[0])).toBeVisible({
				timeout: 5_000,
			});
		}).toPass({ timeout: 60_000 });

		const field = page.getByRole("textbox", { name: "Search mail" });
		await field.fill("Filed");
		await page.waitForURL(/[?&]q=Filed/);

		const hit = inboxRow(page, subject);
		await expect(hit).toBeVisible({ timeout: 30_000 });
		await expect(page.getByText("Select a thread to read")).toBeVisible();

		await hit.click();

		// The address names the thread, which is what makes a row from another
		// folder openable at all — its folder comes from the thread's own data.
		await page.waitForURL(UNIFIED_INBOX_THREAD_URL);

		const article = page.getByRole("article").first();
		await expect(article).toBeVisible({ timeout: 20_000 });
		await expect(article.locator(".animate-pulse")).toHaveCount(0, {
			timeout: 20_000,
		});
		await expect(
			article.getByRole("heading", { name: subject, exact: true }),
		).toBeVisible({ timeout: 20_000 });
		await expect(article).toContainText("Starred, and not in the inbox.");
		await expect(page.getByText("Select a thread to read")).toHaveCount(0);
	});
});

/**
 * A token-only search that matches nothing says what it looked for (#527).
 *
 * A facet-only query (`from:`, `is:unread`, …) has no free text, so an empty
 * state that reads only the free text would call the whole inbox empty.
 */
test.describe("Unified inbox token-only search with no matches (#527)", () => {
	test.use({ viewport: DESKTOP });

	test("names the search, not an empty inbox", async ({ page, run }) => {
		await page.goto("/mail");
		await expect(async () => {
			await page.reload();
			await expect(inboxRow(page, run.seededSubjects[0])).toBeVisible({
				timeout: 5_000,
			});
		}).toPass({ timeout: 60_000 });

		const field = page.getByRole("textbox", { name: "Search mail" });
		await field.fill("from:nobody-e2e-nomatch@remit.test");
		await page.waitForURL(/[?&]q=/);

		await expect(
			page.getByText(
				"No mail from nobody-e2e-nomatch@remit.test in Unified inbox",
			),
		).toBeVisible({ timeout: 20_000 });
	});
});
