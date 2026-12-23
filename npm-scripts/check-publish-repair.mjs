#!/usr/bin/env node
// Breaks a publish halfway and proves the next run finishes it: the real release
// code, a real git remote, and only the npm registry stood in for. It needs the
// workspace install, so the publish dry run calls it, not the script suites.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { releasePackages } from "./lib/release-packages.mjs";

const published = new Map();
let refused;
let publishedNow = [];

const registry = createServer(async (request, response) => {
	const path = decodeURIComponent(request.url).slice(1);
	const answer = (status, body) => {
		response.writeHead(status, { "content-type": "application/json" });
		response.end(JSON.stringify(body));
	};
	if (request.method !== "PUT") {
		const manifest = published.get(path);
		return manifest ? answer(200, manifest) : answer(404, {});
	}
	const { name, versions } = JSON.parse(
		Buffer.concat(await request.toArray()).toString(),
	);
	if (name === refused) return answer(409, { error: "refused by the check" });
	const [[version, manifest]] = Object.entries(versions);
	published.set(`${name}/${version}`, manifest);
	publishedNow.push(`${name}@${version}`);
	answer(201, {});
});
await new Promise((resolve) => registry.listen(0, "localhost", resolve));
const registryUrl = `http://localhost:${registry.address().port}/`;

const npmFetch = globalThis.fetch;
globalThis.fetch = (url) =>
	npmFetch(url.replace("https://registry.npmjs.org/", registryUrl));

const sandbox = mkdtempSync(join(tmpdir(), "publish-repair-"));
const remote = join(sandbox, "remote.git");
const cwd = join(sandbox, "repo");
const env = {
	PATH: process.env.PATH,
	HOME: sandbox,
	GIT_CONFIG_NOSYSTEM: "1",
	NPM_CONFIG_REGISTRY: registryUrl,
	NPM_TOKEN: "check",
	npm_config_workspaces_update: "false",
};
const git = (...args) =>
	execFileSync(
		"git",
		["-c", "user.name=check", "-c", "user.email=check@localhost", ...args],
		{ cwd, env, stdio: "pipe" },
	);

// The second and third package each depend on the first, so after the break the
// second is missing on npm and the third only pins an old sibling.
const names = ["@remit/first", "@remit/second", "@remit/third"];
const paths = names.map((name) => `packages/${name.slice(7)}/package.json`);
const dependenciesOf = (name, range) =>
	name === "@remit/first" ? {} : { "@remit/first": range };
const writeRepository = () => {
	const write = (path, value) =>
		writeFileSync(join(cwd, path), JSON.stringify(value));
	write("package.json", {
		name: "root",
		private: true,
		workspaces: ["packages/*"],
	});
	names.forEach((name, index) => {
		mkdirSync(join(cwd, paths[index], ".."), { recursive: true });
		write(paths[index], {
			name,
			version: "0.0.0",
			dependencies: dependenciesOf(name, "*"),
		});
	});
};

const publish = async () => {
	publishedNow = [];
	git("checkout", "--", ".");
	await releasePackages({
		paths,
		cwd,
		env,
		repositoryUrl: pathToFileURL(remote).href,
		branches: ["main"],
		ci: false,
		logLevel: "error",
	});
	return publishedNow;
};

try {
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env });
	execFileSync("git", ["clone", "-q", remote, cwd], { env, stdio: "pipe" });
	writeRepository();
	git("add", ".");
	git("commit", "-qm", "fix: start");
	for (const name of names) {
		git("tag", `${name}@1.0.0`);
		published.set(`${name}/1.0.0`, {
			dependencies: dependenciesOf(name, "1.0.0"),
		});
	}
	writeFileSync(join(cwd, "packages/first/index.js"), "");
	git("add", ".");
	git("commit", "-qm", "fix: change the first package");
	git("push", "-q", "--tags", "origin", "main");

	refused = "@remit/second";
	await assert.rejects(publish());
	assert.deepEqual(publishedNow, ["@remit/first@1.0.1"]);

	refused = undefined;
	assert.deepEqual(await publish(), [
		"@remit/second@1.0.2",
		"@remit/third@1.0.1",
	]);
	for (const version of ["@remit/second/1.0.2", "@remit/third/1.0.1"])
		assert.deepEqual(published.get(version).dependencies, {
			"@remit/first": "1.0.1",
		});

	assert.deepEqual(await publish(), []);
	console.log("Broken publish repair OK: the next run finished the release.");
} finally {
	registry.close();
	rmSync(sandbox, { recursive: true, force: true });
}
