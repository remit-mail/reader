/**
 * The first read of a large calendar at Google holds up nobody's mail (#1817).
 * It runs against the stand-in of `packages/fake-google`, which takes its time
 * for each answer. The two numbers that it prints are what a person waits for a
 * new mail, without and beside that read.
 */
import { type Calendar, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import {
	addGoogleAccount,
	eventRequests,
	google,
	signInAtGoogle,
} from "../src/google.js";
import { appendMessages } from "../src/imap.js";
import { googleOnly } from "../src/stack.js";

/** Google gives 250 of them at a time. */
const EVENTS = 2_500;
const ANSWER_TAKES_MS = 2_000;
const SOON = { intervalMs: 100 };

test.describe("The first read of a large calendar at Google", () => {
	googleOnly("a large calendar with slow answers");
	test.afterEach(() => google.slowDown(0));

	test("holds up no mail of another account", async ({ api, run }) => {
		test.setTimeout(120_000);

		/** How long a mail that is on the server takes to show in the app. */
		const newMailTakes = async (subject: string): Promise<number> => {
			await appendMessages(run.imapUser, [{ subject }]);
			const asked = Date.now();
			await api.triggerSync(run.accountId);
			await api.messageIdForSubject(run.inboxId, subject, {
				...SOON,
				timeoutMs: 90_000,
			});
			return Date.now() - asked;
		};

		const email = await addGoogleAccount("large");
		for (let made = 0; made < EVENTS; made += 1) {
			const start = Date.parse("2026-01-01T09:00:00Z") + made * 3_600_000;
			await google.addEvent(
				{ account: email },
				{
					summary: `Event ${made}`,
					start: { dateTime: new Date(start).toISOString() },
					end: { dateTime: new Date(start + 1_800_000).toISOString() },
				},
			);
		}
		const calendar = async (): Promise<Calendar | undefined> =>
			(await api.listCalendars()).find(
				({ remoteCalendarId }) => remoteCalendarId === email,
			);
		const readIsDone = async () =>
			((await calendar())?.subscriptionCheckedAt ?? 0) > 0;

		const alone = await newMailTakes(`No read under way ${email}`);

		await google.slowDown(ANSWER_TAKES_MS);
		await signInAtGoogle(api, email);
		await waitFor(
			() => eventRequests(email),
			(requests) => requests.length > 0,
			{ ...SOON, what: "the first page of events" },
		);
		const during = await newMailTakes(`Beside a first read ${email}`);
		console.log(
			`a new mail takes ${alone} ms, and ${during} ms beside the first read of ${EVENTS} events`,
		);
		expect(await readIsDone(), "the mail waited for the calendar").toBe(false);

		await google.slowDown(0);
		await waitFor(readIsDone, (done) => done, {
			...SOON,
			timeoutMs: 90_000,
			what: "the end of the first read",
		});
	});
});
