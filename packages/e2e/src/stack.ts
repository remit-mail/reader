/**
 * Which deployment the suite is pointed at.
 *
 * The suite is target-agnostic — every coordinate comes from the environment,
 * and the same specs run against both stacks. This is the one thing they cannot
 * infer: whether the packaged edge is in front of the app.
 *
 *   "image"  the published-image stack (`npm run e2e`). Caddy terminates the
 *            request and APISIX gates every business route on the JWT. It runs
 *            the whole suite.
 *   "dev"    the source-built stack (`npm run e2e:dev`). The browser talks to
 *            vite's preview server, whose proxy table mirrors the Caddy routing
 *            1:1, and which forwards to the backend directly. There is no edge
 *            in the path, so assertions ABOUT the edge have nothing to assert
 *            against and are skipped by name.
 *
 * Set from E2E_STACK, which the dev lane's env carries and the image lane's
 * does not.
 */
import { test } from "@playwright/test";
import { databaseDir, googleOrigin, peopleApiUrl } from "./env.js";

export const stack: "image" | "dev" =
	process.env.E2E_STACK === "dev" ? "dev" : "image";

export const isDevStack = stack === "dev";

/**
 * Declare a group as belonging to the packaged deployment only. Call it in a
 * `test.describe` body.
 *
 * The skip is named, not silent: every test in the group still appears in the
 * dev lane's report, marked skipped and carrying `reason`, and the reason is
 * printed once when the file is collected. A green dev run therefore says what
 * it did not cover instead of quietly covering less.
 */
export const imageStackOnly = (reason: string): void => {
	if (isDevStack) {
		console.log(`e2e: skipped on the source-built stack — ${reason}`);
	}
	test.skip(isDevStack, `image stack only: ${reason}`);
};

/**
 * Declare a group as needing the backend with self sign-up closed, which only
 * the source-built lane runs. Like `imageStackOnly`, the skip is named.
 */
export const peopleApiOnly = (reason: string): void => {
	test.skip(
		peopleApiUrl === undefined,
		`needs the closed sign-up backend: ${reason}`,
	);
};

/**
 * Declare a group as needing the stand-in for Google, which only the
 * source-built lane runs. Like `imageStackOnly`, the skip is named.
 */
export const googleOnly = (reason: string): void => {
	test.skip(
		googleOrigin === undefined,
		`needs the stand-in for Google: ${reason}`,
	);
};

/**
 * Declare a group as needing the files of the database, which only the
 * source-built lane has on this host. Like `imageStackOnly`, the skip is named.
 */
export const databaseOnly = (reason: string): void => {
	test.skip(
		databaseDir === undefined,
		`needs the files of the database: ${reason}`,
	);
};
