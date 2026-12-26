import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { filterRuleFromClauses } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { FilterScope } from "@remit/domain-enums";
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
const FROM_THE_SENDER = filterRuleFromClauses({
	matchOperator: "And",
	literalClauses: [{ field: "From", value: "friend@example.com" }],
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
		const { message } = await seedMessage(store, account, inbox, 1, {
			threadMessage: { fromEmail: "friend@example.com" },
		});
		const action = {
			actionLabelId: LABEL,
			actionMailboxId: target.mailboxId,
		};
		const jobOf = (
			job: { filterId: string; sourceMailboxId: string },
			rule = EVERY_MAIL,
		) =>
			store.organizeJobRequest.create({
				accountConfigId,
				userId: "user-1",
				rule,
				...action,
				sentAfter: "None",
				sentBefore: "None",
				startPosition: "",
				ttl: 0,
				...job,
			});
		const run = (
			organizeJobId: string,
			messageManagement: Pick<ReturnType<typeof recordingQueue>, "sendBatch">,
		) =>
			processOrganizeJob(
				{ type: "OrganizeJob", accountConfigId, organizeJobId },
				noopLogger,
				{
					client: {
						...store,
						queues: { messageManagement },
					} as unknown as RemitClient<"messageManagement">,
				},
			);
		/** The mail has left its folder, and the run stops before its push is queued. */
		const cutOff = (organizeJobId: string) =>
			new Promise<void>((stopped) => {
				void run(organizeJobId, {
					sendBatch: () => {
						stopped();
						return new Promise(() => {});
					},
				});
			});
		const finishesTheMove = async (organizeJobId: string) => {
			await cutOff(organizeJobId);
			const { messageId } = message;
			assert.equal(
				(await store.message.get(messageId)).mailboxId,
				target.mailboxId,
			);

			const queue = recordingQueue();
			await run(organizeJobId, queue);

			assert.deepEqual(
				(await store.messageLabel.listByMessageId(messageId)).map(
					({ labelId }) => labelId,
				),
				[LABEL],
			);
			assert.deepEqual(
				queue.sent.map(({ body }) => [body.type, body.messageId]),
				[["PLACEMENT_MOVE_PUSH", messageId]],
			);
			assert.equal(
				(await store.organizeJobRequest.get(organizeJobId)).state,
				"Complete",
			);
		};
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
		return {
			accountConfigId,
			inbox,
			action,
			jobOf,
			run,
			finishesTheMove,
			shownIn,
		};
	};

	it("finishes a move out of one folder that had already started", async () => {
		const { inbox, jobOf, finishesTheMove } = await arrange();
		const job = await jobOf({
			filterId: "None",
			sourceMailboxId: inbox.mailboxId,
		});

		await finishesTheMove(job.organizeJobId);
	});

	it("shows a mail in its new folder, also when the run before it stopped right after the move", async (t) => {
		const { inbox, jobOf, run, shownIn } = await arrange();
		const job = await jobOf({
			filterId: "None",
			sourceMailboxId: inbox.mailboxId,
		});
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
			void run(job.organizeJobId, recordingQueue());
		});
		t.mock.restoreAll();

		assert.deepEqual(await shownIn(), ["list: Receipts", "search: Receipts"]);
	});

	it("lets a search find a mail in its new folder when the run before it stopped short of that", async (t) => {
		const { inbox, jobOf, run, shownIn } = await arrange();
		const job = await jobOf({
			filterId: "None",
			sourceMailboxId: inbox.mailboxId,
		});
		await new Promise<void>((stopped) => {
			t.mock.method(SearchIndex.prototype, "sync", () => {
				stopped();
				return new Promise<never>(() => {});
			});
			void run(job.organizeJobId, recordingQueue());
		});
		t.mock.restoreAll();
		assert.deepEqual(await shownIn(), ["list: Receipts"]);

		await run(job.organizeJobId, recordingQueue());

		assert.deepEqual(await shownIn(), ["list: Receipts", "search: Receipts"]);
	});

	it("finishes a move by a filter that had already started", async () => {
		const { accountConfigId, action, jobOf, finishesTheMove } = await arrange();
		const filter = await store.filter.create({
			accountConfigId,
			name: "From a friend",
			scope: FilterScope.Standing,
			rule: FROM_THE_SENDER,
			...action,
		});
		const job = await jobOf({
			filterId: filter.filterId,
			sourceMailboxId: "None",
		});

		await finishesTheMove(job.organizeJobId);
	});
});
