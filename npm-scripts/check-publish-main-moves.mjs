// Releases four small packages with the real semantic-release, from a
// repository on disk, while main moves on after the first one. It needs the
// installed tools, so the publish dry run starts it and not test:scripts.
//
// semantic-release is a copy, changed by the script publish.yml runs. An
// update that the script no longer fits therefore fails in its own pull request.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "publish-main-moves-"));
after(() => rmSync(root, { recursive: true, force: true }));

const COPIED = ["semantic-release", "@anolilab"];
const PACKAGES = {
	a: {},
	b: { "@t/a": "1.0.0" },
	c: { "@t/b": "1.0.0" },
	d: {},
};

const env = {
	PATH: process.env.PATH,
	HOME: root,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
	GITHUB_ACTIONS: "true",
	GITHUB_EVENT_NAME: "push",
	GITHUB_REF: "refs/heads/main",
};

// Runs once, after the first package is published.
const PLUGIN = `
import { execSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
export const publish = () => {
	if (existsSync(process.env.MOVED)) return;
	writeFileSync(process.env.MOVED, "");
	execSync(process.env.AFTER_FIRST, { stdio: "pipe" });
};
`;

const RUN = `
import multiSemanticRelease from "@anolilab/multi-semantic-release";
await multiSemanticRelease(
	null,
	{
		plugins: [
			["@semantic-release/commit-analyzer", { preset: "conventionalcommits" }],
			process.env.PLUGIN,
		],
		repositoryUrl: process.env.REMOTE,
	},
	{ cwd: process.cwd(), env: process.env },
	{ branches: ["main"], deps: { bump: "override" } },
);
`;

const setUp = (name, { patched }) => {
	const dir = join(root, name);
	const modules = join(dir, "node_modules");
	mkdirSync(modules, { recursive: true });
	for (const entry of readdirSync(join(repoRoot, "node_modules"))) {
		const from = join(repoRoot, "node_modules", entry);
		if (COPIED.includes(entry))
			cpSync(from, join(modules, entry), { recursive: true });
		else symlinkSync(from, join(modules, entry));
	}
	if (patched)
		execFileSync(
			"bash",
			[join(repoRoot, "npm-scripts/patch-semantic-release.sh")],
			{ cwd: dir, stdio: "inherit" },
		);
	writeFileSync(join(dir, "plugin.mjs"), PLUGIN);
	writeFileSync(join(dir, "run.mjs"), RUN);

	const remote = join(dir, "remote.git");
	const runner = join(dir, "runner");
	const person = join(dir, "person");
	const git = (cwd, ...args) =>
		execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" });
	git(dir, "init", "--quiet", "--bare", "--initial-branch=main", remote);
	git(dir, "clone", "--quiet", remote, person);
	const write = (file, content) => writeFileSync(join(person, file), content);
	write(
		"package.json",
		JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
	);
	for (const [id, dependencies] of Object.entries(PACKAGES)) {
		mkdirSync(join(person, "packages", id), { recursive: true });
		write(
			`packages/${id}/package.json`,
			JSON.stringify({ name: `@t/${id}`, version: "1.0.0", dependencies }),
		);
	}
	git(person, "add", ".");
	git(person, "commit", "--quiet", "-m", "feat: start");
	for (const id of Object.keys(PACKAGES)) git(person, "tag", `@t/${id}@1.0.0`);
	write("packages/a/one", "");
	write("packages/d/one", "");
	git(person, "add", ".");
	git(person, "commit", "--quiet", "-m", "fix: change a and d");
	git(person, "push", "--quiet", "--tags", "origin", "HEAD:main");
	git(dir, "clone", "--quiet", remote, runner);

	return {
		publish: (afterFirst) => {
			const { status, stdout, stderr } = spawnSync(
				"node",
				[join(dir, "run.mjs")],
				{
					cwd: runner,
					encoding: "utf8",
					env: {
						...env,
						REMOTE: `file://${remote}`,
						PLUGIN: join(dir, "plugin.mjs"),
						MOVED: join(dir, "moved"),
						AFTER_FIRST: afterFirst,
					},
				},
			);
			return { status, output: stdout + stderr };
		},
		merge: `cd ${person} && touch packages/d/two && git add . && git commit --quiet -m "fix: change d again" && git push --quiet origin HEAD:main`,
		refusePushes: `git -C ${runner} config url.file://${dir}/gone.git.pushInsteadOf file://${remote}`,
		pull: () => {
			git(runner, "checkout", "--quiet", "--", ".");
			git(runner, "pull", "--quiet");
		},
		released: () =>
			git(remote, "tag", "--list")
				.split("\n")
				.filter((tag) => tag && !tag.endsWith("@1.0.0")),
	};
};

it("releases every package when main moves on, and the next run the rest", () => {
	const { publish, merge, pull, released } = setUp("finishes", {
		patched: true,
	});
	const first = publish(merge);
	assert.equal(first.status, 0, first.output);
	const all = ["@t/a@1.0.1", "@t/b@1.0.1", "@t/c@1.0.1", "@t/d@1.0.1"];
	assert.deepEqual(released(), all);

	pull();
	const next = publish("");
	assert.equal(next.status, 0, next.output);
	assert.deepEqual(released(), [...all, "@t/d@1.0.2"]);
});

it("fails when a push is refused for another reason", () => {
	const { publish, merge, refusePushes, released } = setUp("refused", {
		patched: true,
	});
	const { status, output } = publish(`${merge} && ${refusePushes}`);
	assert.notEqual(status, 0, output);
	assert.match(output, /EGITNOPERMISSION/);
	assert.equal(released().length, 1);
});

// When this fails, semantic-release finishes by itself and
// patch-semantic-release.sh can go.
it("still needs the patch", () => {
	const { publish, merge, released } = setUp("unpatched", { patched: false });
	const { status, output } = publish(merge);
	assert.equal(status, 0, output);
	assert.equal(released().length, 1);
});
