import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AccountService } from "@remit/domain-enums";
import { invitationSenderInEffect } from "./invitations.js";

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
