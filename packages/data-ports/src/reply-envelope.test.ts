import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	forwardSubject,
	replyAllCopies,
	replyRecipients,
	replySubject,
	replyThread,
} from "./reply-envelope.js";

const at = (...emails: string[]) =>
	emails.map((normalizedEmail) => ({ normalizedEmail }));
const envelope = {
	from: at("dana@example.com"),
	replyTo: at(),
	to: at("Me@example.com", "sam@example.com"),
	cc: at("kim@example.com", "SAM@example.com", "dana@example.com"),
};
const reference = (
	referenceType: string,
	referenceOrder: number,
	messageIdValue: string,
) => ({ referenceType, referenceOrder, messageIdValue });

describe("whom an answer goes to", () => {
	it("is the sender, or the address the sender wants answers on", () => {
		assert.deepEqual(replyRecipients(envelope), at("dana@example.com"));
		assert.deepEqual(
			replyRecipients({ ...envelope, replyTo: at("team@example.com") }),
			at("team@example.com"),
		);
	});

	it("copies in everybody else once, and never the person answering", () => {
		assert.deepEqual(
			replyAllCopies(envelope, "me@example.com"),
			at("sam@example.com", "kim@example.com"),
		);
	});
});

describe("the subject of an answer", () => {
	it("gets its prefix once", () => {
		assert.equal(replySubject("Lunch"), "Re: Lunch");
		assert.equal(replySubject("RE: Lunch"), "RE: Lunch");
		assert.equal(forwardSubject("Lunch"), "Fwd: Lunch");
		assert.equal(forwardSubject("FW: Lunch"), "FW: Lunch");
	});
});

describe("the thread an answer joins", () => {
	it("is the chain of the parent with the parent at its end", () => {
		assert.deepEqual(
			replyThread("m3", [
				reference("references", 1, "m2"),
				reference("in_reply_to", 0, "other"),
				reference("references", 0, "m1"),
			]),
			{ inReplyTo: "m3", references: ["m1", "m2", "m3"] },
		);
	});

	it("falls back to In-Reply-To for a parent without references", () => {
		assert.deepEqual(
			replyThread("m2", [reference("in_reply_to", 0, "m1")]).references,
			["m1", "m2"],
		);
	});
});
