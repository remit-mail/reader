import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resultList } from "./pagination.js";

describe("resultList", () => {
	test("a full page yields a token and a short page does not", () => {
		assert.ok(resultList([1, 2], 2, { createdAt: 1 }).continuationToken);
		assert.equal(
			resultList([1], 2, { createdAt: 1 }).continuationToken,
			undefined,
		);
	});
});
