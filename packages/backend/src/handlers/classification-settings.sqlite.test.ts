import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
	after,
	afterEach,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import type {
	ClassificationConfigured,
	UserSettingsResponse,
} from "@remit/api-openapi-types";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountSettingName,
	ClassificationPresetId,
} from "@remit/domain-enums";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
	type SqliteRepositories,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import {
	createSecretsService,
	deserializeEncryptedPayload,
	type SecretsService,
	type SerializedEncryptedPayload,
} from "@remit/secrets-service";
import type {
	APIGatewayProxyEvent,
	Context as LambdaContext,
} from "aws-lambda";
import type { Context } from "openapi-backend";
import { lambdaHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import { formatResponse } from "../response.js";
import type { RemitClient } from "../service/data-client.js";
import { exportIdentity } from "../service/export-identity.js";
import type { QueueName } from "../service/queues.js";
import { captureStdout, restoreStdout } from "../stdout-capture-fixture.js";
import type { HandlerContext } from "../types.js";
import { configOperations } from "./config.js";
import { UserSettingsOperations } from "./user-settings.js";

const ConfigOperations = configOperations(exportIdentity);

const SUB = "classification-sub-1528";
const ACCOUNT_CONFIG_ID = deriveAccountConfigId(SUB);
const JEV_KEY = "sk-jev-0123456789abcdef";

const dataKey = randomBytes(32);
const secrets: SecretsService = createSecretsService({
	generateDataKey: async () => ({ plaintext: dataKey, encrypted: dataKey }),
	decryptDataKey: async () => dataKey,
});

let repos: SqliteRepositories;
let close: () => void;

const caller = (): HandlerContext<QueueName> => ({
	client: {
		...repos,
		secrets,
		spam: {
			spamPipeline: [{ name: "Inline", thresholds: { state: "Unset" } }],
		},
	} as unknown as RemitClient,
	config: testApiConfig(),
	identity: {
		kind: "user",
		accountConfigId: ACCOUNT_CONFIG_ID,
		sub: SUB,
		email: "caller@example.com",
	},
});

const context = (requestBody?: unknown): Context =>
	({ request: { params: {}, requestBody } }) as unknown as Context;

interface Answer {
	statusCode: number;
	body: string;
}

const respond = async (run: () => Promise<unknown>): Promise<Answer> =>
	run().then(
		(body) => formatResponse(body as Record<string, unknown>),
		(error: unknown) => handleError(error),
	);

const patch = (input: Record<string, unknown>): Promise<Answer> =>
	respond(() =>
		UserSettingsOperations.UserSettingsOperations_updateUserSettings(
			context(input),
			caller(),
		),
	);

const clear = (): Promise<Answer> =>
	respond(() =>
		UserSettingsOperations.UserSettingsOperations_clearClassificationProvider(
			context(),
			caller(),
		),
	);

const read = async (): Promise<UserSettingsResponse> =>
	UserSettingsOperations.UserSettingsOperations_getUserSettings(
		context(),
		caller(),
	) as Promise<UserSettingsResponse>;

const configured = async (): Promise<ClassificationConfigured> => {
	const { classification } = await read();
	assert.equal(classification.state, "Configured");
	return classification as ClassificationConfigured;
};

const storedKey = () =>
	repos.accountSetting.get(
		ACCOUNT_CONFIG_ID,
		AccountSettingName.ClassificationApiKey,
	);

const storeKeyAsEarlierVersion = async (): Promise<void> => {
	const stored = await storedKey();
	assert.ok(stored?.value.kind === "Map");
	const { baseUrl: _, ...earlier } = stored.value.value;
	await repos.accountSetting.upsert({
		accountConfigId: ACCOUNT_CONFIG_ID,
		name: AccountSettingName.ClassificationApiKey,
		value: { kind: "Map", value: earlier },
	});
};

const classificationRows = async () =>
	(await repos.accountSetting.listByAccountConfig(ACCOUNT_CONFIG_ID)).filter(
		(row) => row.name.startsWith("Classification"),
	);

const savedNames = async () =>
	(await classificationRows()).map((row) => row.name).sort();

const saveJev = (): Promise<Answer> =>
	patch({
		classificationPresetId: ClassificationPresetId.Jev,
		classificationApiKey: JEV_KEY,
	});

beforeEach(async () => {
	const store = createShippedSqliteDb();
	close = store.close;
	repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	await repos.accountConfig.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		userId: SUB,
	});
});

afterEach(() => {
	close();
});

after(() => {
	restoreStdout();
});

