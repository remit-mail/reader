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
"run list") printf '%s' "$RUN" ;;
"api --method") echo 77 ;;
esac
`;

const git = (...args) => execFileSync("git", args, { cwd: root });

const run = (script, args = [], env = {}) => {
	const { status } = spawnSync(
		"bash",
		[join(root, "npm-scripts", script), ...args],
		{
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				CALLS: calls,
				PATH: `${join(root, "bin")}:${process.env.PATH}`,
				RUN: "",
				...env,
			},
		},
	);
	return { status, calls: readFileSync(calls, "utf8") };
};

mkdirSync(join(root, "bin"));
mkdirSync(join(root, "npm-scripts"));
writeFileSync(join(root, "bin", "gh"), GH, { mode: 0o755 });
cpSync(
	join(SCRIPTS, "release-start.sh"),
	join(root, "npm-scripts", "release-start.sh"),
);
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

describe("release-check-annotation", () => {
	for (const ref of [
		"refs/heads/main",
		"refs/heads/v0.10.0",
		"refs/tags/ui-v0.10.0",
		"refs/tags/v0.10.0-rc.1",
	]) {
		it(`refuses ${ref}`, () => {
			const { status, stderr } = spawnSync(
				"bash",
				[join(SCRIPTS, "release-check-annotation.sh")],
				{ encoding: "utf8", env: { ...process.env, GITHUB_REF: ref } },
			);
			assert.equal(status, 1);
			assert.match(stderr, /is not a vX\.Y\.Z tag/);
		});
	}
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
