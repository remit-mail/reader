import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Person } from "@remit/api-openapi-types";
import {
	createAuth,
	createPeopleDirectory,
	openIdentityStore,
	type PeopleAdmin,
} from "@remit/auth-service";
import {
	MCP_ACCOUNT_SCOPE,
	MCP_OPERATOR_SCOPE,
} from "@remit/auth-service/scopes";
import type { RemitClient } from "@remit/backend/create-remit-client";
import { ClassificationPresetId } from "@remit/domain-enums";
import { migrateSqlite, openSqlite } from "@remit/drizzle-service/sqlite";
import { createClient } from "../../../build/remit-client/client/index.js";
import type { McpDeps } from "./deps.js";
import { createOperatorClient } from "./operator-client.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { testApiConfig } from "./test-rule-deps.js";

const ORIGIN = "https://operator.remit.test";
const PASSWORD = "correct horse battery staple";
const MIGRATIONS = fileURLToPath(
	new URL("../../../deploy/vps/migrations-sqlite/", import.meta.url),
);

const config = testApiConfig(ORIGIN);

let directory: PeopleAdmin;
let dir: string;
let callerId: string;
let target: Person;
let handler: ReturnType<typeof createMcpHandler>;
let operatorClient: ReturnType<typeof createOperatorClient>;

const rpc = async (
	name: string,
	args: Record<string, unknown> = {},
): Promise<unknown> => {
	const result = await callTool(handler, name, args);
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0]?.text ?? "null");
};

before(async () => {
	dir = mkdtempSync(join(tmpdir(), "mcp-operator-tools-"));
	const identityFile = join(dir, "identity.db");
	const sqlite = openSqlite({ filename: identityFile, mode: "create" });
	for (const set of ["app", "mcp"]) {
		migrateSqlite(sqlite, {
			migrationsFolder: join(MIGRATIONS, set),
			migrationsTable: `__drizzle_migrations_${set}`,
		});
	}
	sqlite.close();
	const identityStore = await openIdentityStore(identityFile);
	const auth = await createAuth(
		{
			connectionString: identityFile,
			secret: "operator-tool-test-secret-value-32chars",
			baseURL: ORIGIN,
			selfSignUpEnabled: true,
			signInEnabled: true,
		},
		identityStore,
	);
	directory = await createPeopleDirectory({
		auth,
		store: identityStore,
		baseURL: ORIGIN,
	});
	const signUp = async (email: string): Promise<Person> => {
		const response = await auth.api.signUpEmail({
			body: { email, password: PASSWORD, name: email },
			asResponse: true,
		});
		assert.equal(response.status, 200);
		const userId = ((await response.json()) as { user: { id: string } }).user
			.id;
		const listed = await directory.listPeople({
			callerId: userId,
			clientIp: "127.0.0.1",
		});
		assert.equal(listed.ok, true);
		return listed.ok
			? (listed.value.find((person) => person.userId === userId) as Person)
			: (undefined as never);
	};
	const callerPerson = await signUp("operator@example.test");
	target = await signUp("person@example.test");
	directory.applySignInSwitch(false);
	callerId = callerPerson.userId;
	operatorClient = createOperatorClient(
		ORIGIN,
		{
			config,
			client: async () => ({}) as RemitClient,
			peopleDirectory: async () => directory,
		},
		callerId,
	);
	handler = createMcpHandler(
		{ userId: callerId, scopes: [MCP_OPERATOR_SCOPE] },
		{
			apiClient: () => createClient(),
			operatorClient: () => operatorClient,
		} as unknown as McpDeps,
		true,
	);
});

after(() => {
	directory.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("the operator tools over sqlite dependencies", () => {
	it("grants People operations without step-up", async () => {
		const people = (await rpc("list_people")) as { people: Person[] };
		assert.equal(
			people.people.find((person) => person.userId === callerId)?.isCaller,
			true,
		);
		const { userId } = target;
		const disabled = (await rpc("disable_person", { userId })) as Person;
		assert.equal(disabled.status, "Disabled");
		const enabled = (await rpc("enable_person", { userId })) as Person;
		assert.equal(enabled.status, "Active");
		await rpc("sign_out_person", { userId });
		await rpc("list_audit");
	});
});

describe("a refused settings change", () => {
	it("names the field the API refuses, and not the key sent beside it", async () => {
		const settings = createMcpHandler(
			{ userId: callerId, scopes: [MCP_ACCOUNT_SCOPE] },
			{ apiClient: () => operatorClient } as unknown as McpDeps,
			false,
		);
		const result = await callTool(settings, "update_user_settings", {
			classificationPresetId: ClassificationPresetId.Jev,
			classificationApiKey: "key-that-stays-private",
			classificationDailyLimit: 2 ** 31,
		});
		assert.equal(result.isError, true);
		assert.equal(
			result.content[0]?.text,
			'invalid_request: Invalid request: /requestBody/classificationDailyLimit: must match format "int32"',
		);
	});
});
