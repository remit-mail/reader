import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it, mock } from "node:test";
import {
	ReceiveMessageCommand,
	SendMessageBatchCommand,
	SendMessageCommand,
	SQSClient,
} from "@aws-sdk/client-sqs";
import { AwsQueryProtocol } from "@aws-sdk/core/protocols";
import {
	createFifoQueueProducer,
	createSqsClient,
	createStandardQueueProducer,
	isLocalEndpoint,
} from "./producer.js";

// The queue URL a self-hosted compose stack hands its workers: a plain
// http:// URL addressing the queue container by name, never "localhost".
const composeQueueUrl = "http://queue:9324/000000000000/mailboxes";
const awsQueueUrl =
	"https://sqs.eu-west-1.amazonaws.com/123456789012/remit-dev-mailboxes.fifo";

const usesQueryProtocol = (client: SQSClient): boolean =>
	client.config.protocol instanceof AwsQueryProtocol;

const resolvedEndpoint = async (
	client: SQSClient,
): Promise<string | undefined> => {
	const { endpoint } = client.config;
	if (!endpoint) return undefined;
	const resolved = await endpoint();
	return `${resolved.protocol}//${resolved.hostname}:${resolved.port}`;
};

describe("isLocalEndpoint", () => {
	it("treats a non-localhost http:// queue URL as local", () => {
		assert.equal(isLocalEndpoint(composeQueueUrl), true);
	});

	it("treats http://localhost as local", () => {
		assert.equal(
			isLocalEndpoint("http://localhost:9324/000000000000/mailboxes"),
			true,
		);
	});

	it("treats https://localhost as local", () => {
		assert.equal(
			isLocalEndpoint("https://localhost:9324/000000000000/mailboxes"),
			true,
		);
	});

	it("treats a real SQS queue URL as remote", () => {
		assert.equal(isLocalEndpoint(awsQueueUrl), false);
	});

	// A prefix match on "https://localhost" reads all of these as local. The
	// host is localhost in none of them.
	it("treats an https host that merely starts with localhost as remote", () => {
		assert.equal(isLocalEndpoint("https://localhost.example.com/0/q"), false);
		assert.equal(
			isLocalEndpoint("https://localhost-queue.example.com/0/q"),
			false,
		);
	});

	it("treats an https URL with localhost in the userinfo as remote", () => {
		assert.equal(isLocalEndpoint("https://localhost@example.com/0/q"), false);
		assert.equal(
			isLocalEndpoint("https://localhost:pass@example.com/0/q"),
			false,
		);
	});

	// The mirror image: a prefix match misses these, and they are local.
	it("treats a loopback https URL carrying credentials as local", () => {
		assert.equal(isLocalEndpoint("https://user:pass@localhost/0/q"), true);
	});

	it("ignores scheme case", () => {
		assert.equal(isLocalEndpoint("HTTP://queue:9324/0/q"), true);
		assert.equal(isLocalEndpoint("HtTpS://localhost:9324/0/q"), true);
	});

	it("treats loopback addresses over https as local", () => {
		assert.equal(isLocalEndpoint("https://127.0.0.1:9324/0/q"), true);
		assert.equal(isLocalEndpoint("https://[::1]:9324/0/q"), true);
	});

	it("treats any http URL as local regardless of host, port, or credentials", () => {
		assert.equal(isLocalEndpoint("http://queue/0/q"), true);
		assert.equal(isLocalEndpoint("http://user:pass@queue:9324/0/q"), true);
		assert.equal(isLocalEndpoint("http://example.com/0/q"), true);
	});

	// Must not throw: several callers construct their client at module load, so
	// a throw here would take the worker down at import.
	it("treats an unparseable queue URL as remote without throwing", () => {
		assert.equal(isLocalEndpoint(""), false);
		assert.equal(isLocalEndpoint("not a url"), false);
		assert.equal(isLocalEndpoint("queue:9324/0/q"), false);
		assert.equal(isLocalEndpoint("//queue:9324/0/q"), false);
	});
});

describe("createSqsClient", () => {
	// Regression (self-host stack): a queue URL of http://queue:9324/... used to
	// fall through to the AWS JSON protocol, so every send hit the local queue
	// server with a body it cannot parse and mail never synced.
	it("selects the query protocol for a non-localhost http:// queue URL", async () => {
		const client = createSqsClient({ queueUrl: composeQueueUrl });
		assert.equal(usesQueryProtocol(client), true);
		assert.equal(await resolvedEndpoint(client), "http://queue:9324");
	});

	it("selects the query protocol for a localhost queue URL", () => {
		const client = createSqsClient({
			queueUrl: "http://localhost:9324/000000000000/mailboxes",
		});
		assert.equal(usesQueryProtocol(client), true);
	});

	it("leaves the default protocol and endpoint for a real AWS queue URL", async () => {
		const client = createSqsClient({ queueUrl: awsQueueUrl });
		assert.equal(usesQueryProtocol(client), false);
		assert.equal(await resolvedEndpoint(client), undefined);
	});

	it("does not throw when the queue URL is unparseable", async () => {
		const client = createSqsClient({ queueUrl: "not a url" });
		assert.equal(usesQueryProtocol(client), false);
		assert.equal(await resolvedEndpoint(client), undefined);
	});

	it("accepts an explicit endpoint override", async () => {
		const client = createSqsClient({
			queueUrl: composeQueueUrl,
			endpoint: "http://custom-endpoint:1234",
		});
		assert.equal(usesQueryProtocol(client), true);
		assert.equal(await resolvedEndpoint(client), "http://custom-endpoint:1234");
	});

	it("uses localCredentials only for a local endpoint", async () => {
		const local = createSqsClient({
			queueUrl: composeQueueUrl,
			localCredentials: { accessKeyId: "local", secretAccessKey: "local" },
			env: {},
		});
		assert.equal((await local.config.credentials()).accessKeyId, "local");

		const remote = createSqsClient({
			queueUrl: awsQueueUrl,
			localCredentials: { accessKeyId: "local", secretAccessKey: "local" },
			env: { SQS_ACCESS_KEY_ID: "real", SQS_SECRET_ACCESS_KEY: "real" },
		});
		assert.equal((await remote.config.credentials()).accessKeyId, "real");
	});
});

