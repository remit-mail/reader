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
	calendar: {},
} as AccountProvider;

test("a person can sign in for what the client and the provider both have", () => {
	assert.deepEqual(offeredServices({ provider, client }), BOTH);
	assert.deepEqual(offeredServices({ provider }), []);
	for (const [part, left] of [
		["mail", "Calendar"],
		["calendar", "Mail"],
	]) {
		const without = { ...provider, [part]: undefined };
		assert.deepEqual(offeredServices({ provider: without, client }), [left]);
	}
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