describe("a saved classification provider", () => {
	it("reads back with classification off", async () => {
		const saved = await saveJev();

		assert.equal(saved.statusCode, 200);
		assert.deepEqual(await configured(), {
			state: "Configured",
			presetId: ClassificationPresetId.Jev,
			model: "jev-latest",
			baseUrl: "https://api.typesafe.ai",
			enabled: false,
			dailyLimit: 500,
			usage: [],
		});
	});

	it("is refused without a key the preset needs, and nothing is stored", async () => {
		const refused = await patch({
			classificationPresetId: ClassificationPresetId.Jev,
		});

		assert.equal(refused.statusCode, 400);
		assert.match(refused.body, /classificationApiKey/);
		assert.deepEqual(await classificationRows(), []);
		assert.equal((await read()).classification.state, "NotConfigured");
	});

	it("reads an empty model back as the preset's default model", async () => {
		await patch({
			classificationPresetId: ClassificationPresetId.Mistral,
			classificationModel: "",
			classificationApiKey: "mistral-key",
		});

		assert.equal((await configured()).model, "ministral-8b-latest");
	});

	it("deletes the old key when another preset is saved", async () => {
		await saveJev();

		const switched = await patch({
			classificationPresetId: ClassificationPresetId.Local,
		});

		assert.equal(switched.statusCode, 200);
		assert.equal(await storedKey(), null);
		const now = await configured();
		assert.equal(now.presetId, ClassificationPresetId.Local);
	});

	it("stores the key as ciphertext and never answers with it", async () => {
		const saved = await saveJev();

		assert.doesNotMatch(saved.body, new RegExp(JEV_KEY));
		assert.doesNotMatch(JSON.stringify(await read()), new RegExp(JEV_KEY));
		const row = await storedKey();
		assert.ok(row);
		assert.equal(row.value.kind, "Map");
		assert.doesNotMatch(JSON.stringify(row.value), new RegExp(JEV_KEY));
		assert.equal(
			await secrets.decrypt(
				deserializeEncryptedPayload(
					row.value.value as unknown as SerializedEncryptedPayload,
				),
			),
			JEV_KEY,
		);
	});

	it("keeps the preset and replaces the stored key on a new key", async () => {
		await saveJev();
		const keyBefore = await storedKey();

		const rekeyed = await patch({ classificationApiKey: "sk-jev-rotated" });

		assert.equal(rekeyed.statusCode, 200);
		const now = await configured();
		assert.equal(now.presetId, ClassificationPresetId.Jev);
		assert.notDeepEqual((await storedKey())?.value, keyBefore?.value);
	});

	it("asks for the key again when the base URL changes, and stores nothing without it", async () => {
		await saveJev();
		const before = await classificationRows();

		const refused = await patch({
			classificationBaseUrl: "https://own.example",
		});

		assert.equal(refused.statusCode, 400);
		assert.match(refused.body, /classification_api_key_required/);
		assert.deepEqual(await classificationRows(), before);

		const saved = await patch({
			classificationBaseUrl: "https://own.example",
			classificationApiKey: "sk-own",
		});

		assert.equal(saved.statusCode, 200, saved.body);
		assert.equal((await configured()).baseUrl, "https://own.example");
	});

	it("saved by an earlier version keeps working until its saved base URL changes", async () => {
		await patch({
			classificationPresetId: ClassificationPresetId.Jev,
			classificationBaseUrl: "https://own.example",
			classificationApiKey: JEV_KEY,
		});
		await storeKeyAsEarlierVersion();

		const other = await patch({ classificationModel: "jev-2" });

		assert.equal(other.statusCode, 200, other.body);
		assert.equal((await configured()).baseUrl, "https://own.example");

		const moved = await patch({
			classificationBaseUrl: "https://moved.example",
		});

		assert.equal(moved.statusCode, 400);
		assert.match(moved.body, /classification_api_key_required/);
		assert.equal((await configured()).baseUrl, "https://own.example");
	});

	it("is cleared with every classification setting, so classification is off", async () => {
		await saveJev();
		await patch({ classificationEnabled: true, classificationDailyLimit: 50 });

		const cleared = await clear();

		assert.equal(cleared.statusCode, 200);
		assert.deepEqual(await classificationRows(), []);
		assert.equal((await read()).classification.state, "NotConfigured");
	});
});

