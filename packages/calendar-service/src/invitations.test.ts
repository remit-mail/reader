import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planDeleteFanOut } from "./invitations.js";

describe("planDeleteFanOut", () => {
	it("cancels the event for each guest when it is gone", () => {
		assert.deepEqual(
			planDeleteFanOut(true, ["ann@example.com", "ann@example.com"]),
			{
				method: "Cancel",
				recipients: ["ann@example.com"],
			},
		);
	});

	it("sends the shortened series when one occurrence goes", () => {
		assert.deepEqual(planDeleteFanOut(false, ["ann@example.com"]), {
			method: "Request",
			recipients: ["ann@example.com"],
		});
	});
});
