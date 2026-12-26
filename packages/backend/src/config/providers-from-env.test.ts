import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { logger } from "@remit/logger";
import { providerByKey } from "@remit/mail-oauth-service";
import { signInProvidersOf } from "../service/sign-in.js";
import { providersFromEnv } from "./providers-from-env.js";

describe("the providers of a host without a client at Google", () => {
	it("lists Google for what it says about Gmail, and offers no sign-in with it", async () => {
		const listed = await providersFromEnv({
			MSOAUTH_CLIENT_ID: "client-id",
			MSOAUTH_CLIENT_SECRET: "client-secret",
			MSOAUTH_REDIRECT_URI: "https://mail.example.com/callback",
		})();

		assert.deepEqual(
			listed.map(({ provider }) => provider.key),
			["microsoft", "google"],
		);
		assert.deepEqual(
			signInProvidersOf(listed).map(({ key }) => key),
			["microsoft"],
		);
	});
});

describe("the client an operator made at Google", () => {
	const CALLBACK =
		"https://mail.example.com/api/accounts/oauth/google/callback";
	const GOOGLE = {
		GOOGLE_OAUTH_CLIENT_ID: "client-id",
		GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
		GOOGLE_OAUTH_REDIRECT_URI: CALLBACK,
	};
	const clientOf = async (env: NodeJS.ProcessEnv) =>
		(await providerByKey(providersFromEnv(env), "google")).client;

	it("puts Google among the providers to sign in with", async () => {
		const listed = await providersFromEnv(GOOGLE)();

		assert.deepEqual(signInProvidersOf(listed), [
			{ key: "google", name: "Google", services: ["Calendar"] },
		]);
		assert.deepEqual(await clientOf(GOOGLE), {
			clientId: "client-id",
			clientSecret: "client-secret",
			redirectUri: CALLBACK,
			services: ["Calendar"],
		});
	});

	it("offers the services that the operator chose", async () => {
		const listed = await providersFromEnv({
			...GOOGLE,
			GOOGLE_OAUTH_SERVICES: "Calendar, Mail",
		})();

		assert.deepEqual(signInProvidersOf(listed), [
			{ key: "google", name: "Google", services: ["Mail", "Calendar"] },
		]);
	});

	it("isn't there with only an id or only a secret", async () => {
		for (const half of [
			{ GOOGLE_OAUTH_CLIENT_ID: "client-id" },
			{ GOOGLE_OAUTH_CLIENT_SECRET: "client-secret" },
		]) {
			assert.equal(await clientOf(half), undefined);
		}
	});

	it("takes away only Google when the services can't be read, and logs no value", async (t) => {
		const error = t.mock.method(logger, "error", () => {});
		const listed = await providersFromEnv({
			...GOOGLE,
			MSOAUTH_CLIENT_ID: "client-id",
			MSOAUTH_CLIENT_SECRET: "client-secret",
			MSOAUTH_REDIRECT_URI: "https://mail.example.com/callback",
			GOOGLE_OAUTH_SERVICES: "pasted-client-secret",
		})();

		assert.deepEqual(
			signInProvidersOf(listed).map(({ key }) => key),
			["microsoft"],
		);
		assert.equal(error.mock.callCount(), 1);
		const [fields] = error.mock.calls[0].arguments as unknown as [
			{ alert: string; provider: string; error: Error },
		];
		assert.equal(fields.alert, "sign_in_client_unreadable");
		assert.equal(fields.provider, "google");
		assert.match(fields.error.message, /GOOGLE_OAUTH_SERVICES/);
		assert.doesNotMatch(String(fields.error.stack), /pasted-client-secret/);
	});

	it("refuses to start without the address Google sends people back to", () => {
		assert.throws(
			() => providersFromEnv({ ...GOOGLE, GOOGLE_OAUTH_REDIRECT_URI: "" }),
			/GOOGLE_OAUTH_REDIRECT_URI is not set.*PUBLIC_ORIGIN/s,
		);
	});
});