describe("a provider that cannot run", () => {
	it("reads back as its own state, not a failure", async () => {
		const handler = lambdaHandler(async () => caller().client, testApiConfig());
		for (const [presetId, reason] of [
			[ClassificationPresetId.Jev, "NoApiKey"],
			[ClassificationPresetId.OpenAiCompatible, "NoBaseUrl"],
		] as const) {
			await repos.accountSetting.upsert({
				accountConfigId: ACCOUNT_CONFIG_ID,
				name: AccountSettingName.ClassificationPresetId,
				value: { kind: "String", value: presetId },
			});

			const result = await handler(
				{
					httpMethod: "GET",
					path: "/settings",
					headers: {},
					requestContext: {
						authorizer: { claims: { sub: SUB, email: "caller@example.com" } },
					},
				} as unknown as APIGatewayProxyEvent,
				{ awsRequestId: `req-unrunnable-${reason}` } as LambdaContext,
			);

			assert.equal(result.statusCode, 200, result.body);
			assert.deepEqual(
				(JSON.parse(result.body) as UserSettingsResponse).classification,
				{ state: "Unrunnable", presetId, reason },
			);
		}
	});
});

describe("a config export", () => {
	it("carries no classification key, in plain text or as ciphertext", async () => {
		await saveJev();

		const exported = JSON.stringify(
			await ConfigOperations.ConfigOperations_exportConfig(context(), caller()),
		);

		assert.doesNotMatch(exported, new RegExp(JEV_KEY));
		assert.doesNotMatch(exported, /ClassificationApiKey|encryptedDek/);
	});
});

describe("a request naming a preset", () => {
	it("is refused with 400 when the preset id is unknown", async () => {
		const handler = lambdaHandler(async () => caller().client, testApiConfig());

		const result = await handler(
			{
				httpMethod: "PATCH",
				path: "/settings",
				headers: { "content-type": "application/json" },
				requestContext: {
					authorizer: { claims: { sub: SUB, email: "caller@example.com" } },
				},
				body: JSON.stringify({
					classificationPresetId: "Cohere",
					classificationApiKey: JEV_KEY,
				}),
			} as unknown as APIGatewayProxyEvent,
			{ awsRequestId: "req-unknown-preset" } as LambdaContext,
		);

		assert.equal(result.statusCode, 400, result.body);
		assert.deepEqual(await classificationRows(), []);
	});
});

describe("connecting OpenRouter", () => {
	const CODE = "auth-code-0123456789";
	const VERIFIER = "verifier-0123456789".repeat(3);
	const OPEN_ROUTER_KEY = "sk-or-v1-0123456789abcdef";
	const SECRETS = new RegExp([CODE, VERIFIER, OPEN_ROUTER_KEY].join("|"));

	const connect = (
		t: TestContext,
		openRouter: () => Promise<Response>,
		body = { code: CODE, codeVerifier: VERIFIER },
	) => {
		const sent = t.mock.method(
			globalThis,
			"fetch",
			async (_url: string, _init: RequestInit) => openRouter(),
		);
		const handler = lambdaHandler(async () => caller().client, testApiConfig());
		return captureStdout(() =>
			handler(
				{
					httpMethod: "POST",
					path: "/settings/classification-provider/openrouter",
					headers: { "content-type": "application/json" },
					requestContext: {
						authorizer: { claims: { sub: SUB, email: "caller@example.com" } },
					},
					body: JSON.stringify(body),
				} as unknown as APIGatewayProxyEvent,
				{ awsRequestId: "req-connect" } as LambdaContext,
			),
		).then(({ result, logged }) => {
			assert.doesNotMatch(result.body, SECRETS);
			assert.doesNotMatch(logged, SECRETS);
			return { result, logged, sent: sent.mock.calls };
		});
	};

	const givesKey = async () =>
		Response.json({ key: OPEN_ROUTER_KEY, user_id: null });

	it("swaps the code for a key, stores it encrypted in place of the old provider and turns classification on", async (t) => {
		await patch({
			classificationPresetId: ClassificationPresetId.Jev,
			classificationModel: "jev-2",
			classificationBaseUrl: "https://own.example",
			classificationApiKey: JEV_KEY,
		});

		const { result, sent } = await connect(t, givesKey);

		assert.equal(result.statusCode, 200, result.body);
		assert.equal(sent.length, 1);
		const [url, init] = sent[0].arguments;
		assert.equal(url, "https://openrouter.ai/api/v1/auth/keys");
		assert.deepEqual(JSON.parse(String(init?.body)), {
			code: CODE,
			code_verifier: VERIFIER,
			code_challenge_method: "S256",
		});
		const now = await configured();
		assert.deepEqual(JSON.parse(result.body).classification, now);
		assert.equal(now.presetId, ClassificationPresetId.OpenRouter);
		assert.equal(now.enabled, true);
		assert.equal(now.baseUrl, "https://openrouter.ai/api");
		assert.equal(now.model, "typesafe/jev-1.14");
		assert.deepEqual(await savedNames(), [
			"ClassificationApiKey",
			"ClassificationEnabled",
			"ClassificationPresetId",
		]);
		assert.doesNotMatch(JSON.stringify(await classificationRows()), SECRETS);
		const row = await storedKey();
		assert.equal(
			await secrets.decrypt(
				deserializeEncryptedPayload(
					row?.value.value as unknown as SerializedEncryptedPayload,
				),
			),
			OPEN_ROUTER_KEY,
		);
	});

	it("again keeps the model and drops a saved address", async (t) => {
		await patch({
			classificationPresetId: ClassificationPresetId.OpenRouter,
			classificationModel: "typesafe/jev-1.13",
			classificationBaseUrl: "https://own.example",
			classificationApiKey: "sk-or-v1-earlier",
		});

		const { result } = await connect(t, givesKey);

		assert.equal(result.statusCode, 200, result.body);
		const now = await configured();
		assert.equal(now.baseUrl, "https://openrouter.ai/api");
		assert.equal(now.model, "typesafe/jev-1.13");
	});

	for (const [title, openRouter, code, logs] of [
		[
			"a refusal",
			async () => Response.json({ error: { code: 403 } }, { status: 403 }),
			"open_router_refused",
			'"status":403',
		],
		[
			"a failure at OpenRouter",
			async () => Response.json({ error: { code: 500 } }, { status: 500 }),
			"open_router_unreachable",
			'"status":500',
		],
		[
			"an answer without a key",
			async () => Response.json({ user_id: null }),
			"open_router_unreachable",
			'"status":200',
		],
		[
			"an answer that is not JSON",
			async () => new Response(OPEN_ROUTER_KEY),
			"open_router_unreachable",
			'"status":200',
		],
		[
			"no answer in time",
			async () => {
				throw new DOMException(`${CODE} took too long`, "TimeoutError");
			},
			"open_router_unreachable",
			'"errorName":"TimeoutError"',
		],
	] as const) {
		it(`changes nothing after ${title}`, async (t) => {
			await saveJev();
			const before = await classificationRows();

			const { result, logged } = await connect(t, openRouter);

			assert.equal(result.statusCode, 400, result.body);
			assert.equal(JSON.parse(result.body).code, code);
			assert.ok(logged.includes(logs), logged);
			assert.deepEqual(await classificationRows(), before);
		});
	}

	it("refuses a verifier that is too short without asking OpenRouter", async (t) => {
		const { result, sent } = await connect(t, givesKey, {
			code: CODE,
			codeVerifier: VERIFIER.slice(0, 42),
		});

		assert.equal(result.statusCode, 400, result.body);
		assert.doesNotMatch(result.body, /verifier-0/);
		assert.equal(sent.length, 0);
	});
});

