import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { RefreshTokenError, requestToken } from "../index.js";

const ENDPOINT = "https://provider.example/token";

const answering = (response: () => Response | Promise<Response>) =>
	mock.method(globalThis, "fetch", async () => response());

const ask = () =>
	requestToken(ENDPOINT, { grant_type: "refresh_token" }, (status, body) => ({
		kind: "config",
		code: `${status} ${body.error}`,
	}));

const refusal = async () => {
	const error = await ask().then(
		() => assert.fail("a refused request resolved"),
		(reason: unknown) => reason,
	);
	assert.ok(error instanceof RefreshTokenError);
	return error.error;
};

describe("one call to a token endpoint", () => {
	afterEach(() => mock.restoreAll());

	test("posts the form and reads the token", async () => {
		const fetched = answering(() =>
			Response.json({
				access_token: "access",
				expires_in: 3600,
				refresh_token: "refresh",
				id_token: "id",
				scope: "a b",
			}),
		);
		const before = Math.floor(Date.now() / 1000);

		const { expiresAt, ...token } = await ask();

		assert.deepEqual(token, {
			accessToken: "access",
			refreshToken: "refresh",
			idToken: "id",
			scope: "a b",
		});
		assert.ok(expiresAt >= before + 3600);
		const [url, init] = fetched.mock.calls[0].arguments as unknown as [
			string,
			RequestInit,
		];
		assert.equal(url, ENDPOINT);
		assert.equal(init.method, "POST");
		assert.equal(init.body, "grant_type=refresh_token");
	});

	test("gives up on a provider that never answers", async (t) => {
		const limits = mock.method(AbortSignal, "timeout", () =>
			AbortSignal.abort(),
		);
		t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) =>
			init.signal?.throwIfAborted(),
		);

		assert.deepEqual(await refusal(), {
			kind: "transient",
			code: "network_error",
		});
		assert.deepEqual(limits.mock.calls[0]?.arguments, [30_000]);
	});

	test("lets the provider read its own refusal", async () => {
		answering(() => Response.json({ error: "nope" }, { status: 400 }));

		assert.deepEqual(await refusal(), { kind: "config", code: "400 nope" });
	});

	for (const [name, response, code] of [
		[
			"no answer",
			() => {
				throw new Error("ECONNREFUSED");
			},
			"network_error",
		],
		[
			"an answer that is no JSON",
			() => new Response("<html>"),
			"invalid_response",
		],
		[
			"a failure without a reason",
			() => Response.json({}, { status: 502 }),
			"http_502",
		],
	] as const) {
		test(`${name} is worth another try`, async () => {
			answering(response);

			assert.deepEqual(await refusal(), { kind: "transient", code });
		});
	}
});
