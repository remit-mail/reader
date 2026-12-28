import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import {
	afterEach,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import type {
	AccountResponse,
	ConfigDescriptionResponse,
	TestConnectionResponse,
} from "@remit/api-openapi-types";
import type { AccountItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	AccountSettingName,
	ConnectionState,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import {
	type AccountRepo,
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
	connectProvider,
	type ListedProvider,
} from "@remit/mail-oauth-service";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import {
	OutboxAttachmentService,
	OutboxQueueService,
	readSyncChoice,
} from "@remit/mailbox-service";
import { PASSWORD_NEEDED_TO_SEND } from "@remit/mailbox-service/account-credentials";
import { outsideClassificationName } from "@remit/mailbox-service/classifier";
import { nodeTransport } from "@remit/mailbox-service/node-transport";
import {
	createSecretsService,
	deserializeEncryptedPayload,
	type SecretsService,
} from "@remit/secrets-service";
import { directSmtpSocket } from "@remit/smtp-service";
import type { StorageService } from "@remit/storage-service";
import type { APIGatewayProxyResult } from "aws-lambda";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import { formatResponse } from "../response.js";
import type { RemitClient } from "../service/data-client.js";
import { exportIdentity } from "../service/export-identity.js";
import type { QueueName } from "../service/queues.js";
import type { HandlerContext } from "../types.js";
import { AccountDetailOperations, AccountOperations } from "./account.js";
import { configOperations } from "./config.js";

const ConfigOperations = configOperations(exportIdentity);

const ASKS = {
	provider: {
		key: "asks",
		name: "Asks",
		outsideClassificationNeedsConsent: true,
		signIn: { servicesGranted: () => [AccountService.Mail] },
	},
} as unknown as ListedProvider;

let client: RemitClient;

const SUB = "cognito-sub-1180";
const ACCOUNT_CONFIG_ID = deriveAccountConfigId(SUB);

const getConfig = ConfigOperations.ConfigOperations_getConfig;
const createAccount = AccountOperations.AccountOperations_createAccount;
const updateAccount =
	AccountDetailOperations.AccountDetailOperations_updateAccount;
const testConnection = AccountOperations.AccountOperations_testConnection;
const deleteAccount =
	AccountDetailOperations.AccountDetailOperations_deleteAccount;

const caller = (): HandlerContext<QueueName> => ({
	client,
	config: testApiConfig(),
	identity: {
		kind: "user",
		accountConfigId: ACCOUNT_CONFIG_ID,
		sub: SUB,
		email: "caller@example.com",
	},
});

const context = (
	params: Record<string, string> = {},
	requestBody?: unknown,
	query: Record<string, string> = {},
): Context =>
	({ request: { params, requestBody, query } }) as unknown as Context;

const respond = async (
	run: () => Promise<unknown>,
): Promise<APIGatewayProxyResult> =>
	run().then(
		(body) => formatResponse(body as Record<string, unknown>),
		(error: unknown) => handleError(error),
	);

const bodyOf = <T>(response: APIGatewayProxyResult): T =>
	JSON.parse(response.body) as T;

const dataKey = randomBytes(32);
const secrets: SecretsService = createSecretsService({
	generateDataKey: async () => ({ plaintext: dataKey, encrypted: dataKey }),
	decryptDataKey: async () => dataKey,
});

let accounts: AccountRepo;
let close: () => void;
let fanout: RecordingQueue;
let sends: RecordingQueue;
let outboxMessages: SqliteRepositories["outboxMessage"];
let syncs: RecordingQueue;

const seedAccount = (authType: AccountItem["authType"]) =>
	accounts.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		username: `${authType}@example.com`,
		email: `${authType}@example.com`,
		authType,
		provider: authType === AccountAuthType.Oauth ? "asks" : "",
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.NotAuthenticated,
	});

const readServices = async (accountId: string): Promise<string[]> => {
	const config = bodyOf<{ accounts: AccountResponse[] }>(
		await respond(() => getConfig(context(), caller())),
	);
	const account = config.accounts.find((item) => item.accountId === accountId);
	assert.ok(account, `GET /config lists ${accountId}`);
	return account.syncedServices;
};

const patchServices = (accountId: string, syncedServices: string[]) =>
	respond(() =>
		updateAccount(context({ accountId }, { syncedServices }), caller()),
	);

