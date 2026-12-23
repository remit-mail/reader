import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AccountService } from "@remit/domain-enums";
import {
	type AccountServiceName,
	RefreshTokenError,
	redeemServices,
	type SignInGrant,
} from "../index.js";

const signedIn: SignInGrant = {
	providerAccountId: "",
	email: "person@example.com",
	refreshToken: "first",
	grantedScopes: ["mail"],
};

const refusing = (kind: "reauth-required" | "config" | "transient") => () =>
	Promise.reject(new RefreshTokenError({ kind, code: "refused" }));

describe("redeeming more services after a sign-in", () => {
	test("adds what each token covers and hands the newest refresh token on", async () => {
		const asked: [string, AccountServiceName][] = [];

		const grant = await redeemServices(
			async (refreshToken, service) => {
				asked.push([refreshToken, service]);
				return {
					accessToken: "access",
					expiresAt: 0,
					refreshToken: asked.length === 1 ? "second" : undefined,
					grantedScopes: ["mail", service],
				};
			},
			signedIn,
			[AccountService.Calendar, AccountService.Mail],
		);

		assert.deepEqual(asked, [
			["first", AccountService.Calendar],
			["second", AccountService.Mail],
		]);
		assert.deepEqual(grant, {
			...signedIn,
			refreshToken: "second",
			grantedScopes: ["mail", "Calendar", "Mail"],
		});
	});

	for (const kind of ["reauth-required", "config"] as const) {
		test(`leaves out a service whose token is refused as ${kind}`, async () => {
			assert.deepEqual(
				await redeemServices(refusing(kind), signedIn, [
					AccountService.Calendar,
				]),
				signedIn,
			);
		});
	}

	test("fails when the provider can't be reached, because that says nothing about the consent", async () => {
		await assert.rejects(
			redeemServices(refusing("transient"), signedIn, [
				AccountService.Calendar,
			]),
			RefreshTokenError,
		);
	});

	test("asks for nothing without a refresh token", async () => {
		const { refreshToken: _none, ...without } = signedIn;

		assert.deepEqual(
			await redeemServices(refusing("transient"), without, [
				AccountService.Calendar,
			]),
			without,
		);
	});
});
