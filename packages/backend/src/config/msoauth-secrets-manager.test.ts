import assert from "node:assert/strict";
import { it } from "node:test";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { msOAuthCredentialsFromSecret } from "./msoauth-secrets-manager.js";

it("reads the secret once for a while, again after a failure, and takes a rotated one without a restart", async (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	let secret = "not json";
	const send = t.mock.method(
		SecretsManagerClient.prototype,
		"send",
		async () => ({ SecretString: secret }),
	);
	const store = (clientSecret: string) => {
		secret = JSON.stringify({ clientId: "client", clientSecret });
	};
	const credentials = msOAuthCredentialsFromSecret("arn");

	await assert.rejects(credentials());
	store("first");
	assert.equal((await credentials()).clientSecret, "first");
	store("rotated");
	assert.equal((await credentials()).clientSecret, "first");
	assert.equal(send.mock.callCount(), 2);

	t.mock.timers.tick(5 * 60 * 1000);
	assert.equal((await credentials()).clientSecret, "rotated");
});
