import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { _resetForTest, setClient } from "@remit/backend/client";
import type { Context, SQSBatchResponse, SQSEvent } from "aws-lambda";
import { handler, parseReceiveCount } from "./index.js";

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

it("leaves a failed change on the queue, and never a round that fetches mail", async (t) => {
	setClient({
		account: {
			get: async () => {
				throw new Error("the database is locked");
			},
		},
		providers: [],
	} as unknown as RemitClient);
	t.after(_resetForTest);
	const types = ["SYNC_MAILBOXES", "MOVE_MAIL", "SYNC_MESSAGES"];

	const { batchItemFailures } = (await handler(
		{
			Records: types.map((type) => ({
				messageId: type,
				body: JSON.stringify({ type, accountId: "anna" }),
				eventSourceARN: "remit-mailboxes.fifo",
			})),
		} as SQSEvent,
		{ functionName: "test" } as Context,
		() => {},
	)) as SQSBatchResponse;

	assert.deepEqual(batchItemFailures, [{ itemIdentifier: "MOVE_MAIL" }]);
});
