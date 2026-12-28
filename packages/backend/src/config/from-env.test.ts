import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { publicFetch } from "../public-fetch.js";
import { configFromEnv } from "./from-env.js";

const ORIGIN = "https://mail.example.com";
const GATEWAY = {
	PUBLIC_ORIGIN: ORIGIN,
	CONTENT_DELIVERY_DOMAIN: "https://d1.cloudfront.net",
};

describe("configFromEnv", () => {
	it("refuses to start without the public origin", () => {
		assert.throws(() => configFromEnv({}), /PUBLIC_ORIGIN is not set/);
		assert.throws(
			() => configFromEnv({ PUBLIC_ORIGIN: "" }),
			/PUBLIC_ORIGIN is not set/,
		);
	});

	it("refuses to start the self-host backend without its signing secret", () => {
		assert.throws(
			() => configFromEnv({ PUBLIC_ORIGIN: ORIGIN, DATA_BACKEND: "sqlite" }),
			/BETTER_AUTH_SECRET is not set/,
		);
	});

	it("refuses to start the gateway backend without the content domain (#299)", () => {
		assert.throws(
			() => configFromEnv({ PUBLIC_ORIGIN: ORIGIN }),
			/CONTENT_DELIVERY_DOMAIN is not set/,
		);
	});

	it("reads a self-host deployment's keys into their modes", () => {
		const config = configFromEnv({
			PUBLIC_ORIGIN: ORIGIN,
			DATA_BACKEND: "sqlite",
			BETTER_AUTH_SECRET: "a-signing-secret-of-at-least-32-characters",
			CORS_ALLOWED_ORIGINS: ` ${ORIGIN} , http://localhost:5173,`,
			REMIT_UPDATE_MANIFEST_URL: "https://releases.example.com/manifest.json",
			STAGE_NAME: "dev",
		});

		assert.deepEqual(config.auth, {
			mode: "BetterAuthJwt",
			signIn: "Enabled",
			selfSignUp: "Enabled",
			contentSigningSecret: "a-signing-secret-of-at-least-32-characters",
		});
		assert.deepEqual(config.corsAllowedOrigins, [
			ORIGIN,
			"http://localhost:5173",
		]);
		assert.equal(config.contentDeliveryDomain, ORIGIN);
		assert.equal(config.selfUpdate, "Enabled");
		assert.equal(config.responseValidation, "Log");
		assert.equal(config.calendarFeedFetch, publicFetch);
	});
});
