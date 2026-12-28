#!/usr/bin/env node
// Installs a release on the testing stage the way a person does in the app, and
// waits until the server says how it went. The updater itself goes back to the
// release before when the new one doesn't start.
//
// Its log is public, so it prints versions, phases and outcomes and nothing else
// that the server answers.
//
// It writes `result` for the steps after it: `installed`, or `superseded` when the
// stage is already offered a newer release, which then gets a run of its own.
//
// Usage: TAG=v1.2.3 STAGE_URL=… STAGE_LOGIN_EMAIL=… STAGE_LOGIN_PASSWORD=…
//        node npm-scripts/stage-update.mjs
import { appendFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";

const {
	TAG,
	STAGE_URL,
	STAGE_LOGIN_EMAIL,
	STAGE_LOGIN_PASSWORD,
	GITHUB_OUTPUT,
	STAGE_POLL_MS = "5000",
} = process.env;

const MINUTE = 60_000;
/** The stage hears of a release within this time after it asked. */
const OFFER_TIMEOUT = 10 * MINUTE;
/** An update copies the databases first, which takes longer as they grow. */
const UPDATE_TIMEOUT = 40 * MINUTE;

const request = async (path, init = {}) => {
	const response = await fetch(`${STAGE_URL}/api${path}`, {
		...init,
		headers: {
			origin: STAGE_URL,
			"content-type": "application/json",
			...init.headers,
		},
	});
	if (!response.ok) {
		throw new Error(
			`${init.method ?? "GET"} ${path} answered ${response.status}`,
		);
	}
	return response;
};

const signIn = async () => {
	const response = await request("/auth/sign-in/email", {
		method: "POST",
		body: JSON.stringify({
			email: STAGE_LOGIN_EMAIL,
			password: STAGE_LOGIN_PASSWORD,
		}),
	});
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
};

const cookie = await signIn();

const system = async (path, init) => {
	const session = await request("/auth/token", { headers: { cookie } });
	const { token } = await session.json();
	const response = await request(path, {
		...init,
		headers: { authorization: `Bearer ${token}` },
	});
	return response.json();
};

const until = async (what, timeout, read) => {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const found = await read();
		if (found) return found;
		await wait(Number(STAGE_POLL_MS));
	}
	throw new Error(`waited ${timeout / MINUTE} minutes for ${what}`);
};

const isNewer = (version) =>
	version?.startsWith("v") &&
	version.localeCompare(TAG, "en", { numeric: true }) > 0;

const finish = (result) => {
	console.log(`stage: ${TAG} ${result}`);
	if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `result=${result}\n`);
};

const { currentVersion, check } = await until(
	`the stage to be offered ${TAG}`,
	OFFER_TIMEOUT,
	async () => {
		const state = await system("/system/update?refresh=true");
		if (state.run && state.run.outcome === null) return undefined;
		const versions = [state.currentVersion, state.check.latestVersion];
		return versions.some((version) => version === TAG || isNewer(version))
			? state
			: undefined;
	},
);

if (currentVersion === TAG) {
	finish("installed");
} else if (isNewer(currentVersion) || isNewer(check.latestVersion)) {
	finish("superseded");
} else {
	console.log(`stage: from ${currentVersion} to ${TAG}`);
	const { run } = await system("/system/update", {
		method: "POST",
		body: JSON.stringify({ targetVersion: TAG }),
	});
	let phase;
	const { outcome } = await until(
		"the update to end",
		UPDATE_TIMEOUT,
		async () => {
			// The server is away for a part of its own update.
			const state = await system("/system/update").catch(() => undefined);
			if (state?.run?.runId !== run.runId) return undefined;
			if (state.run.phase !== phase) {
				phase = state.run.phase;
				console.log(`stage: ${phase}`);
			}
			return state.run.outcome === null ? undefined : state.run;
		},
	);
	if (outcome !== "succeeded") {
		throw new Error(`the update to ${TAG} ended as ${outcome}`);
	}
	finish("installed");
}
