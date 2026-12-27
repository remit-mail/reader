import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { promisify } from "node:util";

const script = join(import.meta.dirname, "../stage-update.mjs");
const dir = mkdtempSync(join(tmpdir(), "stage-update-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Installs v0.10.0 on a server that runs v0.9.0 and is offered `latestVersion`. */
const update = async (t, { latestVersion, outcome }) => {
	let run;
	const state = () => ({
		currentVersion: "v0.9.0",
		check: { latestVersion },
		run,
	});
	const answers = {
		"POST /api/auth/sign-in/email": () => ({}),
		"GET /api/auth/token": () => ({ token: "t" }),
		"GET /api/system/update": () => {
			const answer = structuredClone(state());
			if (run) Object.assign(run, { phase: "done", outcome });
			return answer;
		},
		"POST /api/system/update": () => {
			run = { runId: "r", phase: "pulling", outcome: null };
			return state();
		},
	};
	const server = createServer((request, response) => {
		const path = request.url.split("?")[0];
		response.end(JSON.stringify(answers[`${request.method} ${path}`]()));
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());

	const output = join(dir, t.name.replaceAll(" ", "-"));
	await promisify(execFile)(process.execPath, [script], {
		env: {
			TAG: "v0.10.0",
			STAGE_URL: `http://127.0.0.1:${server.address().port}`,
			STAGE_LOGIN_EMAIL: "a@example.com",
			STAGE_LOGIN_PASSWORD: "p",
			STAGE_POLL_MS: "1",
			GITHUB_OUTPUT: output,
		},
	});
	return { result: readFileSync(output, "utf8"), started: run !== undefined };
};

it("installs the release", async (t) => {
	assert.deepEqual(
		await update(t, { latestVersion: "v0.10.0", outcome: "succeeded" }),
		{ result: "result=installed\n", started: true },
	);
});

it("fails when the stage went back to the release before", async (t) => {
	await assert.rejects(
		update(t, { latestVersion: "v0.10.0", outcome: "rolledBack" }),
		/ended as rolledBack/,
	);
});

it("leaves the stage alone when a newer release is out", async (t) => {
	assert.deepEqual(await update(t, { latestVersion: "v0.11.0" }), {
		result: "result=superseded\n",
		started: false,
	});
});
