import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	apiWith,
	askSignIn,
	askToken,
	PERMISSIONS,
	PERSON,
	redeem,
	signedIn,
	started,
} from "./test-helpers.js";

const EVENTS = "/calendars/primary/events";
const claimsOf = (idToken?: string) =>
	JSON.parse(Buffer.from(idToken?.split(".")[1] ?? "", "base64url").toString());

describe("the sign-in", () => {
	it("gives a code, and tokens for it once", async () => {
		const google = await started();
		await google.addAccount({ email: PERSON, id: "1234" });
		const back = await askSignIn(google);
		assert.equal(back.get("state"), "signed");

		const { status, body } = await redeem(google, back.get("code"));
		assert.equal(status, 200);
		assert.ok(body.refresh_token);
		assert.deepEqual(body.scope?.split(" "), [
			"openid",
			"https://www.googleapis.com/auth/userinfo.email",
			...PERMISSIONS.slice(2),
		]);
		const { sub, email, aud } = claimsOf(body.id_token);
		assert.deepEqual(
			{ sub, email, aud },
			{ sub: "1234", email: PERSON, aud: google.client.id },
		);

		const again = await redeem(google, back.get("code"));
		assert.equal(again.status, 400);
		assert.equal(again.body.error, "invalid_grant");
	});

	it("leaves out the refresh token when the person isn't asked again", async () => {
		const { google } = await signedIn();
		const silent = await askSignIn(google, { prompt: "" });
		const second = await redeem(google, silent.get("code"));
		assert.equal(second.status, 200);
		assert.equal(second.body.refresh_token, undefined);

		const asked = await redeem(google, (await askSignIn(google)).get("code"));
		assert.ok(asked.body.refresh_token);

		await google.nextSignIn({ withoutRefreshToken: true });
		const without = await redeem(google, (await askSignIn(google)).get("code"));
		assert.equal(without.body.refresh_token, undefined);
	});

	it("gives only what the person ticks, and refuses the rest", async () => {
		const google = await started();
		await google.addAccount({ email: PERSON });
		const events = PERMISSIONS.at(-1) ?? "";
		await google.nextSignIn({ untick: [events] });
		const { body } = await redeem(
			google,
			(await askSignIn(google)).get("code"),
		);
		assert.ok(!body.scope?.includes(events));

		const api = apiWith(google, body.access_token);
		assert.equal((await api("GET", "/users/me/calendarList")).status, 200);
		assert.equal((await api("GET", EVENTS)).status, 403);
	});

	it("comes back without a code when the person says no", async () => {
		const google = await started();
		await google.nextSignIn({ refuse: true });
		const back = await askSignIn(google);
		assert.equal(back.get("error"), "access_denied");
		assert.equal(back.get("state"), "signed");
		assert.equal(back.get("code"), null);
	});

	it("signs in the person the test names, or the hinted one", async () => {
		const google = await started();
		await google.addAccount({ email: "a.b@example.com" });
		await google.addAccount({ email: "ab@example.com" });
		const emailAfter = async (parameters: Record<string, string>) => {
			const back = await askSignIn(google, parameters);
			const { body } = await redeem(google, back.get("code"));
			return claimsOf(body.id_token).email;
		};
		assert.equal(
			await emailAfter({ login_hint: "ab@example.com" }),
			"ab@example.com",
		);
		await google.nextSignIn({ account: "a.b@example.com" });
		assert.equal(
			await emailAfter({ login_hint: "ab@example.com" }),
			"a.b@example.com",
		);
		await assert.rejects(askSignIn(google), /say who signs in/);
	});

	it("refuses another client, and a code for another address", async () => {
		const google = await started();
		await google.addAccount({ email: PERSON });
		await assert.rejects(
			askSignIn(google, { client_id: "other" }),
			/invalid_client/,
		);
		const code = (await askSignIn(google)).get("code") ?? "";
		const form = { grant_type: "authorization_code", code };
		const refused = await askToken(google, { ...form, client_secret: "wrong" });
		assert.equal(refused.status, 401);
		assert.equal(refused.body.error, "invalid_client");
		const elsewhere = await askToken(google, {
			...form,
			redirect_uri: "https://other.example",
		});
		assert.equal(elsewhere.body.error, "redirect_uri_mismatch");
	});

	it("refreshes a token that ran out", async () => {
		const { google, api, tokens } = await signedIn();
		await google.passTime(Number(tokens.expires_in));
		assert.equal((await api("GET", EVENTS)).status, 401);

		const { status, body } = await askToken(google, {
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token ?? "",
		});
		assert.equal(status, 200);
		assert.equal(body.refresh_token, undefined);
		const renewed = apiWith(google, body.access_token);
		assert.equal((await renewed("GET", EVENTS)).status, 200);
	});

	it("hands out a token for the calendar without the sign-in page", async () => {
		const { google } = await signedIn();
		const api = apiWith(google, await google.accessToken(PERSON));
		assert.equal((await api("GET", EVENTS)).status, 200);
		assert.equal((await api("GET", "/users/me/calendarList")).status, 200);
		await google.endSignIn(PERSON);
		assert.equal((await api("GET", EVENTS)).status, 401);
	});

	it("ends a sign-in on request, until the person signs in again", async () => {
		const { google, api, tokens } = await signedIn();
		await google.endSignIn(PERSON);
		assert.equal((await api("GET", EVENTS)).status, 401);
		const { status, body } = await askToken(google, {
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token ?? "",
		});
		assert.deepEqual([status, body.error], [400, "invalid_grant"]);

		const back = await askSignIn(google, { prompt: "" });
		assert.ok((await redeem(google, back.get("code"))).body.refresh_token);
	});

	it("answers in the sign-in's own shape when a test makes it fail", async () => {
		const google = await started();
		await google.failNext({
			path: "/token",
			with: { status: 401, reason: "invalid_client" },
		});
		const { status, body } = await redeem(google, "any");
		assert.deepEqual([status, body.error], [401, "invalid_client"]);
	});
});
