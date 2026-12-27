import assert from "node:assert/strict";
import { test } from "node:test";
import {
	abandonedMutationOf,
	hasAbandonedDelete,
	hasAbandonedMove,
} from "./message-settlement.js";

test("tells a move that was not made from a delete that was not made", () => {
	const answers = (["none", "move", "delete"] as const).map(
		(abandonedMutation) => {
			const message = { abandonedMutation };
			return [
				abandonedMutationOf(message),
				hasAbandonedMove(message),
				hasAbandonedDelete(message),
			];
		},
	);
	assert.deepEqual(answers, [
		["none", false, false],
		["move", true, false],
		["delete", false, true],
	]);
});
