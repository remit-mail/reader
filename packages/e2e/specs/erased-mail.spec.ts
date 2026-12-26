import { readFileSync } from "node:fs";
import { ApiClient, waitFor } from "../src/api.js";
import { rowsHolding } from "../src/database.js";
import { expect, test } from "../src/fixtures.js";
import { appendRawMessage, waitForServerMailbox } from "../src/imap.js";
import { provisionIsolatedRun } from "../src/provision.js";
import { databaseOnly } from "../src/stack.js";

const INVITATION = readFileSync(
	new URL(
		"../fixtures/mime-adversarial/03-calendar-invite.eml",
		import.meta.url,
	),
	"utf8",
);
const SUBJECT = "Adversarial fixture 03 calendar invite + html";

/**
 * Issue #1879: the end is read in the database, because the API can't show what
 * a mail left behind.
 */
test("an erased mail takes its invitation and its labels along", async () => {
	databaseOnly("what a mail left behind is on no public surface");
	test.setTimeout(120_000);

	const run = await provisionIsolatedRun("E2E Erased Invitation");
	const api = new ApiClient(run);
	await appendRawMessage(run.imapUser, INVITATION);
	await api.completeSyncRound(run.accountId);
	const messageId = await api.messageIdForSubject(run.inboxId, SUBJECT);
	const { labelId } = await api.createLabel(run.accountId, "Household", "Blue");
	await api.applyLabel([messageId], labelId);
	await waitFor(
		() => api.listMessageCalendarSuggestions(messageId),
		(suggestions) => suggestions.length > 0,
		{ what: "the invitation to be read" },
	);
	expect(rowsHolding([messageId])).toMatchObject({
		"mail.calendar_suggestion": 1,
		"mail.message_label": 1,
	});

	await api.deleteMessages([messageId]);
	await waitForServerMailbox(
		run.imapUser,
		"Trash",
		(subjects) => subjects.includes(SUBJECT),
		{ what: "the invitation in Trash" },
	);
	await api.completeSyncRound(run.accountId);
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
