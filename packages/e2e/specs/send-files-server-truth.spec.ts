/**
 * A new mail, a reply and a forward with files, each compared between the mail
 * that arrived and the copy in Sent.
 *
 * The person changes From and takes a Cc off after the draft was saved. The
 * server moves such a draft to the other account, files and all, so what goes
 * out is not what was saved first.
 */
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { ApiClient, type OutboxRow, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { expectSameFolders } from "../src/folders.js";
import {
	appendRawMessage,
	type MimePart,
	readMimeShapeOfRaw,
	serverRawSourceForSubject,
	serverUidsForSubject,
} from "../src/imap.js";
import {
	connectIsolatedAccount,
	type IsolatedAccount,
	type IsolatedRun,
	provisionIsolatedRun,
} from "../src/provision.js";
import {
	type AcceptedEnvelope,
	countAcceptedMessages,
	rawHeader,
	readAcceptedEnvelope,
	waitForAcceptedMessage,
} from "../src/smtp-sink.js";
import { MAILBOX_THREAD_URL } from "../src/urls.js";

const STAMP = Date.now();
const NEW_SUBJECT = `Files in a new mail ${STAMP}`;
const ANSWERED_SUBJECT = `A question for all ${STAMP}`;
const FORWARDED_SUBJECT = `The plan with a picture ${STAMP}`;

const OUTSIDER = "outsider@remit.test";
const COLLEAGUE = "colleague@remit.test";
const BYSTANDER = "bystander@remit.test";

const PLAN = "%PDF-1.4 the plan";
const PICTURE =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const planFile = {
	name: "plan.pdf",
	mimeType: "application/pdf",
	buffer: Buffer.from(PLAN),
};

const PLAN_PART = {
	contentType: "application/pdf",
	filename: "plan.pdf",
	disposition: "attachment",
	content: PLAN,
};
const PICTURE_PART = {
	contentType: "image/png",
	filename: "garden.png",
	disposition: "attachment",
	content: Buffer.from(PICTURE, "base64").toString("latin1"),
};

/** The headers that say who a mail is from, who it is for and what it answers. */
const COMPARED_HEADERS = [
	"From",
	"To",
	"Cc",
	"Bcc",
	"Subject",
	"Message-ID",
	"In-Reply-To",
	"References",
];

const mailHeaders = (subject: string, contentType: string): string[] => [
	`From: Outsider <${OUTSIDER}>`,
	`Subject: ${subject}`,
	`Date: ${new Date().toUTCString()}`,
	`Message-ID: <${Math.random().toString(36).slice(2)}@remit.test>`,
	"MIME-Version: 1.0",
	`Content-Type: ${contentType}`,
];

const forwardedMail = [
	...mailHeaders(FORWARDED_SUBJECT, 'multipart/mixed; boundary="files"'),
	"",
	"--files",
	'Content-Type: multipart/related; boundary="text"',
	"",
	"--text",
	'Content-Type: text/html; charset="utf-8"',
	"",
	'<p>This is the garden.</p><img src="cid:garden@remit.test" alt="Garden">',
	"--text",
	'Content-Type: image/png; name="garden.png"',
	"Content-Transfer-Encoding: base64",
	"Content-ID: <garden@remit.test>",
	'Content-Disposition: inline; filename="garden.png"',
	"",
	PICTURE,
	"--text--",
	"--files",
	"Content-Type: application/pdf",
	"Content-Transfer-Encoding: base64",
	'Content-Disposition: attachment; filename="plan.pdf"',
	"",
	Buffer.from(PLAN).toString("base64"),
	"--files--",
	"",
].join("\r\n");

const answeredMail = (reader: string): string =>
	[
		...mailHeaders(ANSWERED_SUBJECT, 'text/plain; charset="utf-8"').toSpliced(
			1,
			0,
			`To: ${reader}`,
			`Cc: Colleague <${COLLEAGUE}>, Bystander <${BYSTANDER}>`,
		),
		"",
		"Can you send the plan?",
		"",
	].join("\r\n");

const filesOf = (parts: MimePart[]): Omit<MimePart, "contentId">[] =>
	parts
		.filter(({ disposition }) => disposition === "attachment")
		.map(({ contentId: _contentId, ...file }) => file)
		.toSorted((a, b) => (a.filename ?? "").localeCompare(b.filename ?? ""));

const textOf = (parts: MimePart[]): string =>
	parts.find(({ contentType }) => contentType === "text/plain")?.content ?? "";

test.describe("Send, reply and forward with files", () => {
	let run: IsolatedRun;
	let second: IsolatedAccount;
	let api: ApiClient;
	let context: BrowserContext;
	let page: Page;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Files First");
		api = new ApiClient(run);
		second = await connectIsolatedAccount(api, "E2E Files Second");
		await appendRawMessage(run.imapUser, answeredMail(run.imapUser));
		await appendRawMessage(run.imapUser, forwardedMail);
		await Promise.all([
			expectSameFolders(api, run),
			expectSameFolders(api, second),
		]);
		context = await browser.newContext({ storageState: run.storageState });
		page = await context.newPage();
	});

	test.afterAll(() => context?.close());

	const field = (label: string): Locator =>
		page.locator(`[data-address-field="${label}"]`);

	const addRecipient = async (label: string, address: string) => {
		await field(label).getByRole("combobox").fill(address);
		await field(label).getByRole("combobox").press("Enter");
	};

	const attached = (filename: string): Locator =>
		page
			.locator('[data-testid="compose-attachment"][data-state="attached"]')
			.filter({ hasText: filename });

	const sendFrom = async ({ imapUser }: IsolatedAccount) => {
		await page.locator("#from-account-selector").click();
		await page.getByRole("option", { name: imapUser, exact: true }).click();
	};

	const send = async () => {
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(page.getByTestId("compose-body")).toBeHidden();
	};

	const openInbox = async (subject: string) => {
		await page.goto(`/mail/${run.inboxId}`);
		await page.getByText(subject, { exact: true }).first().click();
		await page.waitForURL(MAILBOX_THREAD_URL);
	};

	const savedDraft = async (
		subject: string,
		accept: (draft: OutboxRow) => boolean,
	): Promise<OutboxRow> =>
		waitFor(
			async () => {
				const drafts = await api.listRemovableOutboxMessages();
				const [draft, ...others] = drafts.filter(
					(item) => item.subject === subject,
				);
				if (!draft || others.length > 0)
					throw new Error(`${drafts.length} drafts, not one "${subject}"`);
				return api.getOutboxMessage(draft.outboxMessageId);
			},
			accept,
			{ what: `the draft "${subject}" to be saved` },
		);

	/** The mail that arrived, once the copy in Sent is known to be the same. */
	const arrivedAsFiled = async (
		subject: string,
		{ imapUser }: IsolatedAccount,
	): Promise<{ envelope: AcceptedEnvelope; parts: MimePart[] }> => {
		const accepted = await waitForAcceptedMessage(subject);
		const filed = await waitFor(
			() => serverRawSourceForSubject(imapUser, "Sent", subject),
			(raw) => raw !== null,
			{ what: `"${subject}" in Sent on the mail server` },
		);
		const arrived = await readMimeShapeOfRaw(accepted.raw);
		expect(await readMimeShapeOfRaw(filed ?? "")).toEqual(arrived);
		for (const name of COMPARED_HEADERS)
			expect(rawHeader(filed ?? "", name), name).toBe(
				rawHeader(accepted.raw, name),
			);
		expect(await countAcceptedMessages(subject)).toBe(1);
		expect(await serverUidsForSubject(imapUser, "Sent", subject)).toHaveLength(
			1,
		);
		return {
			envelope: await readAcceptedEnvelope(accepted.id),
			parts: arrived.parts,
		};
	};

	const expectNothingLeft = async () => {
		await expectSameFolders(api, run);
		await expectSameFolders(api, second);
		expect(await api.listRemovableOutboxMessages()).toEqual([]);
	};

	test("a new mail goes out from the account picked after its file was saved", async () => {
		await page.goto("/mail");
		await page.getByRole("button", { name: "Compose", exact: true }).click();
		await sendFrom(run);
		await addRecipient("To", OUTSIDER);
		await page.getByRole("button", { name: "Cc", exact: true }).click();
		await addRecipient("Cc", COLLEAGUE);
		await addRecipient("Cc", BYSTANDER);
		await page.locator("[data-subject-field]").fill(NEW_SUBJECT);
		await page.getByTestId("compose-body").click();
		await page.keyboard.type("Here is the plan.");
		await page.getByTestId("compose-attach-input").setInputFiles(planFile);
		await expect(attached("plan.pdf")).toBeVisible();
		await savedDraft(
			NEW_SUBJECT,
			({ accountId, ccAddresses, textBody }) =>
				accountId === run.accountId &&
				ccAddresses?.length === 2 &&
				!!textBody?.includes("Here is the plan."),
		);

		await field("Cc")
			.getByRole("button", { name: /^Remove .*bystander/i })
			.click();
		await sendFrom(second);
		await savedDraft(
			NEW_SUBJECT,
			({ accountId }) => accountId === second.accountId,
		);
		await expect(attached("plan.pdf")).toBeVisible();
		await send();

		const { envelope, parts } = await arrivedAsFiled(NEW_SUBJECT, second);
		expect(envelope).toEqual({
			from: second.imapUser,
			returnPath: second.imapUser,
			to: [OUTSIDER],
			cc: [COLLEAGUE],
			bcc: [],
		});
		expect(filesOf(parts)).toEqual([PLAN_PART]);
		expect(textOf(parts)).toContain("Here is the plan.");
		await expectNothingLeft();
	});

	test("a reply opened again from Drafts has its file, and not the Cc that was taken off", async () => {
		const subject = `Re: ${ANSWERED_SUBJECT}`;
		await openInbox(ANSWERED_SUBJECT);
		await page.getByRole("button", { name: "Reply all", exact: true }).click();
		await expect(page.locator("[data-subject-field]")).toHaveValue(subject);
		await page.getByTestId("compose-body").click();
		await page.keyboard.type("The plan is attached.");
		await page.getByTestId("compose-attach-input").setInputFiles(planFile);
		await expect(attached("plan.pdf")).toBeVisible();
		await savedDraft(subject, ({ ccAddresses }) => ccAddresses?.length === 2);

		await field("Cc").getByRole("button", { name: "Remove Bystander" }).click();
		await savedDraft(subject, ({ ccAddresses }) => ccAddresses?.length === 1);

		const drafts = (await api.listMailboxes(run.accountId)).find(
			({ fullPath }) => fullPath === "Drafts",
		);
		await page.goto(`/mail/${drafts?.mailboxId}`);
		await page.getByText(subject).first().click();
		await expect(attached("plan.pdf")).toBeVisible();
		await sendFrom(second);
		await send();

		const { envelope, parts } = await arrivedAsFiled(subject, second);
		expect(envelope).toEqual({
			from: second.imapUser,
			returnPath: second.imapUser,
			to: [OUTSIDER],
			cc: [COLLEAGUE],
			bcc: [],
		});
		expect(filesOf(parts)).toEqual([PLAN_PART]);
		expect(textOf(parts)).toContain("The plan is attached.");
		expect(textOf(parts)).toContain("Can you send the plan?");
		await expectNothingLeft();
	});

	test("a forward takes the file and the picture along to the account that was picked", async () => {
		const subject = `Fwd: ${FORWARDED_SUBJECT}`;
		await openInbox(FORWARDED_SUBJECT);
		await page.getByRole("button", { name: "Forward", exact: true }).click();
		await expect(page.locator("[data-subject-field]")).toHaveValue(subject);
		await addRecipient("To", OUTSIDER);
		await page.getByRole("button", { name: "Cc", exact: true }).click();
		await addRecipient("Cc", COLLEAGUE);
		await addRecipient("Cc", BYSTANDER);
		await page.getByTestId("compose-body").click();
		await page.keyboard.type("Passing this on.");
		await savedDraft(subject, ({ ccAddresses }) => ccAddresses?.length === 2);
		// Soft, so a run that is red here still says what arrived.
		await expect
			.soft(page.getByTestId("compose-attachment"))
			.toContainText(["garden.png", "plan.pdf"]);
		await expect.soft(page.getByTestId("compose-left-behind")).toHaveCount(0);

		await field("Cc")
			.getByRole("button", { name: /^Remove .*bystander/i })
			.click();
		await sendFrom(second);
		await send();

		const { envelope, parts } = await arrivedAsFiled(subject, second);
		expect(filesOf(parts)).toEqual([PICTURE_PART, PLAN_PART]);
		expect(envelope).toEqual({
			from: second.imapUser,
			returnPath: second.imapUser,
			to: [OUTSIDER],
			cc: [COLLEAGUE],
			bcc: [],
		});
		expect(textOf(parts)).toContain("Passing this on.");
		expect(textOf(parts)).toContain("This is the garden.");
		await expectNothingLeft();
	});
});
