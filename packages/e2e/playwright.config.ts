import { defineConfig, devices } from "@playwright/test";
import { baseUrl, isOutside } from "./src/env.js";
import { NOT_FROM_OUTSIDE } from "./src/outside.js";
import { storageStatePath } from "./src/state.js";

/**
 * There is no `webServer` here on purpose. The thing under test is a running
 * deployment of the published images, brought up by `npm run e2e:up`; Playwright
 * only points a browser and a fetch client at it.
 */
export default defineConfig({
	testDir: "./specs",
	fullyParallel: false,
	// One worker: the specs share one Dovecot mailbox and one synced account, and
	// serialising them is what makes a failure mean what it says.
	workers: 1,
	forbidOnly: !!process.env.CI,
	retries: 0,
	// The HTML report is what a CI lane uploads after a failure — annotations
	// name the failing spec, the report carries the trace and screenshot that
	// explain it.
	reporter: process.env.CI
		? [["github"], ["list"], ["html", { open: "never" }]]
		: [["list"]],
	timeout: 60_000,
	globalSetup: "./global-setup.ts",
	use: {
		baseURL: baseUrl,
		// A worker answers before `page.route` does, and the app asks a browser that
		// has one whether it may keep mail. The pwa specs allow it (`src/pwa.ts`).
		serviceWorkers: "block",
		storageState: storageStatePath,
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
	},
	// A Remit at an outside address (README: Against an outside address). Its
	// certificate can be Caddy's own, and nothing that a run saw is kept.
	...(isOutside && {
		grepInvert: NOT_FROM_OUTSIDE,
		globalTeardown: "./global-teardown.ts",
		// A broken release fails nearly every test, and slowly.
		maxFailures: 25,
		reporter: process.env.CI ? "./src/public-reporter.ts" : "list",
		use: {
			baseURL: baseUrl,
			serviceWorkers: "block",
			storageState: storageStatePath,
			ignoreHTTPSErrors: true,
		},
	}),
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
