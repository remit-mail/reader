import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { filterRuleFromClauses } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { noopLogger } from "@remit/logger";
import {
	moverFor,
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
		const queue = recordingQueue();
		const run = () =>
			processOrganizeJob(
				{ type: "OrganizeJob", accountConfigId, organizeJobId },
				noopLogger,
				{
					client: {
						...store,
						queues: { sync: queue.fifo },
						moveMails: moverFor(store, queue),
					} as unknown as RemitClient<"sync">,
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
		return { run, shownIn, queue };
	};

	it("sends the move again of a mail that the run before it listed elsewhere", async (t) => {
		const { run, shownIn, queue } = await arrange();
		const { listIn } = store.message;
		await new Promise<void>((stopped) => {
			t.mock.method(
				store.message,
				"listIn",
				async (...args: Parameters<typeof listIn>) => {
					await listIn.apply(store.message, args);
					stopped();
					return new Promise<never>(() => {});
				},
			);
			void run();
		});
		t.mock.restoreAll();
		assert.deepEqual(await shownIn(), ["list: Receipts", "search: Receipts"]);
		assert.equal(queue.sent.length, 0);

		await run();

		assert.deepEqual(
			queue.sent.map(({ body }) => body.type),
			["MOVE_MAIL"],
		);
	});
});