beforeEach(async () => {
	fanout = recordingQueue();
	sends = recordingQueue();
	syncs = recordingQueue();
	const store = createShippedSqliteDb();
	close = store.close;
	const repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	accounts = repos.account;
	outboxMessages = repos.outboxMessage;
	await repos.accountConfig.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		userId: SUB,
	});
	client = {
		accountConfig: repos.accountConfig,
		account: accounts,
		accountSetting: repos.accountSetting,
		mailbox: repos.mailbox,
		configImport: repos.configImport,
		calendarStore: repos.calendarStore,
		secrets,
		providers: async () => [{ provider: madeUpProvider() }, ASKS],
		queues: { accountFanout: fanout, sync: syncs.fifo },
		mailTransports: { imap: nodeTransport, smtp: directSmtpSocket },
		outboxQueue: new OutboxQueueService({
			outboxMessageService: repos.outboxMessage,
			outboxAttachmentService: new OutboxAttachmentService({
				outboxMessageService: repos.outboxMessage,
				outboxAttachmentService: repos.outboxAttachment,
				storage: {} as StorageService,
			}),
			outboxSchedulingPartService: repos.outboxSchedulingPart,
			accountService: accounts,
			queue: sends,
		}),
	} as unknown as RemitClient;
});

afterEach(() => {
	close();
});

/** Saves `change` right after the next request read the account. */
const changeOnceRead = (t: TestContext, change: Partial<AccountItem>) => {
	t.mock.method(
		accounts,
		"get",
		async (accountId: string) => {
			const [account] =
				await accounts.listAllByAccountConfig(ACCOUNT_CONFIG_ID);
			await accounts.update(accountId, change);
			return account;
		},
		{ times: 1 },
	);
};

