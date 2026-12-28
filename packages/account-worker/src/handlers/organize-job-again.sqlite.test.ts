import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { filterRuleFromClauses } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { noopLogger } from "@remit/logger";
import { endLostChanges } from "@remit/mailbox-service";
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
		const listedIn = async (): Promise<string[]> => {
			const listed = [];
			for (const { fullPath, mailboxId } of [inbox, target]) {
				const { items } = await store.threadMessage.listByMailbox(
					accountConfigId,
					mailboxId,
				);
				if (items.length > 0) listed.push(fullPath);
			}
			return listed;
		};
		const job = () => store.organizeJobRequest.get(organizeJobId);
		return { run, listedIn, queue, job, inbox };
	};

	it("has failed when it was cut off, and its mail is listed where it is", async (t) => {
		const { run, listedIn, queue, job, inbox } = await arrange();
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
		assert.deepEqual(await listedIn(), ["Receipts"]);

		await run();

		const { state, errorMessage } = await job();
		assert.equal(state, "Failed");
		assert.match(String(errorMessage), /Start it again for the rest/);
		assert.equal(queue.sent.length, 0);
		await endLostChanges(store.message, [inbox.mailboxId], Date.now());
		assert.deepEqual(await listedIn(), ["INBOX"]);
	});
});
