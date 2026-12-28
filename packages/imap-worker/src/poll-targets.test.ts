import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	bootstrapQueues,
	createSidecarServer,
	loadQueuesConfig,
	QueueStore,
} from "@remit/queue-sidecar";
import { runQueuePoller } from "@remit/sqs-client/poller";
import { pollTargets } from "./poll-targets.js";

const queues = loadQueuesConfig(
	fileURLToPath(new URL("../../../deploy/vps/queues.json", import.meta.url)),
);

describe("the queues that fetch mail", () => {
	for (const [queueName, functionName] of [
		["remit-mailboxes.fifo", "imap-worker-mailboxes"],
		["remit-messages.fifo", "imap-worker-messages"],
	]) {
		it(`${queueName} goes on with the other accounts while the server of one is silent`, async (t) => {
			process.env.SQS_ACCESS_KEY_ID = "local";
			process.env.SQS_SECRET_ACCESS_KEY = "local";
			const dir = mkdtempSync(join(tmpdir(), "poll-targets-"));
			const store = new QueueStore(join(dir, "queue.db"));
			bootstrapQueues(store, queues);
			const server = createSidecarServer({ store, longPollIntervalMs: 10 });
			await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
			t.after(async () => {
				server.closeAllConnections();
				await new Promise((done) => server.close(done));
				store.close();
				rmSync(dir, { recursive: true });
			});
			const { port } = server.address() as AddressInfo;
			for (const job of ["anna 1", "anna 2", "ben 1"]) {
				store.sendMessage({
					queueName,
					body: job,
					groupId: job.split(" ")[0],
					deduplicationId: job,
				});
			}

			const steps: string[] = [];
			const benIsDone = Promise.withResolvers<void>();
			const giveUp = setTimeout(benIsDone.resolve, 2_000);
			const target = pollTargets.find((t) => t.functionName === functionName);
			assert.ok(target);
			await runQueuePoller({
				targets: [
					{
						...target,
						queueUrl: `http://127.0.0.1:${port}/000000000000/${queueName}`,
						handler: async ({ Records: [{ body }] }) => {
							if (body === "anna 1") await benIsDone.promise;
							steps.push(body);
							if (body === "ben 1") benIsDone.resolve();
							if (body === "anna 2") process.emit("SIGWINCH", "SIGWINCH");
						},
					},
				],
				log: { info: () => {}, error: () => {} },
				signals: ["SIGWINCH"],
				createHeartbeat: () => async () => {},
			});
			clearTimeout(giveUp);

			assert.deepEqual(steps, ["ben 1", "anna 1", "anna 2"]);
		});
	}
});
