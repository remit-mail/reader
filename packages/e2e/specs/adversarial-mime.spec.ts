import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "@playwright/test";
import { ApiClient } from "../src/api.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { appendRawMessage, waitForServerMailbox } from "../src/imap.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { MAILBOX_THREAD_URL } from "../src/urls.js";

const FIXTURES_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"../fixtures/mime-adversarial",
);

interface FixtureExpectation {
	subject: string;
	attachments: string[];
	bodyContains: string;
}

const EXPECTATIONS: Record<string, FixtureExpectation> = {
	"01-octet-stream-pdf.eml": {
		subject: "Adversarial fixture 01 octet-stream PDF (Odido shape, #394)",
		attachments: ["contract.pdf"],
		bodyContains: "contract PDF",
	},
	"02-nested-related-cid-image.eml": {
		subject: "Adversarial fixture 02 nested related html + cid image",
		attachments: ["invoice.pdf"],
		bodyContains: "Inline logo",
	},
	"03-calendar-invite.eml": {
		subject: "Adversarial fixture 03 calendar invite + html",
		attachments: ["invite.ics"],
		bodyContains: "Meeting invite",
	},
	"04-forwarded-rfc822-with-attachments.eml": {
		subject: "Adversarial fixture 04 forwarded rfc822 with inner attachment",
		attachments: ["forwarded.eml"],
		bodyContains: "Forwarding",
	},
	"05-tnef-winmail.eml": {
		subject: "Adversarial fixture 05 Outlook TNEF winmail.dat",
		attachments: ["winmail.dat"],
		bodyContains: "TNEF",
	},
	"06-8bit-non-ascii.eml": {
		subject: "Café façade - adversarial fixture 06",
		attachments: [],
		bodyContains: "café",
	},
	"07-quoted-printable-soft-breaks.eml": {
		subject: "Adversarial fixture 07 quoted-printable with soft line breaks",
		attachments: [],
		// Split across a soft line break in the encoded source; only a decoded
		// quoted-printable body reassembles it.
		bodyContains: "single logical line",
	},
	"08-alternative-empty-text.eml": {
		subject: "Adversarial fixture 08 alternative with empty text/plain",
		attachments: [],
		// text/plain is empty, so what renders has to be the html alternative.
		bodyContains: "intentionally empty",
	},
	"09-text-files-before-text.eml": {
		subject: "Adversarial fixture 09 text files before the text",
		attachments: ["notes.txt", "page.html"],
		bodyContains: "own text of the message",
	},
};

/** Every text the reading pane shows, its own document and the body frame alike. */
const renderedText = async (page: Page): Promise<string> => {
	const texts = await Promise.all(
		page.frames().map((frame) =>
			frame
				.locator("body")
				.innerText({ timeout: 2_000 })
				.catch(() => ""),
		),
	);
	return texts.join("\n").toLowerCase();
};

test.describe("Adversarial MIME read back through reader", () => {
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;

	test.beforeAll(async ({ browser }) => {
		test.setTimeout(300_000);
		run = await provisionIsolatedRun("E2E Adversarial MIME");
		api = new ApiClient(run);
		for (const name of Object.keys(EXPECTATIONS)) {
			await appendRawMessage(
				run.imapUser,
				readFileSync(join(FIXTURES_DIR, name), "utf8"),
			);
		}
		await api.triggerSync(run.accountId);
		context = await browser.newContext({
			storageState: run.storageState,
			baseURL: baseUrl,
		});
	});

	test.afterAll(async () => {
		await context.close();
	});

	test("every fixture on disk has an expectation", () => {
		const onDisk = readdirSync(FIXTURES_DIR)
			.filter((name) => name.endsWith(".eml"))
			.sort();
		expect(onDisk).toEqual(Object.keys(EXPECTATIONS).sort());
	});

	for (const [name, expectation] of Object.entries(EXPECTATIONS)) {
		test(`${name} syncs its attachments and describes and renders its body`, async () => {
			test.setTimeout(180_000);
			const messageId = await api.messageIdForSubject(
				run.inboxId,
				expectation.subject,
			);

			const { bodyParts, body } = await api.describeMessageContent(messageId);
			expect(body?.state).toBe("Ready");
			expect(body?.content?.toLowerCase()).toContain(
				expectation.bodyContains.toLowerCase(),
			);
			const attached = bodyParts.filter(
				(part) => part.disposition === "attachment",
			);
			expect(attached.map((part) => part.dispositionFilename)).toEqual(
				expect.arrayContaining(expectation.attachments),
			);
			for (const part of attached) {
				expect(part.sizeOctets).toBeGreaterThan(0);
			}

			const page = await context.newPage();
			await page.goto(`/mail/${run.inboxId}`);
			await page
				.getByText(expectation.subject, { exact: true })
				.first()
				.click();
			await page.waitForURL(MAILBOX_THREAD_URL);
			await expect(page.getByRole("article").first()).toBeVisible({
				timeout: 30_000,
			});
			await expect
				.poll(() => renderedText(page), { timeout: 60_000 })
				.toContain(expectation.bodyContains.toLowerCase());
			await page.close();
		});
	}

	// Last, because it takes the message out of the inbox the tests above read.
	test("a mail with only HTML gives its text, and its links open it before and after a move and in Trash", async () => {
		test.setTimeout(240_000);
		const { subject, bodyContains } =
			EXPECTATIONS["08-alternative-empty-text.eml"];
		const messageId = await api.messageIdForSubject(run.inboxId, subject);
		const page = await context.newPage();
		const expectLinkOpens = async (link: string): Promise<void> => {
			await page.goto("about:blank");
			await page.goto(link);
			await expect
				.poll(() => renderedText(page), { timeout: 60_000 })
				.toContain(bodyContains);
		};

		const read = await api.getMessageText(messageId);
		expect(read.source).toBe("Html");
		expect(read.text).toContain(bodyContains);
		expect(read.text).not.toContain("<");
		await expectLinkOpens(read.link);

		const folder = await api.createSettledMailbox(run.accountId, "Linked");
		const moved = await api.moveMessages([messageId], folder.mailboxId);
		expect(moved.messages).toEqual([
			{ messageId, mailboxId: run.inboxId, link: read.link },
		]);
		await waitForServerMailbox(
			run.imapUser,
			"Linked",
			(subjects) => subjects.includes(subject),
			{ timeoutMs: 90_000, what: `"${subject}" to reach the other folder` },
		);
		await expectLinkOpens(read.link);

		const deleted = await api.deleteMessages([messageId]);
		expect(deleted.messages).toEqual([
			{
				messageId,
				mailboxId: folder.mailboxId,
				link: expect.stringContaining(messageId),
			},
		]);
		await waitForServerMailbox(
			run.imapUser,
			"Trash",
			(subjects) => subjects.includes(subject),
			{ timeoutMs: 90_000, what: `"${subject}" to reach Trash` },
		);
		for (const { link } of deleted.messages ?? []) {
			await expectLinkOpens(link);
		}
		await expectLinkOpens(read.link);
		await page.close();
	});
});
