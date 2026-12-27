import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AccountService } from "@remit/domain-enums";
import { invitationSenderInEffect, planDeleteFanOut } from "./invitations.js";

describe("invitationSenderInEffect", () => {
	it("passes over a removed account, also when it is the chosen one", () => {
		const removed = {
			accountId: "removed",
			email: "",
			syncedServices: [AccountService.Mail],
			deletedAt: 1_700_000_000_000,
		};
		const living = {
			accountId: "living",
			email: "me@example.com",
			syncedServices: [AccountService.Mail],
		};
		assert.equal(
			invitationSenderInEffect([removed, living], "removed"),
			living,
		);
	});
});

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
