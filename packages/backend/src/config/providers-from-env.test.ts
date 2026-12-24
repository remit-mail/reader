import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
