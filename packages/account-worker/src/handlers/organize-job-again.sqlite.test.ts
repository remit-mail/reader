import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { filterRuleFromClauses } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { SearchIndex } from "@remit/drizzle-service";
import { noopLogger } from "@remit/logger";
import {
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "@remit/mailbox-service/test-helpers/test-store";
import { processOrganizeJob } from "./organize-job.js";

const LABEL = "label-1";
const EVERY_MAIL = filterRuleFromClauses({
	matchOperator: "And",
	literalClauses: [],
});
describe("an organize job that runs again", () => {
	let store: Store;
	beforeEach(async () => {
		store = await openStore();
	});
	afterEach(() => store.close());

	const arrange = async () => {
		const account = await seedAccount(store);
		const { accountConfigId } = account;
		const inbox = await seedMailbox(store, account, "INBOX");
		const target = await seedMailbox(store, account, "Receipts");
		await seedMessage(store, account, inbox, 1, {
			threadMessage: { fromEmail: "friend@example.com" },
		});
		const { organizeJobId } = await store.organizeJobRequest.create({
			accountConfigId,
			userId: "user-1",
			filterId: "None",
			rule: EVERY_MAIL,
			actionLabelId: LABEL,
			actionMailboxId: target.mailboxId,
			sourceMailboxId: inbox.mailboxId,
			sentAfter: "None",
			sentBefore: "None",
			startPosition: "",
			ttl: 0,
		});
		const run = () =>
			processOrganizeJob(
				{ type: "OrganizeJob", accountConfigId, organizeJobId },
				noopLogger,
				{
					client: {
						...store,
						queues: { messageManagement: recordingQueue() },
					} as unknown as RemitClient<"messageManagement">,
				},
			);
		/** Where the list and a search show the mail. */
		const shownIn = async (): Promise<string[]> => {
			const shown = [];
			for (const { fullPath, mailboxId } of [inbox, target]) {
				const listed = await store.threadMessage.listByMailbox(
					accountConfigId,
					mailboxId,
				);
				const found = await store.threadMessage.searchByMailbox(
					accountConfigId,
					mailboxId,
					{ query: "friend" },
				);
				if (listed.items.length > 0) shown.push(`list: ${fullPath}`);
				if (found.items.length > 0) shown.push(`search: ${fullPath}`);
			}
			return shown;
		};
		return { run, shownIn };
	};

	it("shows a mail in its new folder, also when the run before it stopped right after the move", async (t) => {
		const { run, shownIn } = await arrange();
		const never = () => new Promise<never>(() => {});
		const transitionPlacement = store.message.transitionPlacement;
		await new Promise<void>((stopped) => {
			t.mock.method(
				store.message,
				"transitionPlacement",
				async (...args: Parameters<typeof transitionPlacement>) => {
					await transitionPlacement.apply(store.message, args);
					stopped();
					return never();
				},
			);
			void run();
		});
		t.mock.restoreAll();

		assert.deepEqual(await shownIn(), ["list: Receipts", "search: Receipts"]);
	});

	it("lets a search find a mail in its new folder when the run before it stopped short of that", async (t) => {
		const { run, shownIn } = await arrange();
		await new Promise<void>((stopped) => {
			t.mock.method(SearchIndex.prototype, "sync", () => {
				stopped();
				return new Promise<never>(() => {});
			});
			void run();
		});
		t.mock.restoreAll();
		assert.deepEqual(await shownIn(), ["list: Receipts"]);

		await run();

		assert.deepEqual(await shownIn(), ["list: Receipts", "search: Receipts"]);
	});
});
