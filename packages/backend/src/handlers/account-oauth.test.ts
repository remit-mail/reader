/**
 * Tests for Microsoft OAuth connect flow handlers.
 *
 * These tests exercise the HMAC state signing/verification logic and the
 * handler business logic through pure function calls, without booting DynamoDB
 * or making real AWS API calls. The handlers themselves are tested via
 * integration / end-to-end tests; here we focus on the critical security
 * paths (state signing, legacy compatibility, token handling).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AccountService } from "@remit/domain-enums";
import { type OAuthState, signState, verifyState } from "../oauth-state.js";
import { getWebOrigin } from "./account-oauth.js";

// ─── HMAC state signing tests ─────────────────────────────────────────────────

describe("HMAC state signing", () => {
	const SECRET = "test-client-secret-value";

	it("signs and verifies a valid state", async () => {
		const payload: OAuthState = {
			accountConfigId: "acc-config-1",
			nonce: "deadbeef",
			services: [AccountService.Mail],
		};

		const state = await signState(payload, SECRET);
		const verified = await verifyState(state, SECRET);

		assert.equal(verified.accountConfigId, payload.accountConfigId);
		assert.equal(verified.nonce, payload.nonce);
	});

	it("rejects a tampered payload", async () => {
		const payload: OAuthState = {
			accountConfigId: "acc-config-1",
			nonce: "deadbeef",
			services: [AccountService.Mail],
		};

		const state = await signState(payload, SECRET);
		const [payloadPart, sigPart] = state.split(".");
		// Tamper: replace the payload with a different one
		const tamperedPayload = Buffer.from(
			JSON.stringify({ ...payload, accountConfigId: "HACKED" }),
			"utf8",
		).toString("base64url");
		const tampered = `${tamperedPayload}.${sigPart}`;

		await assert.rejects(
			() => verifyState(tampered, SECRET),
			/State signature verification failed/,
		);

		// Keep linter happy: payloadPart is used in the tamper to ensure it's different
		assert.notEqual(tamperedPayload, payloadPart);
	});

	it("rejects a state signed with a different secret", async () => {
		const payload: OAuthState = {
			accountConfigId: "acc-config-1",
			nonce: "deadbeef",
			services: [AccountService.Mail],
		};

		const state = await signState(payload, SECRET);

		await assert.rejects(
			() => verifyState(state, "different-secret"),
			/State signature verification failed/,
		);
	});

	it("rejects a state with a truncated signature", async () => {
		const payload: OAuthState = {
			accountConfigId: "acc-config-1",
			nonce: "deadbeef",
			services: [AccountService.Mail],
		};

		const state = await signState(payload, SECRET);
		// Remove last few chars of signature
		const truncated = state.slice(0, -4);

		await assert.rejects(() => verifyState(truncated, SECRET));
	});

	it("rejects a state that has no dot separator", async () => {
		await assert.rejects(
			() => verifyState("nodotanywhere", SECRET),
			/Malformed state/,
		);
	});

	it("reads a state signed before services existed as mail only", async () => {
		const state = await signState(
			{
				accountConfigId: "acc-config-1",
				nonce: "deadbeef",
			} as OAuthState,
			SECRET,
		);

		assert.deepEqual((await verifyState(state, SECRET)).services, [
			AccountService.Mail,
		]);
	});

	it("rejects a state that names no requested services", async () => {
		const state = await signState(
			{
				accountConfigId: "acc-config-1",
				nonce: "deadbeef",
				services: [],
			},
			SECRET,
		);

		await assert.rejects(
			() => verifyState(state, SECRET),
			/State names no requested services/,
		);
	});

	it("carries the requested services through the signed state", async () => {
		const state = await signState(
			{
				accountConfigId: "acc-config-1",
				nonce: "deadbeef",
				services: [AccountService.Mail, AccountService.Calendar],
			},
			SECRET,
		);

		assert.deepEqual((await verifyState(state, SECRET)).services, [
			AccountService.Mail,
			AccountService.Calendar,
		]);
	});

	it("accepts a legacy signed state from a day ago", async () => {
		const legacy: OAuthState & { timestamp: number } = {
			accountConfigId: "acc-config-1",
			nonce: "deadbeef",
			timestamp: Date.now() - 24 * 60 * 60 * 1000,
			services: [AccountService.Mail],
		};

		const state = await signState(legacy, SECRET);

		assert.deepEqual(await verifyState(state, SECRET), legacy);
	});
});

// ─── getWebOrigin helper ──────────────────────────────────────────────────────

describe("web origin selection", () => {
	it("prefers HTTPS origin over HTTP", () => {
		assert.equal(
			getWebOrigin(["http://localhost:3000", "https://app.example.com"]),
			"https://app.example.com",
		);
	});

	it("returns first origin when no HTTPS available", () => {
		assert.equal(
			getWebOrigin(["http://localhost:3000"]),
			"http://localhost:3000",
		);
	});

	it("returns fallback when no origin is configured", () => {
		assert.equal(getWebOrigin([]), "https://localhost:3000");
	});

	it("handles multiple HTTPS origins by returning the first", () => {
		assert.equal(
			getWebOrigin(["https://staging.example.com", "https://app.example.com"]),
			"https://staging.example.com",
		);
	});
});
