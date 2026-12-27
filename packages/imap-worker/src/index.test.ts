import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { SQSClient } from "@aws-sdk/client-sqs";
import { defaultImapWorkerConfig, type ProcessContext } from "./context.js";
import { contextFor, parseReceiveCount } from "./index.js";

describe("parseReceiveCount — SQS ApproximateReceiveCount parsing", () => {
	it("parses the raw string attribute", () => {
		assert.equal(parseReceiveCount("1"), 1);
		assert.equal(parseReceiveCount("3"), 3);
	});

	it("defaults to 1 when the attribute is missing", () => {
		// A record with no attribute (e.g. an older local harness) is treated as
		// a first attempt, not fast-forwarded into retry-exhaustion handling.
		assert.equal(parseReceiveCount(undefined), 1);
	});

	it("defaults to 1 on a non-numeric or non-positive value", () => {
		assert.equal(parseReceiveCount("not-a-number"), 1);
		assert.equal(parseReceiveCount("0"), 1);
		assert.equal(parseReceiveCount("-1"), 1);
	});
});

describe("contextFor", () => {
	it("lets a move settle on the last try of the queue it came from", async (t) => {
		t.after(() => mock.restoreAll());
		mock.method(SQSClient.prototype, "send", async () => ({
			Attributes: { RedrivePolicy: JSON.stringify({ maxReceiveCount: 4 }) },
		}));
		const ctx = { config: defaultImapWorkerConfig } as ProcessContext;
		const triesOn = async (queue: string) =>
			(await contextFor(queue, ctx)).config.attempts.messageMove;

		assert.equal(await triesOn("test-mailboxes"), 4);
		assert.equal(await triesOn("test-message-mgmt"), 3);
	});
});
