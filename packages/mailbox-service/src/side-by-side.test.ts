import assert from "node:assert/strict";
import { it } from "node:test";
import { sideBySide } from "./side-by-side.js";

it("handles ten at a time, and throws the first error once all have ended", async () => {
	const mails = Array.from({ length: 25 }, (_, index) => index);
	const ended: number[] = [];
	let running = 0;
	let most = 0;

	const handled = sideBySide(mails, async (mail) => {
		running += 1;
		most = Math.max(most, running);
		// The fourth fails long after the sixth has.
		for (let turn = mail === 3 ? 20 : 1; turn > 0; turn -= 1) {
			await new Promise(setImmediate);
		}
		running -= 1;
		ended.push(mail);
		if (mail === 3 || mail === 5) throw new Error(`mail ${mail} failed`);
	});

	await assert.rejects(handled, /mail 3 failed/);
	assert.equal(most, 10);
	assert.deepEqual(
		ended.toSorted((a, b) => a - b),
		mails,
	);
});
