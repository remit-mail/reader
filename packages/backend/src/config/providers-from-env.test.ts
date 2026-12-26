import assert from "node:assert/strict";
import { describe, it } from "node:test";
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

describe("the stand-in for Google that tests run against", () => {
	const STAND_IN = {
		GOOGLE_STAND_IN_ORIGIN: "http://127.0.0.1:18040",
		GOOGLE_OAUTH_REDIRECT_URI:
			"https://remit.example/api/accounts/oauth/google/callback",
	};

	it("takes the sign-in, with a client of its own", async () => {
		const { provider, client } = await providerByKey(
			providersFromEnv(STAND_IN),
			"google",
		);

		const page = new URL(
			provider.signIn.authorizationUrl({
				state: "state",
				services: ["Calendar"],
			}),
		);
		assert.equal(page.origin, "http://127.0.0.1:18040");
		assert.equal(page.searchParams.get("client_id"), "fake-google-client");
		assert.deepEqual(client?.services, ["Calendar"]);
	});

	it("never gets a client that somebody made at Google", () => {
		for (const name of [
			"GOOGLE_OAUTH_CLIENT_ID",
			"GOOGLE_OAUTH_CLIENT_SECRET",
		]) {
			assert.throws(
				() => providersFromEnv({ ...STAND_IN, [name]: "somebodys-own" }),
				(error: Error) =>
					/only for tests/.test(error.message) &&
					!error.message.includes("somebodys-own"),
			);
		}
	});
});
