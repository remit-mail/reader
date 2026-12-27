import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapQueues, loadQueuesConfig } from "./queues-config.js";
import { runRedriveCli } from "./redrive.js";
import { createSidecarServer } from "./server.js";
import { QueueStore } from "./store.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const tmpRoot = join(here, "..", ".tmp", "redrive");

describe("remit redrive, against the shipped queue definitions", () => {
	let store: QueueStore;
	let server: Server;
	let port: number;

	before(async () => {
		mkdirSync(tmpRoot, { recursive: true });
		store = new QueueStore(join(mkdtempSync(join(tmpRoot, "q-")), "q.db"));
		bootstrapQueues(
			store,
			loadQueuesConfig(join(here, "..", "..", "..", "deploy/vps/queues.json")),
		);
		server = createSidecarServer({ store });
		port = await new Promise((resolve) =>
			server.listen(0, "127.0.0.1", () =>
				resolve((server.address() as AddressInfo).port),
			),
		);
	});

	after(async () => {
		await new Promise((resolve) => server.close(resolve));
		store.close();
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	const cli = async (args: string[]) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runRedriveCli(args, {
			env: { QUEUE_SIDECAR_PORT: String(port) },
			out: (text) => out.push(text),
			err: (text) => err.push(text),
		});
		return { code, out: out.join(""), err: err.join("") };
	};

	it("returns a body dead-letter queue to the body queue", async () => {
		store.sendMessage({ queueName: "remit-body-dlq", body: "batch-1" });
		store.sendMessage({ queueName: "remit-body-dlq", body: "batch-2" });

		const result = await cli(["remit-body-dlq"]);

		assert.equal(result.code, 0);
		assert.match(result.out, /Moved 2 message\(s\) from remit-body-dlq/);
		assert.deepEqual(
			store
				.receiveMessages({ queueName: "remit-body", maxMessages: 10 })
				.map((message) => message.body),
			["batch-1", "batch-2"],
		);
	});

	it("refuses the send dead-letter queue, leaving it where it is", async () => {
		store.sendMessage({ queueName: "remit-smtp-dlq", body: "send" });

		const result = await cli(["remit-smtp-dlq"]);

		assert.equal(result.code, 2);
		assert.match(result.err, /resend|deliver mail/);
		assert.equal(
			store.receiveMessages({ queueName: "remit-smtp", maxMessages: 10 })
				.length,
			0,
		);
	});

	it("offers a dead send three times to be settled, then sets it aside", () => {
		store.purgeQueue("remit-smtp-dlq");
		store.sendMessage({ queueName: "remit-smtp", body: "send", now: 0 });
		let now = 0;
		const deliveriesOn = (queueName: string): number =>
			Array.from({ length: 5 }).filter(() => {
				now += 1;
				const received = store.receiveMessages({
					queueName,
					maxMessages: 1,
					visibilityTimeoutSeconds: 0,
					now,
				});
				return received.length > 0;
			}).length;

		assert.equal(deliveriesOn("remit-smtp"), 3);
		assert.equal(deliveriesOn("remit-smtp-dlq"), 3);
		assert.equal(
			store.getQueueAttributes("remit-smtp-dlq-dlq")
				.approximateNumberOfMessages,
			1,
		);
	});

	it("sends the folder changes of the mailbox queue again, and nothing else there", async () => {
		const jobs = [
			'{"type":"EMPTY_TRASH"}',
			'{"type":"MAILBOX_CREATE"}',
			'{"type":"SYNC_MAILBOXES"}',
			"not JSON",
			'{"type":"MAILBOX_RENAME"}',
			'{"type":"MAILBOX_DELETE"}',
		];
		for (const body of jobs) {
			store.sendMessage({
				queueName: "remit-mailboxes-dlq.fifo",
				body,
				groupId: body,
				deduplicationId: body,
			});
		}

		const result = await cli(["remit-mailboxes-dlq.fifo"]);

		assert.equal(result.code, 0);
		assert.match(result.out, /Moved 3 message\(s\)/);
		assert.match(result.out, /Left 3 message\(s\) there .* Purge them/);
		assert.deepEqual(
			store
				.receiveMessages({ queueName: "remit-mailboxes.fifo", maxMessages: 10 })
				.map((message) => message.body),
			[jobs[1], jobs[4], jobs[5]],
		);
	});

	it("points a sync dead-letter queue at a purge instead", async () => {
		const result = await cli(["remit-messages-dlq.fifo"]);

		assert.equal(result.code, 2);
		assert.match(result.err, /Purge it instead/);
	});

	it("names the queues it redrives for any other name", async () => {
		const result = await cli(["remit-body"]);

		assert.equal(result.code, 2);
		assert.match(result.err, /it redrives remit-body-dlq/);
	});

	it("takes exactly one queue", async () => {
		assert.equal((await cli([])).code, 2);
		assert.equal(
			(await cli(["remit-body-dlq", "remit-flags-dlq.fifo"])).code,
			2,
		);
	});
});
