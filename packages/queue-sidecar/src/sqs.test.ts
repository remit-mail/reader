import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	CreateQueueCommand,
	DeleteMessageCommand,
	GetQueueAttributesCommand,
	PurgeQueueCommand,
	ReceiveMessageCommand,
	SendMessageBatchCommand,
	SendMessageCommand,
	SQSClient,
	StartMessageMoveTaskCommand,
} from "@aws-sdk/client-sqs";
import { AwsQueryProtocol } from "@aws-sdk/core/protocols";
import { readDeliveryLimit } from "@remit/sqs-client/delivery-limit";
import { runQueuePoller } from "@remit/sqs-client/poller";
import { bootstrapQueues, parseQueuesConfig } from "./queues-config.js";
import { createSidecarServer } from "./server.js";
import { QueueStore } from "./store.js";

const tmpRoot = join(
	fileURLToPath(new URL(".", import.meta.url)),
	"..",
	".tmp",
	"sqs",
);

const config = parseQueuesConfig({
	queues: [
		{
			name: "sync.fifo",
			fifo: true,
			visibilityTimeoutSeconds: 30,
			deadLetter: { name: "sync-dlq.fifo", maxReceiveCount: 3 },
		},
		{ name: "sync-dlq.fifo", fifo: true, visibilityTimeoutSeconds: 30 },
		{
			name: "work",
			visibilityTimeoutSeconds: 1,
			deadLetter: { name: "work-dlq", maxReceiveCount: 2 },
		},
		{ name: "work-dlq", visibilityTimeoutSeconds: 30 },
		{
			name: "folders.fifo",
			fifo: true,
			visibilityTimeoutSeconds: 1,
			deadLetter: { name: "folders-dlq.fifo", maxReceiveCount: 4 },
		},
		{ name: "folders-dlq.fifo", fifo: true, visibilityTimeoutSeconds: 30 },
	],
});

interface Harness {
	client: SQSClient;
	baseUrl: string;
	queueUrl: (name: string) => string;
	restart: () => Promise<void>;
	stop: () => Promise<void>;
	dbPath: string;
}

const listen = (server: Server, port = 0): Promise<number> =>
	new Promise((resolve) => {
		server.listen(port, "127.0.0.1", () => {
			resolve((server.address() as AddressInfo).port);
		});
	});

const startHarness = async (): Promise<Harness> => {
	mkdirSync(tmpRoot, { recursive: true });
	const dir = mkdtempSync(join(tmpRoot, "sqs-"));
	const dbPath = join(dir, "queue.db");

	let store = new QueueStore(dbPath);
	bootstrapQueues(store, config);
	let server = createSidecarServer({ store, longPollIntervalMs: 25 });
	let port = await listen(server);

	const baseUrl = () => `http://127.0.0.1:${port}`;
	const client = new SQSClient({
		endpoint: baseUrl(),
		protocol: AwsQueryProtocol,
		region: "local",
		credentials: { accessKeyId: "local", secretAccessKey: "local" },
		maxAttempts: 3,
	});

	const closeServer = (): Promise<void> =>
		new Promise((resolve) => server.close(() => resolve()));

	return {
		client,
		get baseUrl() {
			return baseUrl();
		},
		queueUrl: (name) => `${baseUrl()}/000000000000/${name}`,
		restart: async () => {
			await closeServer();
			store.close();
			store = new QueueStore(dbPath);
			server = createSidecarServer({ store, longPollIntervalMs: 25 });
			port = await listen(server, port);
		},
		stop: async () => {
			await closeServer();
			store.close();
		},
		dbPath,
	};
};

