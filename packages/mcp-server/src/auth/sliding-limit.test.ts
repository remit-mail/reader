import assert from "node:assert/strict";
import { it } from "node:test";
import { slidingLimit } from "./sliding-limit.js";

const RULE = { window: 60, max: 20 };

it("allows no more than the most in any window, however they are spread", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const limit = slidingLimit();
	for (const everyMs of [100, 1_000, 2_900, 3_100, 5_000]) {
		const allowed: number[] = [];
		for (let i = 0; i < 400; i += 1) {
			t.mock.timers.setTime(Date.now() + everyMs);
			const { allowed: isAllowed } = await limit.consume(`${everyMs}`, RULE);
			if (isAllowed) allowed.push(Date.now());
		}
		for (const start of allowed) {
			const inWindow = allowed.filter(
				(time) => time >= start && time < start + RULE.window * 1000,
			);
			assert.ok(inWindow.length <= RULE.max, `every ${everyMs} ms`);
		}
		if (everyMs > 3_000) assert.equal(allowed.length, 400);
	}
});

it("says when the next one is allowed, and counts each key apart", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const limit = slidingLimit();
	const one = { window: 60, max: 1 };
	assert.equal((await limit.consume("a", one)).allowed, true);
	t.mock.timers.setTime(20_000);
	assert.deepEqual(await limit.consume("a", one), {
		allowed: false,
		retryAfter: 40,
	});
	assert.equal((await limit.consume("b", one)).allowed, true);
	t.mock.timers.setTime(60_000);
	assert.equal((await limit.consume("a", one)).allowed, true);
});
