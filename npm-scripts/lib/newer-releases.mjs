import { execFileSync } from "node:child_process";

// The package tags on the remote branch that the checked-out commit does not
// contain. Prereleases are tagged on other branches, so they don't count.
export const newerReleases = (cwd, branch) => {
	const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
	git("fetch", "--quiet", "--tags", "origin", branch);
	return git(
		"tag",
		"--list",
		"@remit/*",
		"--merged",
		"FETCH_HEAD",
		"--no-merged",
		"HEAD",
	)
		.split("\n")
		.filter(Boolean);
};
