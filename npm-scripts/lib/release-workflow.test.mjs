import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "release-workflow-"));
const calls = join(root, "calls");

// Stands in for gh: writes down each call and answers with what the test set.
const GH = `#!/usr/bin/env bash
echo "$*" >>"$CALLS"
case "$1 $2" in
"release list") [ "$PUBLISHED" != error ] || exit 1; printf '%s' "$PUBLISHED" ;;
"run list") printf '%s' "$RUN" ;;
"api --method") echo 77 ;;
esac
`;

const git = (...args) => execFileSync("git", args, { cwd: root });

const run = (script, args = [], env = {}) => {
	const { status, stderr } = spawnSync(
		"bash",
		[join(root, "npm-scripts", script), ...args],
		{
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				CALLS: calls,
				PATH: `${join(root, "bin")}:${process.env.PATH}`,
				PUBLISHED: "",
				RUN: "",
				...env,
			},
		},
	);
	return { status, stderr, calls: readFileSync(calls, "utf8") };
};

mkdirSync(join(root, "bin"));
mkdirSync(join(root, "npm-scripts"));
writeFileSync(join(root, "bin", "gh"), GH, { mode: 0o755 });
for (const script of ["release-check-ref.sh", "release-start.sh"]) {
	cpSync(join(SCRIPTS, script), join(root, "npm-scripts", script));
}
git("init", "--quiet");
git(
	"-c",
	"user.name=t",
	"-c",
	"user.email=t@example.invalid",
	"commit",
	"--quiet",
	"--allow-empty",
	"--message=start",
);
for (const tag of ["v0.9.0", "v0.10.0", "@remit/web@9.0.0"]) git("tag", tag);

beforeEach(() => writeFileSync(calls, ""));
after(() => rmSync(root, { recursive: true }));

describe("release-check-ref", () => {
	const check = (ref, published = "") =>
		run("release-check-ref.sh", [], { GITHUB_REF: ref, PUBLISHED: published });

	it("accepts a v tag without a published release", () => {
		assert.equal(check("refs/tags/v0.10.0").status, 0);
	});

	for (const ref of [
		"refs/heads/main",
		"refs/heads/v0.10.0",
		"refs/tags/@remit/web@9.0.0",
		"refs/tags/v0.10.0-rc.1",
	]) {
		it(`refuses ${ref}`, () => {
			const result = check(ref);
			assert.equal(result.status, 1);
			assert.match(result.stderr, /is not a vX\.Y\.Z tag/);
		});
	}

	it("refuses a tag that is published already", () => {
		const result = check("refs/tags/v0.10.0", "v0.10.0");
		assert.equal(result.status, 1);
		assert.match(result.stderr, /already published/);
	});

	it("refuses when the releases can't be read", () => {
		assert.notEqual(check("refs/tags/v0.10.0", "error").status, 0);
	});
});

describe("release-start", () => {
	it("starts Release on the newest v tag when it has no run", () => {
		const result = run("release-start.sh");
		assert.equal(result.status, 0);
		assert.match(result.calls, /release\.yml\/dispatches -f ref=v0\.10\.0 /);
		assert.doesNotMatch(result.calls, /run watch/);
	});

	it("starts nothing when the tag has a run", () => {
		const result = run("release-start.sh", [], { RUN: "42" });
		assert.equal(result.status, 0);
		assert.doesNotMatch(result.calls, /dispatches/);
	});

	it("waits for the run it found, or the one it started", () => {
		assert.match(
			run("release-start.sh", ["--wait"], { RUN: "42" }).calls,
			/run watch 42 /,
		);
		assert.match(run("release-start.sh", ["--wait"]).calls, /run watch 77 /);
	});
});
