/**
 * Mobile selection bar (issues #210, #480).
 *
 * The list header is the selection surface: ticking a row replaces the mailbox
 * title with the count and the verbs, in place, at the top of the pane. This
 * spec drives that surface end to end against the real backend — a delete
 * through the bar actually removes the rows, a move actually files them — and
 * restores the shared inbox's baseline count that the serial suite depends on.
 */
import type { Locator, Page } from "@playwright/test";
import { waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { appendMessages } from "../src/imap.js";
import { deleteSettledMatches } from "../src/sweep.js";
import { MAILBOX_THREAD_URL } from "../src/urls.js";
import {
	advanceTo,
	commitButton,
	dismissRun,
	pickFolder,
	wizardStep,
} from "../src/wizard.js";

const MOBILE = { width: 390, height: 844 };
test.use({ viewport: MOBILE });

const rows = (page: Page): Locator => page.locator("[data-message-row]");

/**
 * A long press with real pointer events, the same input the row's 500ms timer
 * listens for (Chromium dispatches PointerEvents for mouse input).
 */
const longPress = async (page: Page, row: Locator): Promise<void> => {
	const box = await row.boundingBox();
	if (!box) throw new Error("row has no bounding box to long-press");
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.waitForTimeout(650);
	await page.mouse.up();
};

/** In selection mode a row's leading slot is a "Select/Deselect message" button. */
const rowToggle = (row: Locator): Locator =>
	row.getByRole("button", { name: /^(Select|Deselect) message$/ });

/** The selection bar, identified by its stable data hook. */
const selectionBar = (page: Page): Locator =>
	page.locator("[data-selection-bar]");

const cancelSelectionButton = (page: Page): Locator =>
	page.getByRole("button", { name: "Cancel selection" });

const deleteButton = (page: Page): Locator =>
	page.getByRole("button", { name: "Move selected messages to Trash" });

const moveButton = (page: Page): Locator =>
	page.getByRole("button", { name: "Move selected messages", exact: true });

/** The bar's count line, which is up only while rows are ticked. Located by
 *  its own hook: the bar also holds the search field, whose own live region
 *  would otherwise answer to `role="status"` first. */
const selectionStatus = (page: Page): Locator =>
	page.locator("[data-selection-count]");

const gotoInbox = async (page: Page, mailboxId: string): Promise<void> => {
	await page.goto(`/mail/${mailboxId}`);
	await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
};

/** Select the two given rows. */
const selectTwo = async (page: Page, a: Locator, b: Locator): Promise<void> => {
	await longPress(page, a);
	await rowToggle(b).click();
	await expect(selectionStatus(page)).toBeVisible();
	await expect(selectionStatus(page)).toHaveText("2 messages selected");
};

test.describe("Mobile selection bar", () => {
	test.beforeEach(async ({ page, run }) => {
		await gotoInbox(page, run.inboxId);
		await expect(rows(page)).toHaveCount(run.seededSubjects.length, {
			timeout: 30_000,
		});
	});

	test("the bar takes the title's place from the first ticked row", async ({
		page,
	}) => {
		await longPress(page, rows(page).first());
		await expect(rowToggle(rows(page).first())).toHaveAccessibleName(
			"Deselect message",
		);
		await expect(selectionStatus(page)).toBeVisible();
		await expect(selectionStatus(page)).toHaveText("1 message selected");
		// Row one is the count and the verbs; select-all takes a row of its own.
		await expect(deleteButton(page)).toBeVisible();
		await expect(
			selectionBar(page).getByRole("checkbox", { name: "Select all" }),
		).toBeVisible();

		await rowToggle(rows(page).nth(1)).click();
		await expect(selectionStatus(page)).toHaveText("2 messages selected");
	});

	test("the back arrow leaves selection", async ({ page }) => {
		await selectTwo(page, rows(page).first(), rows(page).nth(1));

		await cancelSelectionButton(page).click();

		await expect(selectionStatus(page)).toBeHidden();
		await expect(rowToggle(rows(page).first())).toBeHidden();
	});

	test("a second delete through the bar commits like the first", async ({
		page,
		run,
		api,
	}) => {
		// Scratch messages, not the globally seeded set: the serial suite asserts
		// the inbox holds exactly `seededSubjects`, so this appends its own, deletes
		// them through the bar, and the count check restores the baseline.
		//
		// Two walks, not one: everything a walk answers belongs to that walk, and a
		// single-commit test cannot see a guard that survives the wizard closing —
		// it shows up as a Delete on the second selection that does nothing at all.
		const tag = `bar-delete ${Date.now()}`;
		const subjects = [`${tag} A`, `${tag} B`, `${tag} C`, `${tag} D`];
		await appendMessages(
			run.imapUser,
			subjects.map((subject) => ({ subject })),
		);
		await api.triggerSync(run.accountId);

		const withExtra = run.seededSubjects.length + subjects.length;
		await expect(async () => {
			await page.reload();
			await expect(rows(page)).toHaveCount(withExtra, { timeout: 5_000 });
		}).toPass({ timeout: 60_000 });

		const row = (subject: string) =>
			page.locator("[data-message-row]").filter({ hasText: subject });

		const deleteThrough = async (a: string, b: string) => {
			await selectTwo(page, row(a), row(b));
			// Delete opens the wizard, and the run screen is the signal it landed.
			await deleteButton(page).click();
			await expect(wizardStep(page)).toHaveText(/^Step 1 of 2 · Apply to$/, {
				timeout: 20_000,
			});
			await commitButton(page, "Delete").click();
			await expect(page.getByText("Deleted 2")).toBeVisible({
				timeout: 30_000,
			});
			await dismissRun(page);
			// The Undo banner covers the selection bar on a phone until it is answered.
			await page.getByRole("button", { name: "Dismiss information" }).click();
			await expect(selectionStatus(page)).toBeHidden();
		};

		await deleteThrough(subjects[0], subjects[1]);
		await expect(rows(page)).toHaveCount(run.seededSubjects.length + 2, {
			timeout: 30_000,
		});
		await deleteThrough(subjects[2], subjects[3]);

		// Single-pane mobile stays on the list — the delete must not open a
		// neighbour (#202).
		await expect(page).not.toHaveURL(MAILBOX_THREAD_URL);
		await expect(rows(page)).toHaveCount(run.seededSubjects.length, {
			timeout: 30_000,
		});
		for (const subject of subjects) {
			await expect(page.getByText(subject, { exact: true })).toBeHidden();
		}
	});

	test("Move via the bar files the messages and clears the selection", async ({
		page,
		run,
		api,
	}) => {
		const tag = `bar-move ${Date.now()}`;
		const subjects = [`${tag} A`, `${tag} B`];
		await appendMessages(
			run.imapUser,
			subjects.map((subject) => ({ subject })),
		);
		await api.triggerSync(run.accountId);

		const withExtra = run.seededSubjects.length + subjects.length;
		await expect(async () => {
			await page.reload();
			await expect(rows(page)).toHaveCount(withExtra, { timeout: 5_000 });
		}).toPass({ timeout: 60_000 });

		const first = page
			.locator("[data-message-row]")
			.filter({ hasText: subjects[0] });
		const second = page
			.locator("[data-message-row]")
			.filter({ hasText: subjects[1] });
		await selectTwo(page, first, second);

		await moveButton(page).click();
		await expect(wizardStep(page)).toHaveText(/^Step 1 of 3 · Apply to$/, {
			timeout: 20_000,
		});
		await advanceTo(page, "Folder");
		// Archive is a standard destination in the picker on this account.
		await pickFolder(page, "Archive");
		await commitButton(page, "Move").click();
		await expect(page.getByText("Moved 2")).toBeVisible({ timeout: 30_000 });
		await dismissRun(page);

		await expect(selectionStatus(page)).toBeHidden();
		// The moved rows leave the inbox, restoring the baseline the suite expects.
		await expect(async () => {
			await page.reload();
			await expect(rows(page)).toHaveCount(run.seededSubjects.length, {
				timeout: 5_000,
			});
		}).toPass({ timeout: 60_000 });
		for (const subject of subjects) {
			await expect(page.getByText(subject, { exact: true })).toBeHidden();
		}

		// Clean up the filed scratch out of Archive so the run leaves no scraps.
		const mailboxes = await api.listMailboxes(run.accountId);
		const archive = mailboxes.find((m) => m.fullPath === "Archive");
		if (archive) {
			await waitFor(
				() => api.searchMatchingMessageIds(archive.mailboxId, tag),
				(ids) => ids.length === subjects.length,
				{ timeoutMs: 60_000, what: "the moved scratch to land in Archive" },
			);
			// The rows read as filed the moment the local write lands, so the sweep
			// waits out the IMAP copy behind it — a delete against a move still in
			// flight is refused (#1155).
			await deleteSettledMatches(api, archive.mailboxId, tag);
		}
	});
});
