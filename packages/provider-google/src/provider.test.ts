import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import { inspect } from "node:util";
import {
	type RunningFakeGoogle,
	type SignInAnswer,
	startFakeGoogle,
} from "@remit/fake-google";
import {
	type AccountServiceName,
	RefreshTokenError,
	signInReturnUrl,
} from "@remit/mail-oauth-service";
import { googleCaller } from "./call.js";
import { googleProvider } from "./provider.js";
import { googleCalendarReader } from "./read.js";

const PERSON = "ada@example.com";
const OTHER = "bob@example.com";
const SETTINGS = "https://remit.example/settings/accounts";
const LIST = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
const EVENTS = "https://www.googleapis.com/auth/calendar.events";
const MAIL = "https://mail.google.com/";
const BOTH: AccountServiceName[] = ["Mail", "Calendar"];

const providerAt = (
	google: RunningFakeGoogle,
	clientSecret = google.client.secret,
) =>
	googleProvider({
		client: {
			clientId: google.client.id,
			clientSecret,
			redirectUri: "https://remit.example/api/accounts/oauth/google/callback",
			services: BOTH,
		},
		overrides: {
			authorizationEndpoint: `${google.origin}/o/oauth2/v2/auth`,
			tokenEndpoint: `${google.origin}/token`,
		},
	}).provider;

/** A stand-in with two people, and the way through its sign-in page. */
const started = async () => {
	const google = await startFakeGoogle();
	after(() => google.close());
	await google.addAccount({ email: PERSON, id: "1234" });
	await google.addAccount({ email: OTHER, id: "5678" });
	const { signIn } = providerAt(google);
	const visit = async (
		services: AccountServiceName[],
		answer: SignInAnswer = {},
	): Promise<URLSearchParams> => {
		await google.nextSignIn(answer);
		const page = await fetch(
			signIn.authorizationUrl({ state: "signed", services, email: PERSON }),
			{ redirect: "manual" },
		);
		return new URL(page.headers.get("location") ?? "").searchParams;
	};
	const codeOf = async (...how: Parameters<typeof visit>) =>
		(await visit(...how)).get("code") ?? "";
	return {
		google,
		signIn,
		visit,
		codeOf,
		signInWith: async (...how: Parameters<typeof visit>) =>
			signIn.redeem(await codeOf(...how), how[0]),
	};
};

const failureOf = async (
	asked: Promise<unknown>,
): Promise<RefreshTokenError> => {
	const error = await asked.then(
		() => assert.fail("a refused request resolved"),
		(reason: unknown) => reason,
	);
	assert.ok(error instanceof RefreshTokenError);
	return error;
};

describe("Google's sign-in page", () => {
	const { signIn } = googleProvider({
		client: {
			clientId: "client-id",
			clientSecret: "client-secret",
			redirectUri: "https://remit.example/callback",
			services: BOTH,
		},
	}).provider;
	const pageFor = (services: AccountServiceName[], email?: string) =>
		new URL(signIn.authorizationUrl({ state: "signed", services, email }));

	it("asks again for consent, and for nothing from an earlier sign-in", () => {
		const url = pageFor(["Calendar"], PERSON);

		assert.equal(
			url.origin + url.pathname,
			"https://accounts.google.com/o/oauth2/v2/auth",
		);
		assert.deepEqual(Object.fromEntries(url.searchParams), {
			client_id: "client-id",
			response_type: "code",
			scope: `${LIST} ${EVENTS} openid email`,
			redirect_uri: "https://remit.example/callback",
			state: "signed",
			access_type: "offline",
			prompt: "consent",
			login_hint: PERSON,
		});
	});

	it("asks for mail only when the person picked it", () => {
		const scopeOf = (services: AccountServiceName[]) =>
			pageFor(services).searchParams.get("scope");

		assert.equal(scopeOf(["Mail"]), `${MAIL} openid email`);
		assert.equal(
			scopeOf(["Calendar", "Mail"]),
			`${MAIL} ${LIST} ${EVENTS} openid email`,
		);
	});

	it("gets no hint without an address", () => {
		assert.equal(pageFor(["Mail"]).searchParams.has("login_hint"), false);
	});
});