describe("createSqsClient request timeout", () => {
	it("fails a receive the queue server never answers", async () => {
		const server = createServer(() => {});
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const { port } = server.address() as AddressInfo;
		const queueUrl = `http://127.0.0.1:${port}/000000000000/hung`;
		const client = createSqsClient({
			queueUrl,
			requestTimeoutMs: 100,
			localCredentials: { accessKeyId: "test", secretAccessKey: "test" },
		});

		try {
			await assert.rejects(
				() => client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl })),
				{ name: "TimeoutError" },
			);
		} finally {
			client.destroy();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

const recordingClient = (
	answer: (command: object) => object,
): { sent: object[] } => {
	const sent: object[] = [];
	mock.method(SQSClient.prototype, "send", async (command: object) => {
		sent.push(command);
		return answer(command);
	});
	return { sent };
};

const message = {
	body: { type: "PING", accountId: "acc-1" },
	groupId: "acc-1",
	deduplicationId: "evt-1",
};

describe("createStandardQueueProducer", () => {
	afterEach(() => mock.restoreAll());

	it("sends only the body", async () => {
		const { sent } = recordingClient(() => ({}));
		await createStandardQueueProducer({ queueUrl: composeQueueUrl }).send({
			body: message.body,
		});

		assert.ok(sent[0] instanceof SendMessageCommand);
		assert.deepEqual(sent[0].input, {
			QueueUrl: composeQueueUrl,
			MessageBody: JSON.stringify(message.body),
		});
	});

	it("asks the queue to hold back each message when it has a delay", async () => {
		const { sent } = recordingClient(() => ({ Successful: [] }));
		const producer = createStandardQueueProducer({
			queueUrl: composeQueueUrl,
			delaySeconds: 60,
		});
		await producer.send({ body: message.body });
		await producer.sendBatch([{ body: message.body }]);

		const [single, batch] = sent;
		assert.ok(single instanceof SendMessageCommand);
		assert.equal(single.input.DelaySeconds, 60);
		assert.ok(batch instanceof SendMessageBatchCommand);
		assert.equal(batch.input.Entries?.[0].DelaySeconds, 60);
	});

	it("reports nothing refused when the batch is accepted whole", async () => {
		recordingClient(() => ({ Successful: [] }));
		const result = await createStandardQueueProducer({
			queueUrl: composeQueueUrl,
		}).sendBatch([{ body: message.body }]);
		assert.equal(result.refused.size, 0);
	});
});

describe("createFifoQueueProducer", () => {
	afterEach(() => mock.restoreAll());

	it("sends the body with its group and deduplication id", async () => {
		const { sent } = recordingClient(() => ({}));
		await createFifoQueueProducer({ queueUrl: awsQueueUrl }).send(message);

		assert.equal(sent.length, 1);
		assert.ok(sent[0] instanceof SendMessageCommand);
		assert.deepEqual(sent[0].input, {
			QueueUrl: awsQueueUrl,
			MessageBody: JSON.stringify(message.body),
			MessageGroupId: "acc-1",
			MessageDeduplicationId: "evt-1",
		});
	});

	it("reports the entries a batch send refused by their position", async () => {
		const { sent } = recordingClient(() => ({
			Successful: [{ Id: "0" }],
			Failed: [{ Id: "1", Code: "InvalidParameterValue", SenderFault: true }],
		}));
		const second = { ...message, deduplicationId: "evt-2" };
		const result = await createFifoQueueProducer({
			queueUrl: awsQueueUrl,
		}).sendBatch([message, second]);

		assert.deepEqual([...result.refused], [1]);
		assert.ok(sent[0] instanceof SendMessageBatchCommand);
		assert.deepEqual(sent[0].input.Entries, [
			{
				Id: "0",
				MessageBody: JSON.stringify(message.body),
				MessageGroupId: "acc-1",
				MessageDeduplicationId: "evt-1",
			},
			{
				Id: "1",
				MessageBody: JSON.stringify(second.body),
				MessageGroupId: "acc-1",
				MessageDeduplicationId: "evt-2",
			},
		]);
	});
});
