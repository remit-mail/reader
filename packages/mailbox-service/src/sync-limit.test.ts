import assert from "node:assert/strict";
import { test } from "node:test";
import { syncLimitFrom } from "./sync-limit.js";

const day = (at: Date | number | undefined): string =>
	new Date(at ?? Number.NaN).toISOString();

test("a limit begins at midnight UTC, and the server is asked for a day more", () => {
	const limit = syncLimitFrom(3, Date.parse("2026-12-27T23:59:59+01:00"));

	assert.equal(day(limit?.from), "2026-09-27T00:00:00.000Z");
	assert.equal(day(limit?.askSince), "2026-09-26T00:00:00.000Z");
	assert.equal(day(limit?.tooOldBefore), "2026-09-25T00:00:00.000Z");
});

test("a day that the month doesn't have becomes its last day", () => {
	for (const [now, months, from] of [
		["2026-05-31", 3, "2026-02-28"],
		["2028-02-29", 12, "2027-02-28"],
		["2026-01-31", 2, "2025-11-30"],
		["2026-03-01", 600, "1976-03-01"],
	] as const) {
		const limit = syncLimitFrom(months, Date.parse(now));
		assert.equal(day(limit?.from).slice(0, 10), from);
	}
});

test("0 months is all mail", () => {
	assert.equal(syncLimitFrom(0, Date.now()), undefined);
});
