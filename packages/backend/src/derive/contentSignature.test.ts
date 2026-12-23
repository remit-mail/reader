import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyContentSignature } from "@remit/storage-service";
import { testApiConfig } from "../config/test-config.js";
import { getContentSigner } from "./contentSignature.js";

const SECRET = "test-master-secret-at-least-32-chars-long";
const PATH_A = "accounts/cfg-alice/acc-alice/messages/msg-1/parts/1.2";

const nowSeconds = () => Math.floor(Date.now() / 1000);

describe("getContentSigner", () => {
	it("returns undefined on the AWS path (unsigned URLs)", () => {
		assert.equal(getContentSigner(testApiConfig()), undefined);
	});

	it("returns a working signer in SQLite mode", () => {
		const signer = getContentSigner(
			testApiConfig({
				auth: {
					mode: "BetterAuthJwt",
					signIn: "Enabled",
					selfSignUp: "Enabled",
					contentSigningSecret: SECRET,
				},
			}),
		);
		assert.ok(signer);
		const { exp, sig } = signer(PATH_A);
		assert.deepEqual(
			verifyContentSignature(PATH_A, String(exp), sig, SECRET, nowSeconds()),
			{ valid: true },
		);
	});
});
