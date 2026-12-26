import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { newerReleases } from "./newer-releases.mjs";

const root = mkdtempSync(join(tmpdir(), "newer-releases-"));
const remote = join(root, "remote");
const runner = join(root, "runner");
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd, ...args) =>
	execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
		{ cwd, stdio: "pipe" },
	);
const commit = (message) =>
	git(remote, "commit", "--quiet", "--allow-empty", "-m", message);

it("counts only what a newer commit of main released", () => {
	git(root, "init", "--quiet", "--initial-branch=main", remote);
	commit("one");
	git(remote, "tag", "@remit/a@1.0.0");
	git(root, "clone", "--quiet", remote, runner);
	assert.deepEqual(newerReleases(runner, "main"), []);

	commit("two");
	assert.deepEqual(newerReleases(runner, "main"), []);

	git(remote, "switch", "--quiet", "--create", "inbox");
	commit("prerelease");
	git(remote, "tag", "@remit/a@1.0.1-inbox.1");
	git(remote, "switch", "--quiet", "main");
	assert.deepEqual(newerReleases(runner, "main"), []);

	git(remote, "tag", "@remit/a@1.0.1");
	assert.deepEqual(newerReleases(runner, "main"), ["@remit/a@1.0.1"]);
});
