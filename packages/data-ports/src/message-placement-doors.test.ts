/**
 * Where a mail is and what waits for it, kept out of the general-purpose write by
 * the compiler. Those fields have writers of their own, which look at the row in the
 * same statement. `@ts-expect-error` is the assertion here: give `UpdateMessageInput`
 * one of these fields and the build fails.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { UpdateMessageInput } from "./types.js";

// @ts-expect-error `status` is a placement field
const status: UpdateMessageInput = { status: "moving" };

// @ts-expect-error `abandonedMutation` is a placement field
const abandonedMutation: UpdateMessageInput = { abandonedMutation: "delete" };

// @ts-expect-error `mailboxId` is a placement field
const mailboxId: UpdateMessageInput = { mailboxId: "mbx-1" };

// @ts-expect-error `uid` is a placement field
const uid: UpdateMessageInput = { uid: 42 };

// @ts-expect-error `originalMailboxId` is a placement field
const originalMailboxId: UpdateMessageInput = { originalMailboxId: "mbx-1" };

// Everything else about a message still goes through it, unchanged.
const ordinary: UpdateMessageInput = {
	bodyStorageKey: "s3://body",
	category: "personal",
	spamReport: { reportedAt: 0 },
};

test("the general-purpose write has no field that says where a mail is", () => {
	assert.equal(ordinary.category, "personal");
	assert.equal(
		[status, abandonedMutation, mailboxId, uid, originalMailboxId].length,
		5,
	);
});
