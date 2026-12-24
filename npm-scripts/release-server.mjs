#!/usr/bin/env node
// Releases the self-hosted server from HEAD when a commit since the last vX.Y.Z
// tag changed it. semantic-release decides the version and always runs dry
// here: the tag it makes itself has no message, and the message is the line on
// the update screen. release-tag.sh makes the tag.
//
// Usage: npm run release:server [-- --dry-run]
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SUMMARY_MAX_LENGTH } from "@remit/data-ports/update-manifest";
import { analyzeCommits } from "@semantic-release/commit-analyzer";
import semanticRelease from "semantic-release";
import { releaseLine } from "./lib/release-line.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");

const git = (...args) =>
	execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();

// Paths that no image and no file of a self-hosted server is made from. A path
// that is missing here gives a release too many, never one too few.
const notServer = [
	"**/*.md",
	"**/*.test.*",
	".devcontainer/**",
	".github/**",
	".nvmrc",
	"doc/**",
	"docs/**",
	"docker-compose.localhost-*",
	"localhost-*",
	"packages/e2e/**",
	"packages/remit-cli/**/*.rs",
	"packages/remit-cli/Cargo.*",
	"packages/remit-cli/install.sh",
	"packages/remit-cli/justfile",
	"packages/remit-cli/rust-toolchain.toml",
].map((path) => `:(exclude,glob)${path}`);

// A `!` is about the packages, so it has no rule. The first rule matches every
// commit, which keeps semantic-release's own rules, with their major, out.
const releaseRules = [
	{ release: "patch" },
	{ type: "feat", release: "minor" },
	{ type: "ci", release: false },
	{ type: "docs", release: false },
	{ type: "test", release: false },
];

const analyzer = { preset: "conventionalcommits", releaseRules };

const serverCommits = ({ commits, lastRelease }) => {
	const range = `${lastRelease.gitHead}..HEAD`;
	const touched = new Set(
		git("log", "--format=%H", range, "--", ".", ...notServer).split("\n"),
	);
	return commits.filter(({ hash }) => touched.has(hash));
};

let line;
const plugin = {
	analyzeCommits: async (_, context) => {
		const commits = serverCommits(context);
		line = releaseLine(
			commits.map(({ subject }) => subject),
			SUMMARY_MAX_LENGTH,
		);
		return await analyzeCommits(analyzer, { ...context, commits });
	},
};

// Hides the CI, so semantic-release takes the branch from the checkout.
const env = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => key !== "GITHUB_ACTIONS"),
);

if (git("tag", "--no-merged", "HEAD", "--list", "v[0-9]*")) {
	console.log("A newer commit is released already: no release");
	process.exit();
}

const result = await semanticRelease(
	{
		branches: [git("rev-parse", "--abbrev-ref", "HEAD")],
		dryRun: true,
		plugins: [plugin],
		repositoryUrl: pathToFileURL(repoRoot).href,
		tagFormat: "v$" + "{version}",
	},
	{ cwd: repoRoot, env },
);

if (!result) {
	console.log("\nNothing changed for a self-hosted server: no release");
	process.exit();
}

const version = result.nextRelease.gitTag;
console.log(`\n${result.lastRelease.gitTag} -> ${version}\n${line}`);
if (!dryRun) {
	execFileSync("bash", ["npm-scripts/release-tag.sh", version, line], {
		cwd: repoRoot,
		stdio: "inherit",
	});
}
