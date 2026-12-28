/**
 * An account at Microsoft, from the sign-in page to a mail that is sent. It runs
 * against the stand-in of `packages/fake-microsoft`, which is stricter than a
 * person notices: it files the copy in Sent itself, under an id of its own.
 */
import type { BrowserContext, Page } from "@playwright/test";
import { ApiClient, waitFor } from "../src/api.js";
import { baseUrl } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import { appendMessages, listServerSubjects } from "../src/imap.js";
import { addMicrosoftAccount, microsoft } from "../src/microsoft.js";
import { waitForOutboxStatus } from "../src/outbox.js";
import { type IsolatedRun, provisionIsolatedRun } from "../src/provision.js";
import { microsoftOnly } from "../src/stack.js";

const DESKTOP = { width: 1512, height: 864 };

const signIn = async (page: Page): Promise<void> => {
	await page.goto("/settings/accounts");
	await page.getByRole("button", { name: "Add account" }).first().click();
	await page.getByRole("button", { name: /^Microsoft/ }).click();
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	await page.getByRole("checkbox", { name: "Mail", exact: true }).check();
	await page.getByRole("checkbox", { name: "Calendar", exact: true }).check();
	// The list of steps has an entry with the same words.
	await page
		.getByRole("button", { name: "Sign in with Microsoft", exact: true })
		.click();
};

test.describe("An account at Microsoft", () => {
	microsoftOnly("its sign-in and its mail servers");
	test.describe.configure({ mode: "serial" });
	let run: IsolatedRun;
	let api: ApiClient;
	let context: BrowserContext;
	let email: string;

	test.beforeAll(async ({ browser }) => {
		run = await provisionIsolatedRun("E2E Microsoft");
		api = new ApiClient(run);
		email = await addMicrosoftAccount("outlook");
		context = await browser.newContext({
			storageState: run.storageState,
			baseURL: baseUrl,
			viewport: DESKTOP,
		});
	});

	test.afterAll(async () => {
		await context?.close();
	});

	const accountsAtMicrosoft = async () =>
		(await api.getConfig()).accounts.filter(
			(account) => account.email === email,
		);

	test("is not added when the person stops at Microsoft", async () => {
		test.setTimeout(120_000);
		const page = await context.newPage();
		await microsoft.nextSignIn({ refuse: true });

		await signIn(page);

		await expect(
			page.getByText("You stopped at Microsoft. Nothing changed in Remit."),
		).toBeVisible({ timeout: 30_000 });
		expect(await accountsAtMicrosoft()).toEqual([]);
	});

	test("is added with one sign-in, and shows its mail", async () => {
		test.setTimeout(180_000);
		const subject = `Waiting at Microsoft ${email}`;
		await appendMessages(email, [{ subject }]);
		const page = await context.newPage();
		await microsoft.nextSignIn({ account: email });

		await signIn(page);

		// With a calendar the app opens that.
		await page.waitForURL("**/calendar/**", { timeout: 30_000 });
		const [account, ...more] = await accountsAtMicrosoft();
		expect(more).toEqual([]);
		expect(account?.syncedServices).toEqual(["Mail", "Calendar"]);
		const folders = await waitFor(
			() => api.listMailboxes(account.accountId),
			(all) => all.some(({ fullPath }) => fullPath === "INBOX"),
			{ timeoutMs: 90_000, what: "the folders of the account" },
		);
		const inbox = folders.find(({ fullPath }) => fullPath === "INBOX");
		await api.messageIdForSubject(inbox?.mailboxId ?? "", subject);
		await page.goto(`/mail/${inbox?.mailboxId}`);
		await expect(page.getByText(subject, { exact: true }).first()).toBeVisible({
			timeout: 30_000,
		});
	});

	test("sends a mail once, with one copy in Sent", async () => {
		test.setTimeout(180_000);
		const [account] = await accountsAtMicrosoft();
		const subject = `Sent from Remit ${email}`;
		const to = `friend-of-${email}`;

		const { outboxMessageId } = await api.sendMessage({
			accountId: account.accountId,
			toAddresses: [to],
			subject,
			textBody: "See you Thursday.",
		});

		// The outbox lets go of the mail once it found Microsoft's own copy.
		await waitForOutboxStatus(api, outboxMessageId, 404);
		const sent = (await microsoft.sentMails()).filter((mail) =>
			mail.to.includes(to),
		);
		expect(sent).toHaveLength(1);
		const copies = (await listServerSubjects(email, "Sent")).filter(
			(found) => found === subject,
		);
		expect(copies).toEqual([subject]);
	});

	test("reads on after a new sign-in, when Microsoft ended the one before", async () => {
		test.setTimeout(240_000);
		const [before] = await accountsAtMicrosoft();
		const subject = `Came in meanwhile ${email}`;
		await microsoft.endSignIn(email);
		await appendMessages(email, [{ subject }]);
		await waitFor(
			async () => {
				const [{ connectionState }] = await accountsAtMicrosoft();
				const isEnded = connectionState === "reauth_required";
				if (!isEnded) await api.triggerSync(before.accountId);
				return isEnded;
			},
			(isEnded) => isEnded,
			{ timeoutMs: 90_000, intervalMs: 2_000, what: "the sign-in to end" },
		);
		const page = await context.newPage();
		await microsoft.nextSignIn({ account: email });

		await signIn(page);

		await page.waitForURL("**/calendar/**", { timeout: 30_000 });
		expect(
			(await accountsAtMicrosoft()).map(({ accountId }) => accountId),
		).toEqual([before.accountId]);
		const inbox = (await api.listMailboxes(before.accountId)).find(
			({ fullPath }) => fullPath === "INBOX",
		);
		await api.messageIdForSubject(inbox?.mailboxId ?? "", subject);
	});
});
