import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { SQSClient } from "@aws-sdk/client-sqs";
import { readEarlyTry } from "./early-try.js";

const HOLD_SECONDS = 300;

/** When a job that always fails is tried, in seconds, and `takes` that long. */
const triesOf = async (limit: number, takes: number): Promise<number[]> => {
	mock.timers.enable({ apis: ["Date"], now: 0 });
	let visibleAt = 0;
	const send = mock.method(
		SQSClient.prototype,
		"send",
		// biome-ignore lint/suspicious/noExplicitAny: minimal SDK command shape
		async (command: any) => {
			if (command.constructor.name === "ChangeMessageVisibilityCommand") {
				visibleAt = Date.now() + command.input.VisibilityTimeout * 1000;
				return {};
			}
			return {
				Attributes: {
					VisibilityTimeout: "60",
					RedrivePolicy: JSON.stringify({ maxReceiveCount: limit }),
				},
			};
		},
	);
	try {
		const giveBack = await readEarlyTry(
			new SQSClient({ region: "local" }),
			"http://localhost:9324/000000000000/test.fifo",
			HOLD_SECONDS,
		);
		const tries: number[] = [];
		while (tries.length < limit) {
			tries.push(Date.now() / 1000);
			visibleAt = Date.now() + HOLD_SECONDS * 1000;
			mock.timers.tick(takes * 1000);
			await giveBack({
				receiptHandle: "receipt",
				receiveCount: tries.length,
				firstReceivedAt: 0,
			});
			mock.timers.tick(Math.max(0, visibleAt - Date.now()));
		}
		return tries;
	} finally {
		send.mock.restore();
		mock.timers.reset();
	}
};

describe("readEarlyTry", () => {
	it("adds a try after the queue's own time and keeps the others", async () => {
		assert.deepEqual(await triesOf(4, 1), [0, 60, 300, 600]);
	});

	it("keeps the last try as late for a job that takes long to fail", async () => {
		assert.deepEqual(await triesOf(4, 90), [0, 90, 300, 600]);
	});

	it("leaves the tries as they are on a queue without one to spare", async () => {
		assert.deepEqual(await triesOf(3, 1), [0, 300, 600]);
	});
});
