import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AccountService } from "@remit/domain-enums";
import { noopLogger } from "@remit/logger";
import {
	type AccessToken,
	type AccountServiceName,
	createAccessTokenService,
	type ListedProvider,
	type ProviderList,
	RefreshTokenError,
} from "../index.js";

type Refresh = (
	refreshToken: string,
	service: AccountServiceName,
) => Promise<AccessToken>;

const tokenFor = (accessToken: string, expiresIn = 3600): AccessToken => ({
	accessToken,
	expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
	grantedScopes: [],
});

const listing =
	(refresh: Refresh): ProviderList =>
	async () => [
		{
			provider: { key: "made-up", signIn: { refresh } },
		} as unknown as ListedProvider,
	];

const request = {
	accountId: "account-1",
	provider: "made-up",
	service: AccountService.Mail,
	refreshToken: "refresh-token",
	signedInAt: 1,
};

describe("the access tokens of an account", () => {
	test("one that still holds is handed out again", async () => {
		const asked: string[] = [];
		const tokens = createAccessTokenService(
			listing(async (refreshToken, service) => {
				asked.push(`${refreshToken} ${service}`);
				return tokenFor("access");
			}),
			noopLogger,
		);

		assert.equal((await tokens.getAccessToken(request)).accessToken, "access");
		assert.equal((await tokens.getAccessToken(request)).accessToken, "access");
		assert.deepEqual(asked, ["refresh-token Mail"]);
	});

	test("a replaced refresh token is handed out once, so it can't undo a later sign-in", async () => {
		const tokens = createAccessTokenService(
			listing(async () => ({ ...tokenFor("access"), refreshToken: "newer" })),
			noopLogger,
		);

		assert.equal((await tokens.getAccessToken(request)).refreshToken, "newer");
		assert.equal(
			(await tokens.getAccessToken(request)).refreshToken,
			undefined,
		);
	});

	test("one that ends within five minutes is replaced", async () => {
		const issued = [tokenFor("first", 4 * 60), tokenFor("second")];
		const tokens = createAccessTokenService(
			listing(async () => issued.shift() ?? assert.fail("a third refresh")),
			noopLogger,
		);

		assert.equal((await tokens.getAccessToken(request)).accessToken, "first");
		assert.equal((await tokens.getAccessToken(request)).accessToken, "second");
	});

	test("ten callers at once share one refresh", async () => {
		let refreshes = 0;
		const tokens = createAccessTokenService(
			listing(async () => tokenFor(`access-${++refreshes}`)),
			noopLogger,
		);

		const answers = await Promise.all(
			Array.from({ length: 10 }, () => tokens.getAccessToken(request)),
		);

		assert.deepEqual(
			new Set(answers.map(({ accessToken }) => accessToken)),
			new Set(["access-1"]),
		);
	});

	test("each account and each service has its own", async () => {
		let refreshes = 0;
		const tokens = createAccessTokenService(
			listing(async () => tokenFor(`access-${++refreshes}`)),
			noopLogger,
		);

		await tokens.getAccessToken(request);
		await tokens.getAccessToken({ ...request, accountId: "account-2" });
		await tokens.getAccessToken({
			...request,
			service: AccountService.Calendar,
		});

		assert.equal(refreshes, 3);
	});

	test("a new sign-in gets a token of its own, also while the old one is refreshed", async () => {
		const refused = new RefreshTokenError({
			kind: "reauth-required",
			code: "invalid_grant",
		});
		const answers = Promise.withResolvers<AccessToken>();
		const tokens = createAccessTokenService(
			listing(async (refreshToken) =>
				refreshToken === "newer" ? tokenFor("new") : answers.promise,
			),
			noopLogger,
		);
		const newer = { ...request, refreshToken: "newer", signedInAt: 2 };

		const old = tokens.getAccessToken(request);
		assert.equal((await tokens.getAccessToken(newer)).accessToken, "new");
		answers.reject(refused);
		await assert.rejects(old, refused);
		assert.equal((await tokens.getAccessToken(newer)).accessToken, "new");
	});

	test("a new sign-in doesn't get the token that is kept from the old one", async () => {
		const tokens = createAccessTokenService(
			listing(async (refreshToken) => tokenFor(`access for ${refreshToken}`)),
			noopLogger,
		);

		await tokens.getAccessToken(request);
		const { accessToken } = await tokens.getAccessToken({
			...request,
			refreshToken: "newer",
			signedInAt: 2,
		});
		assert.equal(accessToken, "access for newer");
	});

	test("a refresh token that another process renewed keeps the access token", async () => {
		let refreshes = 0;
		const tokens = createAccessTokenService(
			listing(async () => tokenFor(`access-${++refreshes}`)),
			noopLogger,
		);

		await tokens.getAccessToken(request);
		await tokens.getAccessToken({ ...request, refreshToken: "renewed" });
		assert.equal(refreshes, 1);
	});

	test("the refusal of a refresh token doesn't reach the one after it", async () => {
		const answers = Promise.withResolvers<AccessToken>();
		const tokens = createAccessTokenService(
			listing(async (refreshToken) =>
				refreshToken === "renewed" ? tokenFor("access") : answers.promise,
			),
			noopLogger,
		);

		const old = tokens.getAccessToken(request);
		const renewed = { ...request, refreshToken: "renewed" };
		assert.equal((await tokens.getAccessToken(renewed)).accessToken, "access");
		answers.reject(new Error("invalid_grant"));
		await assert.rejects(old);
	});

	test("one that the provider refused isn't handed out again", async () => {
		let refreshes = 0;
		const tokens = createAccessTokenService(
			listing(async () => tokenFor(`access-${++refreshes}`)),
			noopLogger,
		);
		const answer = async (refused?: string) =>
			(await tokens.getAccessToken({ ...request, refused })).accessToken;

		assert.equal(await answer(), "access-1");
		assert.equal(await answer("access-1"), "access-2");
		assert.equal(await answer("access-1"), "access-2");
		assert.equal(await answer(), "access-2");
	});

	test("a fresh one is new, also while the last one still holds", async () => {
		let refreshes = 0;
		const tokens = createAccessTokenService(
			listing(async () => tokenFor(`access-${++refreshes}`)),
			noopLogger,
		);
		const answer = async (fresh?: boolean) =>
			(await tokens.getAccessToken({ ...request, fresh })).accessToken;

		assert.equal(await answer(), "access-1");
		assert.equal(await answer(true), "access-2");
		assert.equal(await answer(), "access-2");
		assert.equal(await answer(true), "access-3");
	});

	test("a refused client gives the operator one alert, however many callers wait", async () => {
		const alerts: unknown[] = [];
		const answers = Promise.withResolvers<AccessToken>();
		const tokens = createAccessTokenService(
			listing(() => answers.promise),
			{ ...noopLogger, error: (fields: unknown) => alerts.push(fields) },
		);

		const callers = [1, 2].map(() => tokens.getAccessToken(request));
		answers.reject(
			new RefreshTokenError({ kind: "config", code: "invalid_client" }),
		);
		await Promise.allSettled(callers);

		assert.deepEqual(alerts, [
			{
				alert: "sign_in_client_refused",
				accountId: "account-1",
				provider: "made-up",
				errorCode: "invalid_client",
			},
		]);
	});

	test("a failed refresh reaches the caller and isn't kept", async () => {
		const refused = new RefreshTokenError({
			kind: "transient",
			code: "network_error",
		});
		const outcomes: (() => AccessToken)[] = [
			() => {
				throw refused;
			},
			() => tokenFor("access"),
		];
		const tokens = createAccessTokenService(
			listing(async () => (outcomes.shift() ?? assert.fail())()),
			noopLogger,
		);

		await assert.rejects(tokens.getAccessToken(request), refused);
		assert.equal((await tokens.getAccessToken(request)).accessToken, "access");
	});

	test("a provider this host doesn't list is an error", async () => {
		const tokens = createAccessTokenService(async () => [], noopLogger);

		await assert.rejects(
			tokens.getAccessToken(request),
			/lists no provider "made-up"/,
		);
	});
});
