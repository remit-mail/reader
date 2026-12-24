import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { filterRuleFromClauses } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { FilterScope } from "@remit/domain-enums";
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
			messageManagement: Pick<ReturnType<typeof recordingQueue>, "send">,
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
					send: () => {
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
		return { accountConfigId, inbox, action, jobOf, finishesTheMove };
	};

	it("finishes a move out of one folder that had already started", async () => {
		const { inbox, jobOf, finishesTheMove } = await arrange();
		const job = await jobOf({
			filterId: "None",
			sourceMailboxId: inbox.mailboxId,
		});

		await finishesTheMove(job.organizeJobId);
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
