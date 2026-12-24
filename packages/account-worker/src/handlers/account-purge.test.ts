import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { noopLogger } from "@remit/logger";
import type { CascadeServices } from "../cascade.js";
import type { AccountDataPurgeEvent } from "../events.js";
import {
	processAccountDataPurge,
	SUBTREE_BATCH_SIZE,
} from "./account-purge.js";

const event: AccountDataPurgeEvent = {
	type: "AccountDataPurge",
	accountId: "acc-1",
	accountConfigId: "cfg-1",
};

/** Queues the batches of an account whose mail comes in pages of these sizes. */
const batchesOf = async (accounts: unknown[], pageSizes: number[]) => {
	const queue = recordingQueue();
	const mail = pageSizes.map((size, page) =>
		Array.from({ length: size }, (_, i) => ({
			messageId: `msg-${page}-${i}`,
			threadMessageId: `tm-${page}-${i}`,
			accountId: "acc-1",
			mailboxPath: "INBOX",
		})),
	);
	const services = {
		accountService: { get: async () => accounts },
		messageService: {
			listByAccounts: async (
				_: string[],
				{ continuationToken = "0" }: { continuationToken?: string },
			) => {
				const page = Number(continuationToken);
				return {
					items: mail[page] ?? [],
					continuationToken: mail[page] && String(page + 1),
				};
			},
		},
	} as unknown as CascadeServices;
	await processAccountDataPurge(event, noopLogger, {
		services,
		enqueueFinalize: (body) => queue.send({ body }),
	});
	return { mail, bodies: queue.sent.map(({ body }) => body) };
};

describe("processAccountDataPurge", () => {
	it("queues the mail of every page in batches, and then one container", async () => {
		const { mail, bodies } = await batchesOf(
			[{ accountId: "acc-1" }],
			[SUBTREE_BATCH_SIZE + 1, 2],
		);

		assert.deepEqual(
			bodies.map(({ kind }) => kind),
			["subtrees", "subtrees", "subtrees", "container"],
		);
		assert.deepEqual(
			bodies.flatMap(({ items }) => items ?? []),
			mail.flat().map(({ messageId, threadMessageId }) => ({
				messageId,
				threadMessageId,
			})),
		);
	});

	it("queues nothing when the account is already gone", async () => {
		const { bodies } = await batchesOf([], [1]);

		assert.deepEqual(bodies, []);
	});
});
