import assert from "node:assert/strict";
import { it } from "node:test";
import type { SendMessageContext } from "./handlers/send-message.js";
import { processDeadLetter } from "./processor.js";

it("does not take a dead letter it cannot settle for a settled one", async () => {
	await assert.rejects(
		() =>
			processDeadLetter(
				{
					type: "PROCESS_OUTBOX",
					accountId: "acc-1",
					eventId: "evt-1",
					timestamp: 0,
				},
				{} as SendMessageContext,
			),
		/PROCESS_OUTBOX/,
	);
});
