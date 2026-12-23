import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { releaseLine } from "./release-line.mjs";

const LIB = join(dirname(fileURLToPath(import.meta.url)), "summary-check.sh");

const bash = (script, ...args) =>
	execFileSync("bash", ["-c", script, "bash", LIB, ...args], {
		encoding: "utf8",
	}).trim();

const MAX = Number(bash('source "$1"; echo "$SUMMARY_MAX_LENGTH"'));

const lineOf = (subjects) => {
	const line = releaseLine(subjects, MAX);
	assert.equal(bash('source "$1"; validate_summary "$2"', line), "");
	return line;
};

describe("releaseLine", () => {
	it("shows a title without its type, scope and pull request", () => {
		assert.equal(
			lineOf(["fix(web)!: keep the draft when the phone locks (#12)"]),
			"Keep the draft when the phone locks",
		);
	});

	it("puts features before fixes and fixes before speed", () => {
		assert.equal(
			lineOf(["perf: load faster", "fix: send once", "feat: add labels"]),
			"Add labels; Send once; Load faster",
		);
	});

	it("leaves out work a person does not notice", () => {
		assert.equal(
			lineOf(["refactor(api): split a file", "fix: send once"]),
			"Send once",
		);
		assert.equal(
			lineOf(["refactor(api): split a file", "Merge something"]),
			"Small internal improvements",
		);
	});

	it("counts what does not fit", () => {
		const subjects = Array.from(
			{ length: 150 },
			(_, index) => `fix: change number ${index} of a long list of changes`,
		);
		assert.match(
			lineOf(subjects),
			/^Change number 0 of a long list of changes; .+; and 14\d more changes$/,
		);
	});

	it("skips a title that is too long when another one fits", () => {
		assert.equal(
			lineOf([`feat: ${"word ".repeat(60)}`, "fix: send once"]),
			"Send once; and 1 more change",
		);
	});

	it("cuts a title that is too long between two words", () => {
		assert.match(
			lineOf([`feat: ${"word ".repeat(60)}`]),
			/^Word( word)+\.\.\.$/,
		);
	});

	it("cuts a title that is one long word", () => {
		assert.equal(lineOf([`feat: ${"a".repeat(MAX + 1)}`]).length, MAX);
	});

	it("keeps a title of exactly the limit whole", () => {
		assert.equal(lineOf([`fix: ${"A".repeat(MAX)}`]), "A".repeat(MAX));
	});
});
