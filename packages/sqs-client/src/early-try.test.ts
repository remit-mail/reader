import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { SQSClient } from "@aws-sdk/client-sqs";
import { readEarlyTry } from "./early-try.js";

/** How long a job is given back for after each of its failures. */
const givenBackFor = async (
	t: TestContext,
	limit: number,
): Promise<number[]> => {
	const seconds: number[] = [];
	// biome-ignore lint/suspicious/noExplicitAny: minimal SDK command shape
	t.mock.method(SQSClient.prototype, "send", async ({ input }: any) => {
		if (input.ReceiptHandle) seconds.push(input.VisibilityTimeout);
		return {
			Attributes: {
				VisibilityTimeout: "60",
				RedrivePolicy: JSON.stringify({ maxReceiveCount: limit }),
			},
		};
	});
	const giveBack = await readEarlyTry(
		new SQSClient({ region: "local" }),
		"http://localhost:9324/000000000000/test.fifo",
	);
	for (let receiveCount = 1; receiveCount <= limit; receiveCount += 1) {
		await giveBack({ receiptHandle: "receipt", receiveCount });
	}
	return seconds;
};

describe("readEarlyTry", () => {
	it("gives a job back for the queue's own time after its first failure only", async (t) => {
		assert.deepEqual(await givenBackFor(t, 4), [60]);
	});

	it("gives nothing back on a queue without a try to spare", async (t) => {
		assert.deepEqual(await givenBackFor(t, 3), []);
	});
});