describe("the services an account syncs", () => {
	it("reads mail for an account that never chose", async () => {
		const account = await seedAccount(AccountAuthType.Password);

		assert.deepEqual(await readServices(account.accountId), [
			AccountService.Mail,
		]);
	});

	it("writes a selection the account can serve and reads it back", async () => {
		const account = await seedAccount(AccountAuthType.Oauth);

		const response = await patchServices(account.accountId, [
			AccountService.Mail,
			AccountService.Mail,
		]);

		assert.equal(response.statusCode, 200);
		assert.deepEqual(bodyOf<AccountResponse>(response).syncedServices, [
			AccountService.Mail,
		]);
		assert.deepEqual(await readServices(account.accountId), [
			AccountService.Mail,
		]);
	});

	it("asks for a sync at once when mail goes off and when it goes on", async () => {
		const { accountId } = await seedAccount(AccountAuthType.Oauth);
		await accounts.update(accountId, {
			provider: madeUpProvider().key,
			grantedScopes: [AccountService.Mail, AccountService.Calendar],
		});
		const asked = async (syncedServices: string[]) => {
			syncs.sent.length = 0;
			assert.equal(
				(await patchServices(accountId, syncedServices)).statusCode,
				200,
			);
			return syncs.sent.map(({ body }) => [
				body.type,
				body.accountId,
				body.explicitRequest,
			]);
		};
		const sync = ["SYNC_MAILBOXES", accountId, true];

		const both = [AccountService.Mail, AccountService.Calendar];
		assert.deepEqual(await asked(both), []);
		assert.deepEqual(await asked([AccountService.Calendar]), [sync]);
		assert.deepEqual(await asked([AccountService.Calendar]), []);
		assert.deepEqual(await asked(both), [sync]);
	});

	const both = [AccountService.Mail, AccountService.Calendar];
	const readAccount = async (state: Partial<AccountItem> = {}) => {
		const { accountId } = await seedAccount(AccountAuthType.Password);
		await accounts.update(accountId, {
			provider: madeUpProvider().key,
			passwordHash: "stored",
			grantedScopes: [AccountService.Calendar],
			connectionState: ConnectionState.Authenticated,
			syncedServices: both,
			...state,
		});
		return accountId;
	};

	it("takes the steps that let go of the copy in their order, once mail goes off", async (t) => {
		const accountId = await readAccount();
		const before = await accounts.get(accountId);
		const steps: string[] = [];
		const { accountSetting, mailbox } = client;
		const record = (step: string) => async () => {
			const { syncedServices } = await accounts.get(accountId);
			steps.push(`${step} with ${syncedServices}`);
		};
		t.mock.method(accountSetting, "upsertOfAccount", record("choice"));
		t.mock.method(mailbox, "forgetPositions", record("positions"));
		t.mock.method(syncs.fifo, "send", record("sync"));

		await patchServices(accountId, both);
		assert.deepEqual(steps, []);
		await patchServices(accountId, [AccountService.Calendar]);
		assert.deepEqual(steps.splice(0), [
			"choice with Calendar",
			"positions with Calendar",
			"sync with Calendar",
		]);
		await patchServices(accountId, [AccountService.Calendar]);
		assert.deepEqual(steps, []);
		await patchServices(accountId, both);
		assert.deepEqual(steps, ["sync with Mail,Calendar"]);

		const after = await accounts.get(accountId);
		assert.deepEqual({ ...after, updatedAt: before.updatedAt }, before);
	});

	it("keeps the number of months and the time of the switch when mail goes off", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const accountId = await readAccount();
		const save = (input: object) =>
			respond(() => updateAccount(context({ accountId }, input), caller()));
		await save({ syncMonths: 3 });
		t.mock.timers.tick(1000);

		await patchServices(accountId, [AccountService.Calendar]);

		const { accountConfigId } = await accounts.get(accountId);
		const { limit, chosenAt } = await readSyncChoice(client.accountSetting, {
			accountConfigId,
			accountId,
		});
		assert.ok(limit);
		assert.equal(chosenAt, Date.now());
	});

	it("keeps the positions of a mailbox that can't be reached when mail goes off", async (t) => {
		const accountId = await readAccount({ lastError: "Invalid credentials" });
		const forget = t.mock.method(client.mailbox, "forgetPositions");

		await patchServices(accountId, [AccountService.Calendar]);

		assert.equal(forget.mock.callCount(), 0);
	});

	it("saves a limit first and then asks for one sync, also when mail goes on with it", async (t) => {
		const { accountId } = await seedAccount(AccountAuthType.Oauth);
		await accounts.update(accountId, {
			provider: madeUpProvider().key,
			grantedScopes: [AccountService.Mail, AccountService.Calendar],
			syncedServices: [AccountService.Calendar],
		});
		const asked: unknown[] = [];
		t.mock.method(
			syncs.fifo,
			"send",
			async ({ body }: { body: { explicitRequest: boolean } }) => {
				const config = bodyOf<ConfigDescriptionResponse>(
					await respond(() => getConfig(context(), caller())),
				);
				asked.push([config.accounts[0]?.syncMonths, body.explicitRequest]);
			},
		);
		const save = (input: object) =>
			respond(() => updateAccount(context({ accountId }, input), caller()));

		await save({ syncMonths: 3, syncedServices: [AccountService.Mail] });
		assert.deepEqual(asked.splice(0), [[3, true]]);
		await save({ syncMonths: 6 });
		assert.deepEqual(asked, [[6, true]]);
	});

	it("refuses an empty selection and points at deleting the account", async () => {
		const account = await seedAccount(AccountAuthType.Oauth);

		const response = await patchServices(account.accountId, []);

		assert.equal(response.statusCode, 400);
		assert.match(
			bodyOf<{ message: string }>(response).message,
			/DELETE \/accounts\/\{accountId\}/,
		);
		assert.deepEqual(await readServices(account.accountId), [
			AccountService.Mail,
		]);
	});

	it("refuses calendar on a password account", async () => {
		const account = await seedAccount(AccountAuthType.Password);

		const response = await patchServices(account.accountId, [
			AccountService.Mail,
			AccountService.Calendar,
		]);

		assert.equal(response.statusCode, 400);
		assert.match(
			bodyOf<{ message: string }>(response).message,
			/password account syncs mail only/,
		);
		assert.deepEqual(await readServices(account.accountId), [
			AccountService.Mail,
		]);
	});

	it("creates an account with a limit on how old its mail is, before its first sync", async (t) => {
		const months: (number | undefined)[] = [];
		t.mock.method(syncs.fifo, "send", async () => {
			const { accounts: shown } = bodyOf<ConfigDescriptionResponse>(
				await respond(() => getConfig(context(), caller())),
			);
			months.push(...shown.map(({ syncMonths }) => syncMonths));
		});
		const create = (imapHost: string, extra: object) =>
			respond(() =>
				createAccount(
					context(
						{},
						{
							email: "person@example.com",
							password: "hunter2",
							imapHost,
							imapPort: 993,
							imapTls: true,
							imapStartTls: false,
							...extra,
						},
					),
					caller(),
				),
			);

		const limited = await create("one.example.com", { syncMonths: 3 });
		const unlimited = await create("two.example.com", {});

		assert.equal(bodyOf<AccountResponse>(limited).syncMonths, 3);
		assert.equal(bodyOf<AccountResponse>(unlimited).syncMonths, 0);
		assert.equal(months[0], 3);
	});

	it("refuses to create a password account that syncs calendar", async () => {
		const response = await respond(() =>
			createAccount(
				context(
					{},
					{
						email: "person@example.com",
						password: "hunter2",
						imapHost: "imap.example.com",
						imapPort: 993,
						imapTls: true,
						imapStartTls: false,
						syncedServices: [AccountService.Calendar],
					},
				),
				caller(),
			),
		);

		assert.equal(response.statusCode, 400);
		assert.deepEqual(
			await accounts.listAllByAccountConfig(ACCOUNT_CONFIG_ID),
			[],
		);
	});
});

const listedAccountIds = async (): Promise<string[]> =>
	bodyOf<{ accounts: AccountResponse[] }>(
		await respond(() => getConfig(context(), caller())),
	).accounts.map((account) => account.accountId);