describe("coming back from Google", () => {
	it("says who signed in and what they gave", async () => {
		const { signIn, signInWith } = await started();
		const { refreshToken, ...grant } = await signInWith(BOTH);

		assert.ok(refreshToken);
		assert.deepEqual(grant, {
			providerAccountId: "1234",
			email: PERSON,
			grantedScopes: [MAIL, LIST, EVENTS],
		});
		assert.deepEqual(signIn.servicesGranted(grant.grantedScopes), BOTH);
	});

	for (const box of [LIST, EVENTS]) {
		it(`gives no calendar without the tick for ${box}`, async () => {
			const { signIn, signInWith } = await started();
			const grant = await signInWith(BOTH, { untick: [box] });

			assert.deepEqual(signIn.servicesGranted(grant.grantedScopes), ["Mail"]);
			assert.equal(
				signInReturnUrl(SETTINGS, "google", {
					kind: "ServicesMissing",
					email: grant.email,
					services: ["Calendar"],
				}),
				`${SETTINGS}?provider=google&oauthError=scope_not_granted&oauthEmail=ada%40example.com&missingServices=Calendar`,
			);
		});
	}

	it("says it when Google sent no refresh token", async () => {
		const { signInWith } = await started();
		const grant = await signInWith(BOTH, { withoutRefreshToken: true });

		assert.equal(grant.refreshToken, undefined);
		assert.equal(grant.providerAccountId, "1234");
	});

	it("says who came back when the person picked another account", async () => {
		const { signIn, signInWith } = await started();
		const grant = await signInWith(BOTH, { account: OTHER });

		assert.equal(grant.providerAccountId, "5678");
		assert.equal(grant.email, OTHER);
		assert.ok(!signIn.sameMailbox(grant.email, PERSON));
	});

	it("tells apart two people who had the same address", async () => {
		const { google, signInWith } = await started();
		const before = await signInWith(["Calendar"]);
		await google.addAccount({ email: PERSON, id: "9999" });
		const later = await signInWith(["Calendar"]);

		assert.equal(before.email, later.email);
		assert.notEqual(before.providerAccountId, later.providerAccountId);
	});

	it("has no code when the person stopped at Google", async () => {
		const { visit } = await started();
		const back = await visit(BOTH, { refuse: true });

		assert.equal(back.get("code"), null);
		assert.equal(
			signInReturnUrl(SETTINGS, "google", {
				kind: "Refused",
				code: back.get("error") ?? "",
			}),
			`${SETTINGS}?provider=google&oauthError=access_denied`,
		);
	});

	it("refuses a code that was used before", async () => {
		const { signIn, codeOf } = await started();
		const code = await codeOf(BOTH);
		await signIn.redeem(code, BOTH);

		const { error } = await failureOf(signIn.redeem(code, BOTH));
		assert.deepEqual(error, { kind: "reauth-required", code: "invalid_grant" });
	});
});

describe("who an ID token says it is", () => {
	const redeemed = async (claims?: object) => {
		const idToken =
			claims &&
			`header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.unsigned`;
		const answer = mock.method(globalThis, "fetch", async () =>
			Response.json({
				access_token: "access",
				expires_in: 3600,
				id_token: idToken,
			}),
		);
		const { signIn } = googleProvider({
			client: {
				clientId: "client-id",
				clientSecret: "client-secret",
				redirectUri: "https://remit.example/callback",
				services: BOTH,
			},
		}).provider;
		return signIn.redeem("code", BOTH).finally(() => answer.mock.restore());
	};

	it("takes no address that Google hasn't verified", async () => {
		const grant = await redeemed({
			sub: "1234",
			email: PERSON,
			email_verified: false,
		});
		assert.equal(grant.email, "");
	});

	it("gives nothing when the answer names no permissions", async () => {
		const grant = await redeemed({ sub: "1234" });
		assert.deepEqual(grant.grantedScopes, []);
	});

	for (const claims of [undefined, { email: PERSON, email_verified: true }]) {
		it(`stops without an account id in ${inspect(claims)}`, async () => {
			const { error } = await failureOf(redeemed(claims));
			assert.deepEqual(error, { kind: "transient", code: "no_account_id" });
		});
	}
});

