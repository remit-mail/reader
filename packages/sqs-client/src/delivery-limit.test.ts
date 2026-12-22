import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SQSClient } from "@aws-sdk/client-sqs";
import { readDeliveryLimit } from "./delivery-limit.js";

const QUEUE_URL = "http://localhost:9324/000000000000/remit-test";

describe("readDeliveryLimit", () => {
	for (const [name, Attributes, expected] of [
		[
			"the redrive policy's limit",
			{ RedrivePolicy: '{"maxReceiveCount":4}' },
			4,
		],
		// Amazon SQS returns the number the way it was set, which can be a string.
		["a limit sent as text", { RedrivePolicy: '{"maxReceiveCount":"4"}' }, 4],
		["no limit without a policy", undefined, Number.POSITIVE_INFINITY],
	] as const) {
		it(`reads ${name}`, async (t) => {
			t.mock.method(SQSClient.prototype, "send", async () => ({ Attributes }));

			assert.equal(await readDeliveryLimit(QUEUE_URL), expected);
		});
	}
});
