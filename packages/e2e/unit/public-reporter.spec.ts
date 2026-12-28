import { expect, test } from "@playwright/test";
import type { TestCase, TestResult } from "@playwright/test/reporter";
import PublicReporter from "../src/public-reporter.js";

test("says which test failed and where, and nothing that the error quotes", () => {
	const lines: string[] = [];
	const reporter = new PublicReporter({
		write: (line) => {
			lines.push(line);
		},
	});
	const error = {
		message: "expected someone@remit.test",
		stack: "someone@remit.test",
		snippet: "someone@remit.test",
		location: {
			file: `${process.cwd()}/specs/sync.spec.ts`,
			line: 12,
			column: 1,
		},
	};
	reporter.onTestEnd(
		{ titlePath: () => ["", "", "sync.spec.ts", "syncs"] } as TestCase,
		{ status: "failed", duration: 2400, error, errors: [error] } as TestResult,
	);
	reporter.onError(error);

	expect(lines).toEqual([
		"failed (2 s) sync.spec.ts › syncs, at specs/sync.spec.ts:12",
		"failed outside a test, at specs/sync.spec.ts:12",
	]);
});
