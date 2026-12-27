import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { inspect } from "node:util";
import { createLogger, setLogger } from "@remit/logger";
import {
	type AccountProvider,
	type ProviderPlugin,
	providersFromSettings,
	type SignInClient,
} from "../index.js";

const connected: { client?: SignInClient; overrides?: object }[] = [];
const plugin = (key: string, settings: string): ProviderPlugin => ({
	key,
	settings,
	connect: (client, overrides) => {
		if (client?.clientId === "refused") throw new Error("not a client of ours");
		connected.push({ client, overrides });
		return { key } as AccountProvider;
	},
});
const PLUGINS = [plugin("example", "EXAMPLE"), plugin("other", "OTHER_OAUTH")];

const SETTINGS = {
	PUBLIC_ORIGIN: "https://mail.example.com",
	EXAMPLE_CLIENT_ID: "client",
	EXAMPLE_CLIENT_SECRET: "secret",
	OTHER_OAUTH_CLIENT_ID: "other-client",
	OTHER_OAUTH_CLIENT_SECRET: "other-secret",
};
const CLIENT: SignInClient = {
	clientId: "client",
	clientSecret: "secret",
	redirectUri: "https://mail.example.com/api/accounts/oauth/example/callback",
	services: ["Mail", "Calendar"],
};

const clientsWith = async (settings: object) =>
	Object.fromEntries(
		(await providersFromSettings(PLUGINS, settings)()).map(
			({ provider, client }) => [provider.key, client],
		),
	);

const alerts: unknown[] = [];
beforeEach(() => {
	alerts.length = 0;
	connected.length = 0;
	setLogger({
		...createLogger(),
		error: (...args: unknown[]) => alerts.push(args),
	} as ReturnType<typeof createLogger>);
});

test("connects a plugin from its settings, as text or as a binding", async () => {
	const bound = { get: async () => " secret\n" };
	for (const EXAMPLE_CLIENT_SECRET of ["secret", bound]) {
		const { example } = await clientsWith({
			...SETTINGS,
			EXAMPLE_CLIENT_SECRET,
		});
		assert.deepEqual(example, CLIENT);
	}
});

test("takes a client that arrives while the host runs", async () => {
	let secret: string | undefined;
	const EXAMPLE_CLIENT_SECRET = {
		get: async () => secret ?? Promise.reject(new Error("no such secret")),
	};
	const list = providersFromSettings(PLUGINS, {
		...SETTINGS,
		EXAMPLE_CLIENT_SECRET,
	});
	assert.equal((await list())[0]?.client, undefined);
	secret = "secret";
	assert.deepEqual((await list())[0]?.client, CLIENT);
});

test("offers only the services in the settings", async () => {
	const { example, other } = await clientsWith({
		...SETTINGS,
		EXAMPLE_SERVICES: "Calendar, Mail",
		OTHER_OAUTH_SERVICES: "Calendar",
	});
	assert.deepEqual(example?.services, ["Calendar", "Mail"]);
	assert.deepEqual(other?.services, ["Calendar"]);
});

test("hands the overrides to the plugin, also without a client", async () => {
	const EXAMPLE_OVERRIDES = '{"tokenEndpoint":"http://127.0.0.1/token"}';
	await clientsWith({ EXAMPLE_OVERRIDES });
	assert.deepEqual(connected, [
		{
			client: undefined,
			overrides: { tokenEndpoint: "http://127.0.0.1/token" },
		},
		{ client: undefined, overrides: undefined },
	]);
	assert.deepEqual(alerts, []);
});

test("keeps every other provider when a client can't be read, and logs no value", async () => {
	const locked = {
		get: async () => {
			throw new Error("the store is closed");
		},
	};
	for (const wrong of [
		{ EXAMPLE_CLIENT_SECRET: locked },
		{ EXAMPLE_CLIENT_ID: "refused" },
		{ EXAMPLE_SERVICES: "a-pasted-secret" },
		{ EXAMPLE_OVERRIDES: "a-pasted-secret" },
	]) {
		alerts.length = 0;
		const { example, other } = await clientsWith({ ...SETTINGS, ...wrong });
		assert.equal(example, undefined);
		assert.equal(other?.clientId, "other-client");
		const log = inspect(alerts, { depth: null });
		assert.match(log, /sign_in_client_unreadable/);
		assert.match(log, /'example'/);
		for (const value of ["refused", "a-pasted-secret", "'secret'"]) {
			assert.ok(!log.includes(value), log);
		}
	}
});
