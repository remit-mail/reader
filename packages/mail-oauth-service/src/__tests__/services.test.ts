import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AccountProvider,
	type AccountServiceName,
	bringsNoMail,
	offeredServices,
} from "../index.js";

const BOTH: AccountServiceName[] = ["Mail", "Calendar"];
const client = {
	clientId: "client",
	clientSecret: "secret",
	redirectUri: "https://remit.example/callback",
	services: BOTH,
};
const provider = {
	signIn: {
		servicesGranted: (scopes) => BOTH.filter((one) => scopes.includes(one)),
	},
	mail: {},
} as AccountProvider;

test("a person can sign in for what the client and the provider both have", () => {
	assert.deepEqual(offeredServices({ provider, client }), BOTH);
	assert.deepEqual(offeredServices({ provider }), []);
	const withoutMail = { ...provider, mail: undefined };
	assert.deepEqual(offeredServices({ provider: withoutMail, client }), [
		"Calendar",
	]);
});

test("mail that was given and turned off still belongs to the sign-in", () => {
	const syncedServices: AccountServiceName[] = ["Calendar"];
	for (const [grantedScopes, noMail] of [
		[["Calendar"], true],
		[BOTH, false],
	] as const) {
		assert.equal(
			bringsNoMail(provider, { syncedServices, grantedScopes }),
			noMail,
		);
	}
});
