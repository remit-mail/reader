import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseJwtClaims } from "../index.js";

const encode = (value: string): string =>
	Buffer.from(value, "utf8").toString("base64url");

describe("parseJwtClaims", () => {
	test("reads the claims without checking the signature", () => {
		const claims = { sub: "12345", email: "alice@example.com" };

		assert.deepEqual(
			parseJwtClaims(`header.${encode(JSON.stringify(claims))}.signature`),
			claims,
		);
	});

	test("answers null for what is no readable JWT", () => {
		for (const token of [
			"not-a-jwt",
			"header.payload",
			`header.${encode("not json")}.signature`,
		]) {
			assert.equal(parseJwtClaims(token), null, token);
		}
	});
});