describe("refreshing a token at Google", () => {
	it("gives one that reads the calendar", async () => {
		const { google, signIn, signInWith } = await started();
		const { refreshToken = "" } = await signInWith(["Calendar"]);

		const { accessToken, expiresAt, ...token } = await signIn.refresh(
			refreshToken,
			"Calendar",
		);

		assert.deepEqual(token, { grantedScopes: [LIST, EVENTS] });
		assert.ok(expiresAt > Date.now() / 1000);
		const { listCalendars } = googleCalendarReader(
			googleCaller(`${google.origin}/calendar/v3`),
		);
		const [calendar] = await listCalendars(accessToken);
		assert.equal(calendar.calendarId, PERSON);
	});

	it("ends the sign-in when Google ended it", async () => {
		const { google, signIn, signInWith } = await started();
		const { refreshToken = "" } = await signInWith(BOTH);
		await google.endSignIn(PERSON);

		const { error } = await failureOf(signIn.refresh(refreshToken, "Mail"));
		assert.deepEqual(error, { kind: "reauth-required", code: "invalid_grant" });
	});

	it("keeps the sign-in when Google refuses the client", async () => {
		const { google, signInWith } = await started();
		const { refreshToken = "" } = await signInWith(BOTH);
		const { signIn } = providerAt(google, "wrong-secret");

		const { error } = await failureOf(signIn.refresh(refreshToken, "Mail"));
		assert.deepEqual(error, { kind: "config", code: "invalid_client" });
	});

	for (const [status, reason, kind] of [
		[401, "deleted_client", "config"],
		[401, "disabled_client", "config"],
		[401, "unauthorized_client", "config"],
		[400, "redirect_uri_mismatch", "config"],
		[429, "rate_limit_exceeded", "transient"],
		[503, "backend_error", "transient"],
		[400, "something_new", "transient"],
	] as const) {
		it(`reads ${status} ${reason} as ${kind}`, async () => {
			const { google, signIn } = await started();
			await google.failNext({ path: "/token", with: { status, reason } });

			const { error } = await failureOf(signIn.refresh("stored", "Mail"));
			assert.deepEqual(error, { kind, code: reason });
		});
	}

	it("keeps the sign-in when the answer gets lost", async () => {
		const { google, signIn, signInWith } = await started();
		const { refreshToken = "" } = await signInWith(BOTH);
		await google.failNext({ path: "/token", with: "LoseAnswer" });

		const { error } = await failureOf(signIn.refresh(refreshToken, "Mail"));
		assert.deepEqual(error, { kind: "transient", code: "network_error" });
		assert.ok((await signIn.refresh(refreshToken, "Mail")).accessToken);
	});
});

it("puts no secret, code or token in an error or an address", async () => {
	const { google, signIn, codeOf, signInWith } = await started();
	const { refreshToken = "" } = await signInWith(BOTH);
	const code = await codeOf(BOTH);
	const refused = providerAt(google, "wrong-secret").signIn;
	const shown = [
		signIn.authorizationUrl({ state: "signed", services: BOTH }),
		inspect(await failureOf(refused.redeem(code, BOTH))),
		inspect(await failureOf(refused.refresh(refreshToken, "Mail"))),
	];
	await google.failNext({ path: "/token", times: 2, with: "LoseRequest" });
	shown.push(
		inspect(await failureOf(signIn.redeem(code, BOTH))),
		inspect(await failureOf(signIn.refresh(refreshToken, "Mail"))),
	);
	await google.endSignIn(PERSON);
	shown.push(
		inspect(await failureOf(signIn.redeem(code, BOTH))),
		inspect(await failureOf(signIn.refresh(refreshToken, "Mail"))),
	);

	for (const secret of [
		google.client.secret,
		"wrong-secret",
		code,
		refreshToken,
	]) {
		assert.ok(secret);
		for (const text of shown) assert.ok(!text.includes(secret), text);
	}
});

describe("whether two addresses are one mailbox at Google", () => {
	const { sameMailbox } = googleProvider({}).provider.signIn;

	for (const [a, b, same] of [
		["a.da@gmail.com", "Ada@Gmail.com", true],
		["a.da@googlemail.com", "ada@gmail.com", true],
		["Ada@Example.com", "ada@example.com", true],
		["a.da@example.com", "ada@example.com", false],
		["ada@gmail.com", "ada@example.com", false],
		["ada@gmail.com", "bob@gmail.com", false],
		["ada+list@gmail.com", "ada@gmail.com", false],
	] as const) {
		it(`${a} and ${b}: ${same}`, () => {
			assert.equal(sameMailbox(a, b), same);
		});
	}
});

it("knows its permissions without a client, and signs nobody in", async () => {
	const { client, provider } = googleProvider({});

	assert.equal(client, undefined);
	assert.deepEqual(provider.signIn.servicesGranted([MAIL]), ["Mail"]);
	const { error } = await failureOf(provider.signIn.refresh("stored", "Mail"));
	assert.deepEqual(error, { kind: "config", code: "client_not_configured" });
});