describe("DELETE /accounts/{accountId}", () => {
	it("stores the account as deleted and takes it off GET /config", async () => {
		const account = await seedAccount(AccountAuthType.Password);
		assert.deepEqual(await listedAccountIds(), [account.accountId]);

		const response = await respond(() =>
			deleteAccount(context({ accountId: account.accountId }), caller()),
		);

		assert.equal(response.statusCode, 200);
		const { deletedAt } = bodyOf<{ deletedAt: number }>(response);
		const stored = await accounts.get(account.accountId);
		assert.equal(stored.deletedAt, deletedAt);
		assert.equal(stored.isActive, false);
		assert.equal(fanout.sent.length, 1);
		assert.deepEqual(await listedAccountIds(), []);
	});

	it("removes an account only with its own address as the confirmation", async () => {
		const account = await seedAccount(AccountAuthType.Password);
		const confirm = (confirmation: string) =>
			respond(() =>
				deleteAccount(
					context({ accountId: account.accountId }, undefined, {
						confirmation,
					}),
					caller(),
				),
			);

		for (const wrong of ["", "someone.else@example.com"]) {
			assert.equal((await confirm(wrong)).statusCode, 400);
			assert.deepEqual(await listedAccountIds(), [account.accountId]);
			assert.deepEqual(fanout.sent, []);
		}

		assert.equal((await confirm(account.email)).statusCode, 200);
		assert.deepEqual(await listedAccountIds(), []);
	});

	it("lets the same account be added again before the old one is cleared", async () => {
		const { accountId, email, username, imapHost } = await seedAccount(
			AccountAuthType.Password,
		);
		await respond(() => deleteAccount(context({ accountId }), caller()));

		const response = await respond(() =>
			createAccount(
				context(
					{},
					{
						email,
						username,
						password: "hunter2",
						imapHost,
						imapPort: 993,
						imapTls: true,
						imapStartTls: false,
					},
				),
				caller(),
			),
		);

		assert.equal(response.statusCode, 200);
		const added = bodyOf<AccountResponse>(response).accountId;
		assert.notEqual(added, accountId);
		assert.deepEqual(await listedAccountIds(), [added]);
	});

	it("answers 404 for an account already deleted", async () => {
		const account = await seedAccount(AccountAuthType.Password);
		await respond(() =>
			deleteAccount(context({ accountId: account.accountId }), caller()),
		);

		const response = await respond(() =>
			deleteAccount(context({ accountId: account.accountId }), caller()),
		);

		assert.equal(response.statusCode, 404);
	});
});

describe("PATCH /accounts/{accountId}", () => {
	it("stores a new SMTP password", async () => {
		const account = await seedAccount(AccountAuthType.Password);

		const response = await respond(() =>
			updateAccount(
				context(
					{ accountId: account.accountId },
					{ smtpPassword: "smtp-secret" },
				),
				caller(),
			),
		);

		assert.equal(response.statusCode, 200);
		const { smtpPasswordHash } = await accounts.get(account.accountId);
		assert.ok(smtpPasswordHash, "the SMTP password is stored");
		assert.equal(
			await secrets.decrypt(
				deserializeEncryptedPayload(JSON.parse(smtpPasswordHash)),
			),
			"smtp-secret",
		);
	});
});

/** An SMTP server that takes every login, and the port it listens on. */
const smtpServerRecording = async (
	logins: string[][],
	t: TestContext,
): Promise<number> => {
	const server = createServer((socket) => {
		socket.on("error", () => undefined);
		socket.write("220 ready\r\n");
		socket.on("data", (data) => {
			const [command, , credentials] = data.toString().trim().split(" ");
			if (command === "EHLO") {
				socket.write("250-ready\r\n250 AUTH PLAIN\r\n");
				return;
			}
			if (command === "AUTH") {
				logins.push(
					Buffer.from(credentials ?? "", "base64")
						.toString()
						.split("\0")
						.slice(1),
				);
				socket.write("235 welcome\r\n");
				return;
			}
			socket.end("221 bye\r\n");
		});
	});
	t.after(() => server.close());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as AddressInfo).port;
};