describe("switching classification", () => {
	it("on is refused when no provider is saved", async () => {
		const refused = await patch({ classificationEnabled: true });

		assert.equal(refused.statusCode, 400);
		assert.match(refused.body, /classification_not_configured/);
		assert.deepEqual(await classificationRows(), []);
	});

	it("off with no provider saved stores nothing", async () => {
		const answered = await patch({ classificationEnabled: false });

		assert.equal(answered.statusCode, 200);
		assert.deepEqual(await classificationRows(), []);
	});

	it("off keeps the provider and its key", async () => {
		await saveJev();
		await patch({ classificationEnabled: true });

		await patch({ classificationEnabled: false });

		const now = await configured();
		assert.equal(now.enabled, false);
		assert.equal(now.presetId, ClassificationPresetId.Jev);
		assert.ok(await storedKey());
	});
});

describe("without a session", () => {
	it("every classification operation answers 401", async () => {
		const handler = lambdaHandler(
			async () => {
				throw new Error("a refused request must not build a client");
			},
			testApiConfig({
				auth: {
					mode: "BetterAuthJwt",
					signIn: "Enabled",
					selfSignUp: "Enabled",
					contentSigningSecret: "s".repeat(32),
				},
			}),
		);

		for (const [httpMethod, path, body] of [
			["GET", "/settings", {}],
			["PATCH", "/settings", { classificationEnabled: true }],
			["DELETE", "/settings/classification-provider", {}],
			[
				"POST",
				"/settings/classification-provider/openrouter",
				{ code: "code", codeVerifier: "v".repeat(43) },
			],
		] as const) {
			const result = await handler(
				{
					httpMethod,
					path,
					headers: { "content-type": "application/json" },
					requestContext: {},
					body: JSON.stringify(body),
				} as unknown as APIGatewayProxyEvent,
				{ awsRequestId: `req-${httpMethod}` } as LambdaContext,
			);

			assert.equal(result.statusCode, 401, `${httpMethod} ${path}`);
		}
	});
});
