import assert from "node:assert/strict";
import { it } from "node:test";
import { inTurn } from "./in-turn.js";

it("goes on after work that failed, and keeps nothing once the last has ended", async () => {
	const turns = new Map<string, Promise<unknown>>();
	const order: string[] = [];
	const work = (what: string) => async () => {
		order.push(`${what} starts`);
		await new Promise(setImmediate);
		order.push(`${what} ends`);
		if (what === "first") throw new Error("the first failed");
		return what;
	};

	const results = await Promise.allSettled([
		inTurn(turns, "a", work("first")),
		inTurn(turns, "a", work("second")),
	]);

	assert.deepEqual(order, [
		"first starts",
		"first ends",
		"second starts",
		"second ends",
	]);
	assert.equal(results[0].status, "rejected");
	assert.deepEqual(results[1], { status: "fulfilled", value: "second" });
	assert.equal(turns.size, 0);
});