describe("PATCH /accounts/{accountId} with mail servers", () => {
	const seed = (patch: Partial<AccountItem> = {}) =>
		accounts.create({
			accountConfigId: ACCOUNT_CONFIG_ID,
			username: "person@example.com",
			email: "person@example.com",
			authType: AccountAuthType.Password,
			passwordHash: "stored",
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			smtpEnabled: true,
			smtpHost: "smtp.example.com",
			smtpPort: 587,
			smtpTls: false,
			smtpStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
			...patch,
		});
	const patch = (accountId: string, body: Record<string, unknown>) =>
		respond(() => updateAccount(context({ accountId }, body), caller()));

	/** What the app sends on every save. */
	const appForm = {
		displayName: "Person",
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		smtpHost: "smtp.example.com",
		smtpPort: 587,
		smtpTls: false,
		smtpStartTls: true,
	};

	for (const other of [
		{ imapHost: "imap.example.net" },
		{ imapPort: 143 },
		{ imapTls: false },
		{ smtpHost: "smtp.example.net" },
		{ smtpPort: 25 },
		{ smtpTls: true },
		{ imapHost: "imap.example.net", smtpPassword: "smtp-secret" },
	]) {
		it(`asks for the password with ${JSON.stringify(other)} and saves nothing`, async () => {
			const account = await seed();

			const response = await patch(account.accountId, { ...appForm, ...other });

			assert.equal(response.statusCode, 400);
			const { code, message } = bodyOf<{ code: string; message: string }>(
				response,
			);
			assert.equal(code, "account_password_required");
			assert.match(
				message,
				/^Enter the password of person@example\.com for .+ Nothing was saved\.$/,
			);
			assert.deepEqual(await accounts.get(account.accountId), account);
			const { accounts: listed } = bodyOf<{ accounts: AccountResponse[] }>(
				await respond(() => getConfig(context(), caller())),
			);
			assert.notEqual(listed[0]?.displayName, "Person");
		});
	}

	it("saves nothing when the IMAP server changes at the same time", async (t) => {
		const account = await seed();
		changeOnceRead(t, { imapHost: "imap.example.net" });

		const response = await patch(account.accountId, {
			...appForm,
			password: "secret",
		});

		assert.equal(response.statusCode, 409);
		const { code, message } = bodyOf<{ code: string; message: string }>(
			response,
		);
		assert.equal(code, "conflict");
		assert.match(message, /Nothing was saved\. Open the account again/);
		const stored = await accounts.get(account.accountId);
		assert.deepEqual(stored, {
			...account,
			imapHost: "imap.example.net",
			updatedAt: stored.updatedAt,
		});
		const { accounts: listed } = bodyOf<{ accounts: AccountResponse[] }>(
			await respond(() => getConfig(context(), caller())),
		);
		assert.notEqual(listed[0]?.displayName, "Person");
		assert.equal(syncs.sent.length, 0);
	});

	it("saves while a sync writes the state of the account", async (t) => {
		const account = await seed();
		changeOnceRead(t, { lastSyncAt: 5, lastError: "timeout" });

		const response = await patch(account.accountId, {
			...appForm,
			password: "secret",
		});

		assert.equal(response.statusCode, 200);
		const stored = await accounts.get(account.accountId);
		assert.notEqual(stored.passwordHash, "stored");
		assert.equal(stored.lastSyncAt, 5);
	});

	it("saves the same servers, however they are written, without asking", async () => {
		const account = await seed();

		const response = await patch(account.accountId, {
			...appForm,
			imapHost: " IMAP.example.com ",
		});

		assert.equal(response.statusCode, 200);
		assert.equal(bodyOf<AccountResponse>(response).displayName, "Person");
		const stored = await accounts.get(account.accountId);
		assert.equal(stored.passwordHash, "stored");
		assert.equal(stored.connectionState, ConnectionState.Authenticated);
	});

	it("takes the SMTP server away without asking", async () => {
		const account = await seed();

		const response = await patch(account.accountId, { smtpHost: "" });

		assert.equal(response.statusCode, 200);
		assert.equal((await accounts.get(account.accountId)).smtpEnabled, false);
	});

	it("saves another server with its password, for sending too", async () => {
		const account = await seed({ smtpPasswordHash: "stored-smtp" });

		const response = await patch(account.accountId, {
			...appForm,
			smtpHost: "smtp.example.net",
			password: "secret",
		});

		assert.equal(response.statusCode, 200);
		const stored = await accounts.get(account.accountId);
		assert.equal(stored.smtpHost, "smtp.example.net");
		assert.notEqual(stored.passwordHash, "stored");
		assert.equal(stored.smtpPasswordHash, undefined);
	});

	it("asks for the SMTP password when sending has its own login", async () => {
		const account = await seed({ smtpUsername: "sender" });
		const other = { smtpHost: "smtp.example.net", smtpPort: 587 };

		const refused = await patch(account.accountId, {
			...other,
			password: "secret",
		});
		assert.equal(refused.statusCode, 400);
		assert.equal(
			bodyOf<{ message: string }>(refused).message,
			"Enter the password of sender for smtp.example.net. Nothing was saved.",
		);

		const saved = await patch(account.accountId, {
			...other,
			smtpPassword: "smtp-secret",
		});
		assert.equal(saved.statusCode, 200);
		const stored = await accounts.get(account.accountId);
		assert.equal(stored.smtpHost, "smtp.example.net");
		assert.equal(stored.passwordHash, "stored");
	});

	const separateLogin = {
		smtpUsername: "sender",
		smtpPasswordHash: "stored-smtp",
	};
	const plainTextOf = (hash: string | undefined) =>
		secrets.decrypt(deserializeEncryptedPayload(JSON.parse(hash ?? "")));

	for (const smtpEnabled of [true, false]) {
		for (const smtpUsername of ["", "person@example.com"]) {
			it(`asks for the password when "${smtpUsername}" replaces the separate login, sending turned ${smtpEnabled ? "on" : "off"}`, async () => {
				const account = await seed({ ...separateLogin, smtpEnabled });

				const refused = await patch(account.accountId, { smtpUsername });
				assert.equal(refused.statusCode, 400);
				const { code, message } = bodyOf<{ code: string; message: string }>(
					refused,
				);
				assert.equal(code, "account_password_required");
				assert.equal(
					message,
					"Enter the password of person@example.com for smtp.example.com. Nothing was saved.",
				);
				assert.deepEqual(await accounts.get(account.accountId), account);

				const saved = await patch(account.accountId, {
					smtpUsername,
					password: "secret",
				});
				assert.equal(saved.statusCode, 200);
				const stored = await accounts.get(account.accountId);
				assert.equal(stored.smtpUsername, smtpUsername);
				assert.equal(stored.smtpPasswordHash, undefined);
				assert.equal(await plainTextOf(stored.passwordHash), "secret");
			});
		}
	}

	for (const { title, change, login } of [
		{
			title: "the account's own login once the separate login is off",
			change: { smtpUsername: "", password: "secret" },
			login: ["person@example.com", "secret"],
		},
		{
			title: "the separate login while it is on",
			change: { smtpPassword: "smtp-secret", password: "secret" },
			login: ["sender", "smtp-secret"],
		},
	]) {
		it(`tests sending with ${title}`, async (t) => {
			const logins: string[][] = [];
			const smtpPort = await smtpServerRecording(logins, t);
			const account = await seed({
				...separateLogin,
				imapHost: "127.0.0.1",
				imapPort: 1,
				smtpHost: "127.0.0.1",
				smtpPort,
			});
			const saved = await patch(account.accountId, change);
			assert.equal(saved.statusCode, 200);

			const tested = bodyOf<TestConnectionResponse>(
				await respond(() =>
					testConnection(
						context({}, { accountId: account.accountId }),
						caller(),
					),
				),
			);

			assert.equal(tested.smtpError, undefined);
			assert.equal(tested.smtpSuccess, true);
			assert.deepEqual(logins, [login]);
		});
	}

	it("takes an SMTP password for the account's own login", async () => {
		const account = await seed(separateLogin);

		const saved = await patch(account.accountId, {
			smtpUsername: "person@example.com",
			smtpPassword: "smtp-secret",
		});

		assert.equal(saved.statusCode, 200);
		const stored = await accounts.get(account.accountId);
		assert.equal(await plainTextOf(stored.smtpPasswordHash), "smtp-secret");
		assert.equal(stored.passwordHash, "stored");
	});

	it("asks for the password of another separate login", async () => {
		const account = await seed(separateLogin);
		const other = { smtpUsername: "other" };

		const refused = await patch(account.accountId, {
			...other,
			password: "secret",
		});
		assert.equal(refused.statusCode, 400);
		assert.equal(
			bodyOf<{ message: string }>(refused).message,
			"Enter the password of other for smtp.example.com. Nothing was saved.",
		);
		assert.deepEqual(await accounts.get(account.accountId), account);

		const saved = await patch(account.accountId, {
			...other,
			smtpPassword: "smtp-secret",
		});
		assert.equal(saved.statusCode, 200);
		const stored = await accounts.get(account.accountId);
		assert.equal(stored.smtpUsername, "other");
		assert.equal(await plainTextOf(stored.smtpPasswordHash), "smtp-secret");
		assert.equal(stored.passwordHash, "stored");
	});

	for (const smtpUsername of ["", "other"]) {
		it(`saves "${smtpUsername}" as the login without asking when no SMTP password is saved`, async () => {
			const account = await seed({ smtpUsername: "sender" });

			const saved = await patch(account.accountId, { smtpUsername });

			assert.equal(saved.statusCode, 200);
			const stored = await accounts.get(account.accountId);
			assert.equal(stored.smtpUsername, smtpUsername);
			assert.equal(stored.passwordHash, "stored");
		});
	}

	it("removes the separate login with the SMTP server without asking, and asks when a server comes back", async () => {
		const account = await seed(separateLogin);
		const { smtpHost } = account;

		const removed = await patch(account.accountId, {
			smtpHost: "",
			smtpUsername: "",
		});
		assert.equal(removed.statusCode, 200);
		assert.equal(
			(await accounts.get(account.accountId)).passwordHash,
			"stored",
		);

		const refused = await patch(account.accountId, { smtpHost });
		assert.equal(refused.statusCode, 400);

		const saved = await patch(account.accountId, {
			smtpHost,
			password: "secret",
		});
		assert.equal(saved.statusCode, 200);
		assert.equal(
			(await accounts.get(account.accountId)).smtpPasswordHash,
			undefined,
		);
	});

	it("keeps the SMTP password while the separate login stays", async () => {
		const account = await seed(separateLogin);

		for (const body of [
			{ displayName: "Person" },
			{ ...appForm, smtpUsername: "sender" },
		]) {
			assert.equal((await patch(account.accountId, body)).statusCode, 200);
			const stored = await accounts.get(account.accountId);
			assert.equal(stored.smtpUsername, "sender");
			assert.equal(stored.smtpPasswordHash, "stored-smtp");
		}
	});

	it("asks for the password when an account starts to send", async () => {
		const account = await seed({ smtpEnabled: false, smtpHost: "" });

		const response = await patch(account.accountId, appForm);

		assert.equal(response.statusCode, 400);
		assert.equal(
			bodyOf<{ code: string }>(response).code,
			"account_password_required",
		);
	});

	const form = { authType: AccountAuthType.Oauth, provider: "example" };
	it(`refuses another server for an account with a sign-in, with a password too`, async () => {
		const account = await seed({
			...form,
			passwordHash: undefined,
			oauthRefreshTokenHash: "stored",
		});

		for (const other of [
			{ imapHost: "imap.example.net", password: "secret" },
			{ smtpHost: "smtp.example.net", smtpPassword: "secret" },
		]) {
			const response = await patch(account.accountId, other);
			assert.equal(response.statusCode, 400);
			assert.match(
				bodyOf<{ message: string }>(response).message,
				/signs in with its provider/,
			);
		}
		assert.deepEqual(await accounts.get(account.accountId), account);
		assert.equal((await patch(account.accountId, appForm)).statusCode, 200);
	});

	it(`removes the separate login of an account with a sign-in without asking`, async () => {
		const account = await seed({
			...form,
			...separateLogin,
			passwordHash: undefined,
			oauthRefreshTokenHash: "stored",
		});

		const saved = await patch(account.accountId, { smtpUsername: "" });

		assert.equal(saved.statusCode, 200);
		const stored = await accounts.get(account.accountId);
		assert.equal(stored.smtpUsername, "");
		assert.equal(stored.oauthRefreshTokenHash, "stored");
	});

	it("shows that an account needs its password until it has one, and then sends its waiting mail", async () => {
		const account = await seed({
			passwordHash: undefined,
			// A sync that was still running can leave this behind.
			connectionState: ConnectionState.Authenticated,
			lastError: "Connection closed",
		});
		const blocked = (lastError: string) =>
			outboxMessages.create({
				accountId: account.accountId,
				accountConfigId: ACCOUNT_CONFIG_ID,
				fromAddress: "person@example.com",
				toAddresses: ["them@example.com"],
				messageIdValue: "<m1@example.com>",
				status: OutboxMessageStatus.blocked,
				lastError,
			});
		const mail = await blocked(PASSWORD_NEEDED_TO_SEND);
		const other = await blocked(
			"This account has no mail server to send with.",
		);

		const waiting = bodyOf<AccountResponse>(
			await patch(account.accountId, appForm),
		);
		assert.equal(waiting.connectionState, ConnectionState.CredentialsMissing);
		assert.equal(waiting.lastError, undefined);
		assert.equal(sends.sent.length, 0);
		assert.equal(syncs.sent.length, 0);

		const ready = bodyOf<AccountResponse>(
			await patch(account.accountId, { password: "secret" }),
		);
		assert.equal(ready.connectionState, ConnectionState.NotAuthenticated);
		assert.equal(ready.lastError, undefined);
		assert.deepEqual(
			sends.sent.map(({ body }) => [body.type, body.outboxMessageId]),
			[["SEND_MESSAGE", mail.outboxMessageId]],
		);
		const statusOf = async ({ outboxMessageId }: { outboxMessageId: string }) =>
			(await outboxMessages.get(ACCOUNT_CONFIG_ID, outboxMessageId)).status;
		assert.equal(await statusOf(mail), OutboxMessageStatus.queued);
		assert.equal(await statusOf(other), OutboxMessageStatus.blocked);
		assert.deepEqual(
			syncs.sent.map(({ body }) => [body.type, body.accountId]),
			[["SYNC_MAILBOXES", account.accountId]],
		);

		// A sync that read the account before the password was saved ends now.
		await accounts.update(account.accountId, {
			connectionState: ConnectionState.CredentialsMissing,
		});
		const { accounts: listed } = bodyOf<{ accounts: AccountResponse[] }>(
			await respond(() => getConfig(context(), caller())),
		);
		assert.equal(listed[0]?.connectionState, ConnectionState.NotAuthenticated);
	});

	for (const smtpEnabled of [true, false]) {
		it(`asks for both passwords when a waiting account has its own login for sending, turned ${smtpEnabled ? "on" : "off"}`, async () => {
			const account = await seed({
				passwordHash: undefined,
				smtpEnabled,
				smtpUsername: "sender",
			});

			const refused = await patch(account.accountId, { password: "secret" });
			assert.equal(refused.statusCode, 400);
			assert.equal(
				bodyOf<{ message: string }>(refused).message,
				"Enter the password of sender for smtp.example.com. Nothing was saved.",
			);
			assert.deepEqual(await accounts.get(account.accountId), account);

			const saved = await patch(account.accountId, {
				password: "secret",
				smtpPassword: "smtp-secret",
			});
			assert.equal(saved.statusCode, 200);
		});
	}

	it("keeps the SMTP password that a waiting account still has", async () => {
		const account = await seed({
			passwordHash: undefined,
			smtpUsername: "sender",
			smtpPasswordHash: "stored-smtp",
		});

		const saved = await patch(account.accountId, { password: "secret" });

		assert.equal(saved.statusCode, 200);
		assert.equal(
			(await accounts.get(account.accountId)).smtpPasswordHash,
			"stored-smtp",
		);
	});
});