describe("SQS wire protocol via the AWS SDK", () => {
	let h: Harness;

	before(async () => {
		h = await startHarness();
	});

	after(async () => {
		await h.stop();
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	it("creates a queue and returns its URL", async () => {
		const result = await h.client.send(
			new CreateQueueCommand({
				QueueName: "sync.fifo",
				Attributes: { FifoQueue: "true" },
			}),
		);
		assert.equal(result.QueueUrl, h.queueUrl("sync.fifo"));
	});

	it("sends and receives a message through the SDK", async () => {
		const url = h.queueUrl("sync.fifo");
		const sent = await h.client.send(
			new SendMessageCommand({
				QueueUrl: url,
				MessageBody: "hello world",
				MessageGroupId: "g-send",
				MessageDeduplicationId: "d-send",
			}),
		);
		assert.ok(sent.MessageId);
		assert.equal(sent.MD5OfMessageBody, "5eb63bbbe01eeed093cb22bb8f5acdc3");

		const received = await h.client.send(
			new ReceiveMessageCommand({
				QueueUrl: url,
				MaxNumberOfMessages: 10,
				WaitTimeSeconds: 2,
			}),
		);
		assert.equal(received.Messages?.length, 1);
		assert.equal(received.Messages?.[0].Body, "hello world");

		await h.client.send(
			new DeleteMessageCommand({
				QueueUrl: url,
				ReceiptHandle: received.Messages?.[0].ReceiptHandle,
			}),
		);
	});

	it("preserves FIFO order within a message group", async () => {
		const url = h.queueUrl("sync.fifo");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		for (const body of ["one", "two", "three"]) {
			await h.client.send(
				new SendMessageCommand({
					QueueUrl: url,
					MessageBody: body,
					MessageGroupId: "ordered",
					MessageDeduplicationId: `order-${body}`,
				}),
			);
		}

		const bodies: string[] = [];
		for (let i = 0; i < 3; i += 1) {
			const received = await h.client.send(
				new ReceiveMessageCommand({
					QueueUrl: url,
					MaxNumberOfMessages: 10,
					WaitTimeSeconds: 2,
				}),
			);
			assert.equal(received.Messages?.length, 1);
			const message = received.Messages?.[0];
			if (!message?.Body || !message.ReceiptHandle)
				throw new Error("no message");
			bodies.push(message.Body);
			await h.client.send(
				new DeleteMessageCommand({
					QueueUrl: url,
					ReceiptHandle: message.ReceiptHandle,
				}),
			);
		}
		assert.deepEqual(bodies, ["one", "two", "three"]);
	});

	it("sends a batch and reports per-entry ids", async () => {
		const url = h.queueUrl("sync.fifo");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		const result = await h.client.send(
			new SendMessageBatchCommand({
				QueueUrl: url,
				Entries: [
					{
						Id: "a",
						MessageBody: "batch-a",
						MessageGroupId: "batch",
						MessageDeduplicationId: "batch-a",
					},
					{
						Id: "b",
						MessageBody: "batch-b",
						MessageGroupId: "batch",
						MessageDeduplicationId: "batch-b",
					},
				],
			}),
		);
		assert.equal(result.Successful?.length, 2);
		assert.deepEqual(result.Successful?.map((e) => e.Id).sort(), ["a", "b"]);
	});

	it("returns per-entry failures for a partially invalid batch", async () => {
		const url = h.queueUrl("sync.fifo");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		const result = await h.client.send(
			new SendMessageBatchCommand({
				QueueUrl: url,
				Entries: [
					{
						Id: "good",
						MessageBody: "ok",
						MessageGroupId: "g",
						MessageDeduplicationId: "good-1",
					},
					// No MessageGroupId on a FIFO queue — SQS rejects this entry,
					// the valid one still lands.
					{ Id: "bad", MessageBody: "no-group" },
				],
			}),
		);
		assert.equal(result.Successful?.length, 1);
		assert.equal(result.Successful?.[0].Id, "good");
		assert.equal(result.Failed?.length, 1);
		assert.equal(result.Failed?.[0].Id, "bad");
		assert.equal(result.Failed?.[0].Code, "MissingParameter");
		assert.equal(result.Failed?.[0].SenderFault, true);
	});

	it("rejects a FIFO SendMessage without a MessageGroupId", async () => {
		const url = h.queueUrl("sync.fifo");
		await assert.rejects(
			h.client.send(
				new SendMessageCommand({ QueueUrl: url, MessageBody: "no-group" }),
			),
			(error: Error) => {
				assert.match(`${error.name} ${error.message}`, /MissingParameter/);
				return true;
			},
		);
	});

	it("holds back a message that is sent with a delay", async () => {
		const url = h.queueUrl("work");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		await h.client.send(
			new SendMessageCommand({
				QueueUrl: url,
				MessageBody: "later",
				DelaySeconds: 1,
			}),
		);
		const receive = async (WaitTimeSeconds: number) =>
			(
				await h.client.send(
					new ReceiveMessageCommand({ QueueUrl: url, WaitTimeSeconds }),
				)
			).Messages?.length ?? 0;

		assert.equal(await receive(0), 0);
		assert.equal(await receive(3), 1);
	});

	it("redelivers after the visibility timeout and reports the receive count", async () => {
		const url = h.queueUrl("work");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		await h.client.send(
			new SendMessageCommand({ QueueUrl: url, MessageBody: "retry-me" }),
		);

		const first = await h.client.send(
			new ReceiveMessageCommand({
				QueueUrl: url,
				MaxNumberOfMessages: 1,
				WaitTimeSeconds: 2,
				MessageSystemAttributeNames: ["ApproximateReceiveCount"],
			}),
		);
		assert.equal(first.Messages?.length, 1);
		assert.equal(first.Messages?.[0].Attributes?.ApproximateReceiveCount, "1");

		await delay(1500);

		const second = await h.client.send(
			new ReceiveMessageCommand({
				QueueUrl: url,
				MaxNumberOfMessages: 1,
				WaitTimeSeconds: 2,
				MessageSystemAttributeNames: ["ApproximateReceiveCount"],
			}),
		);
		assert.equal(second.Messages?.length, 1);
		assert.equal(second.Messages?.[0].Attributes?.ApproximateReceiveCount, "2");
		assert.equal(second.Messages?.[0].Body, "retry-me");
	});

	it("redrives a poison message to the DLQ after maxReceiveCount", async () => {
		const url = h.queueUrl("work");
		const dlqUrl = h.queueUrl("work-dlq");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		await h.client.send(new PurgeQueueCommand({ QueueUrl: dlqUrl }));
		await h.client.send(
			new SendMessageCommand({ QueueUrl: url, MessageBody: "poison" }),
		);

		for (let attempt = 1; attempt <= 2; attempt += 1) {
			const received = await h.client.send(
				new ReceiveMessageCommand({
					QueueUrl: url,
					MaxNumberOfMessages: 1,
					WaitTimeSeconds: 2,
				}),
			);
			assert.equal(received.Messages?.length, 1, `delivery ${attempt}`);
			await delay(1200);
		}

		const drained = await h.client.send(
			new ReceiveMessageCommand({
				QueueUrl: url,
				MaxNumberOfMessages: 1,
				WaitTimeSeconds: 1,
			}),
		);
		assert.equal(drained.Messages?.length ?? 0, 0, "source queue is empty");

		const dlq = await h.client.send(
			new ReceiveMessageCommand({
				QueueUrl: dlqUrl,
				MaxNumberOfMessages: 1,
				WaitTimeSeconds: 2,
			}),
		);
		assert.equal(dlq.Messages?.length, 1);
		assert.equal(dlq.Messages?.[0].Body, "poison");
	});

	it("moves a dead-lettered message back to its source with a fresh budget", async () => {
		const url = h.queueUrl("work");
		const dlqUrl = h.queueUrl("work-dlq");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		await h.client.send(new PurgeQueueCommand({ QueueUrl: dlqUrl }));
		await h.client.send(
			new SendMessageCommand({ QueueUrl: url, MessageBody: "stranded" }),
		);
		for (let attempt = 1; attempt <= 2; attempt += 1) {
			await h.client.send(
				new ReceiveMessageCommand({ QueueUrl: url, WaitTimeSeconds: 2 }),
			);
			await delay(1200);
		}
		await h.client.send(
			new ReceiveMessageCommand({ QueueUrl: url, WaitTimeSeconds: 1 }),
		);

		const task = await h.client.send(
			new StartMessageMoveTaskCommand({
				SourceArn: "arn:aws:sqs:local:000000000000:work-dlq",
			}),
		);

		assert.ok(task.TaskHandle);
		const dlqDepth = await h.client.send(
			new GetQueueAttributesCommand({
				QueueUrl: dlqUrl,
				AttributeNames: ["ApproximateNumberOfMessages"],
			}),
		);
		assert.equal(dlqDepth.Attributes?.ApproximateNumberOfMessages, "0");
		const redelivered = await h.client.send(
			new ReceiveMessageCommand({
				QueueUrl: url,
				WaitTimeSeconds: 2,
				MessageSystemAttributeNames: ["ApproximateReceiveCount"],
			}),
		);
		assert.equal(redelivered.Messages?.[0]?.Body, "stranded");
		assert.equal(
			redelivered.Messages?.[0]?.Attributes?.ApproximateReceiveCount,
			"1",
		);
	});

	it("refuses to move messages out of a queue that does not exist", async () => {
		await assert.rejects(
			h.client.send(
				new StartMessageMoveTaskCommand({
					SourceArn: "arn:aws:sqs:local:000000000000:nowhere-dlq",
				}),
			),
			/does not exist/,
		);
	});

	it("reports queue attributes for DLQ depth monitoring", async () => {
		const url = h.queueUrl("sync.fifo");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		await h.client.send(
			new SendMessageCommand({
				QueueUrl: url,
				MessageBody: "depth",
				MessageGroupId: "g",
				MessageDeduplicationId: "depth-1",
			}),
		);
		const attributes = await h.client.send(
			new GetQueueAttributesCommand({
				QueueUrl: url,
				AttributeNames: ["All"],
			}),
		);
		assert.equal(attributes.Attributes?.ApproximateNumberOfMessages, "1");
		assert.equal(attributes.Attributes?.FifoQueue, "true");
	});

	it("tells a worker each queue's own delivery limit, and refuses a queue without one", async () => {
		Object.assign(process.env, {
			AWS_REGION: "local",
			SQS_ACCESS_KEY_ID: "local",
			SQS_SECRET_ACCESS_KEY: "local",
		});

		assert.equal(await readDeliveryLimit(h.queueUrl("sync.fifo")), 3);
		assert.equal(await readDeliveryLimit(h.queueUrl("work")), 2);
		await assert.rejects(
			readDeliveryLimit(h.queueUrl("work-dlq")),
			/has no redrive policy/,
		);
	});

	it("runs the next job of an account soon after a job that failed once", async () => {
		const url = h.queueUrl("folders.fifo");
		for (const body of ["fails once", "next"]) {
			await h.client.send(
				new SendMessageCommand({
					QueueUrl: url,
					MessageBody: body,
					MessageGroupId: "anna",
					MessageDeduplicationId: body,
				}),
			);
		}
		const ran: string[] = [];
		const startedAt = Date.now();

		await runQueuePoller({
			targets: [
				{
					queueUrl: url,
					functionName: "test",
					triesEarly: true,
					visibilityTimeoutSeconds: 60,
					handler: async ({ Records: [record] }) => {
						ran.push(record.body);
						if (record.body === "next") process.emit("SIGWINCH", "SIGWINCH");
						return {
							batchItemFailures:
								ran.length === 1 ? [{ itemIdentifier: record.messageId }] : [],
						};
					},
				},
			],
			log: { info: () => {}, error: () => {} },
			signals: ["SIGWINCH"],
		});

		assert.deepEqual(ran, ["fails once", "fails once", "next"]);
		const waited = Date.now() - startedAt;
		assert.ok(waited >= 900 && waited < 10_000, `waited ${waited} ms`);
	});

	it("keeps enqueued messages across a sidecar restart", async () => {
		const url = h.queueUrl("sync.fifo");
		await h.client.send(new PurgeQueueCommand({ QueueUrl: url }));
		await h.client.send(
			new SendMessageCommand({
				QueueUrl: url,
				MessageBody: "survive-restart",
				MessageGroupId: "durable",
				MessageDeduplicationId: "durable-1",
			}),
		);

		await h.restart();

		const received = await h.client.send(
			new ReceiveMessageCommand({
				QueueUrl: url,
				MaxNumberOfMessages: 10,
				WaitTimeSeconds: 2,
			}),
		);
		assert.equal(received.Messages?.length, 1);
		assert.equal(received.Messages?.[0].Body, "survive-restart");
	});
});

const delay = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));