describe("PATCH /accounts/{accountId} with the answer about the classification service", () => {
	const SERVICE = "https://classify.example";
	const seed = async (authType: AccountItem["authType"]) => {
		const { accountId } = await seedAccount(authType);
		return (await accounts.update(accountId, { provider: "asks" })).accountId;
	};
	const setService = async (baseUrl: string) => {
		for (const [name, value] of [
			[AccountSettingName.ClassificationPresetId, "Local"],
			[AccountSettingName.ClassificationBaseUrl, baseUrl],
		]) {
			await client.accountSetting.upsert({
				accountConfigId: ACCOUNT_CONFIG_ID,
				name,
				value: { kind: "String", value },
			});
		}
	};
	const patch = (accountId: string, body: Record<string, unknown>) =>
		respond(() => updateAccount(context({ accountId }, body), caller()));
	const stored = async (accountId: string) =>
		(
			await client.accountSetting.get(
				ACCOUNT_CONFIG_ID,
				outsideClassificationName(accountId),
			)
		)?.value.value;

	it("stores the answer with the address of the service, and the last one counts", async () => {
		const accountId = await seed(AccountAuthType.Oauth);
		await setService(SERVICE);

		for (const answer of ["Allowed", "Refused"]) {
			const response = await patch(accountId, {
				outsideClassification: answer,
				outsideClassificationBaseUrl: SERVICE,
			});
			assert.equal(response.statusCode, 200, response.body);
			assert.deepEqual(await stored(accountId), { answer, baseUrl: SERVICE });
			assert.equal(
				bodyOf<AccountResponse>(response).signIn?.outsideClassification,
				answer,
			);
			const config = bodyOf<ConfigDescriptionResponse>(
				await respond(() => getConfig(context(), caller())),
			);
			assert.equal(
				config.accounts.find((account) => account.accountId === accountId)
					?.signIn?.outsideClassification,
				answer,
			);
		}
	});

	it("saves nothing when another service, or none, is set by now", async () => {
		const accountId = await seed(AccountAuthType.Oauth);
		const yes = {
			displayName: "Changed",
			outsideClassification: "Allowed",
			outsideClassificationBaseUrl: SERVICE,
		};

		for (const prepare of [
			async () => {},
			() => setService("https://another.example"),
		]) {
			await prepare();
			const response = await patch(accountId, yes);
			assert.equal(response.statusCode, 400);
			assert.equal(
				bodyOf<{ code: string }>(response).code,
				"classification_service_changed",
			);
		}
		assert.deepEqual(
			await client.accountSetting
				.listByAccountConfig(ACCOUNT_CONFIG_ID)
				.then((rows) => rows.filter(({ name }) => name.includes(accountId))),
			[],
		);
	});

	it("stores no answer when the account changes at the same time", async (t) => {
		const accountId = await seed(AccountAuthType.Oauth);
		await setService(SERVICE);
		changeOnceRead(t, { provider: "example" });

		const response = await patch(accountId, {
			outsideClassification: "Allowed",
			outsideClassificationBaseUrl: SERVICE,
		});

		assert.equal(response.statusCode, 409);
		assert.equal(await stored(accountId), undefined);
	});

	it("refuses an answer without the address it is for", async () => {
		const accountId = await seed(AccountAuthType.Oauth);
		await setService(SERVICE);

		const response = await patch(accountId, {
			outsideClassification: "Allowed",
		});

		assert.equal(response.statusCode, 400);
		assert.equal(await stored(accountId), undefined);
	});

	it("refuses an answer for mail that comes in with an app password", async () => {
		const accountId = await seed(AccountAuthType.Password);
		await setService(SERVICE);

		const response = await patch(accountId, {
			outsideClassification: "Allowed",
			outsideClassificationBaseUrl: SERVICE,
		});

		assert.equal(response.statusCode, 400);
		assert.equal(await stored(accountId), undefined);
	});
});
