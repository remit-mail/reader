import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type {
	ConfigDescriptionResponse,
	ThreadSearchResponse,
} from "@remit/api-openapi-types";
import { base36uuid, deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
} from "@remit/domain-enums";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
	syncStore,
} from "@remit/drizzle-service";
import { openD1TestStore } from "@remit/drizzle-service/test-d1";
import { createShippedSqliteDb } from "@remit/drizzle-service/test-sqlite";
import type { APIGatewayProxyEvent, Context } from "aws-lambda";
import { lambdaHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";

type Repositories = ReturnType<typeof composeSqliteRepositories>;
type Read = keyof typeof APP_READS;

const NOW = 1_700_000_000_000;

const APP_READS = {
	accountConfig: ["accountConfig", "get"],
	accounts: ["account", "listAllByAccountConfig"],
	mailSources: ["account", "listMailSourcesByAccountConfig"],
	settings: ["accountSetting", "listByAccountConfig"],
	labels: ["label", "listByAccountConfig"],
	imports: ["configImport", "listByAccountConfig"],
} as const;

describe("what a request asks the app database, on D1", () => {
	let app: Awaited<ReturnType<typeof openD1TestStore>>;
	let repos: Repositories;
	let close: () => Promise<void>;
	let mailboxId: string;
	let threadId: string;
	const reader = base36uuid();
	const stranger = base36uuid();

	before(async () => {
		app = await openD1TestStore("app");
		const shipped = createShippedSqliteDb();
		const local = syncStore(shipped.db, app.store, shipped.immediate);
		close = async () => {
			shipped.close();
			await app.close();
		};
		repos = composeSqliteRepositories(
			{ app: app.store, mail: local, search: local },
			messageObjectsInMemory(),
		);

		const accountConfigId = deriveAccountConfigId(reader);
		await repos.accountConfig.create({ accountConfigId, userId: reader });
		const { accountId } = await repos.account.create({
			accountConfigId,
			username: "reader@example.com",
			email: "reader@example.com",
			authType: AccountAuthType.OauthMicrosoft,
			syncedServices: [AccountService.Mail],
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});
		const created = await repos.mailbox.create({
			accountId,
			namespaceType: "personal",
			namespacePrefix: "",
			hierarchyDelimiter: "/",
			fullPath: "INBOX",
			uidValidity: 1,
			uidNext: 2,
			highestModseq: "0",
			messageCount: 1,
			unseenCount: 1,
			deletedCount: 0,
			totalSize: 10,
			lastSyncUid: 1,
			highWaterMarkUid: 1,
			lastMessageSyncAt: NOW,
			statusRefused: false,
		});
		if (created.outcome !== "Created") throw new Error("INBOX taken");
		({ mailboxId } = created.mailbox);
		threadId = base36uuid();
		const messageId = base36uuid();
		await repos.threadMessage.create({
			accountConfigId,
			threadId,
			messageId,
			mailboxId,
			uid: 1,
			referenceOrder: 0,
			internalDate: NOW,
			sentDate: NOW,
			subject: "note",
			isRead: false,
			isDeleted: false,
			hasAttachment: false,
			hasStars: false,
		});
		const { labelId } = await repos.label.create({
			accountConfigId,
			name: "Work",
		});
		await repos.messageLabel.apply({ messageId, labelId, accountConfigId });
	});

	after(() => close());

	/** The app database with some of its reads refused. */
	const without = (...refused: Read[]): Repositories => {
		const broken = { ...repos };
		for (const read of refused) {
			const [repository, method] = APP_READS[read];
			Object.assign(broken, {
				[repository]: Object.assign(Object.create(broken[repository]), {
					[method]: async () => {
						throw new Error(`${read} refused`);
					},
				}),
			});
		}
		return broken;
	};

	const get = async <T>(
		sub: string | undefined,
		path: string,
		query: Record<string, string> = {},
		from: Repositories = repos,
	): Promise<{ statusCode: number; body: T }> => {
		const { statusCode, body } = await lambdaHandler(
			async () => from as unknown as RemitClient,
			testApiConfig(),
		)(
			{
				httpMethod: "GET",
				path,
				body: null,
				queryStringParameters: query,
				headers: {},
				requestContext: sub
					? { authorizer: { claims: { sub, email: "reader@example.com" } } }
					: {},
			} as unknown as APIGatewayProxyEvent,
			{ awsRequestId: "rounds-test" } as Context,
		);
		return { statusCode, body: JSON.parse(body) };
	};

	const tablesByRound = async (
		run: () => Promise<{ statusCode: number }>,
		status = 200,
	): Promise<string[][]> => {
		const rounds = await app.rounds(async () => {
			assert.equal((await run()).statusCode, status);
		});
		return rounds.map((round) =>
			round
				.map((query) => /from "(\w+)"/.exec(query)?.[1] ?? query)
				.sort((left, right) => left.localeCompare(right)),
		);
	};

	test("a unified list asks three questions, in one round", async () => {
		assert.deepEqual(await tablesByRound(() => get(reader, "/threads")), [
			["account", "account_setting", "label"],
		]);
	});

	test("a count asks for no labels", async () => {
		assert.deepEqual(
			await tablesByRound(() =>
				get(reader, "/threads", { count: "true", results: "false" }),
			),
			[["account", "account_setting"]],
		);
	});

	test("a folder and a conversation ask two questions, in one round", async () => {
		for (const path of [
			`/mailboxes/${mailboxId}/threads`,
			`/threads/${threadId}/messages`,
		]) {
			assert.deepEqual(await tablesByRound(() => get(reader, path)), [
				["account", "label"],
			]);
		}
	});

	test("the settings ask four questions, in one round", async () => {
		assert.deepEqual(await tablesByRound(() => get(reader, "/config")), [
			["account", "account_config", "account_setting", "config_import"],
		]);
	});

	test("nobody is read for before it is known who asks", async () => {
		for (const path of ["/threads", "/config"]) {
			assert.deepEqual(
				await tablesByRound(() => get(undefined, path), 401),
				[],
			);
		}
	});

	test("a list fails on a read it needs, and only then", async () => {
		const status = async (
			sub: string,
			query: Record<string, string>,
			...refused: Read[]
		) => (await get(sub, "/threads", query, without(...refused))).statusCode;
		const page = {};
		const nothingFound = { subject: "absent" };
		const count = { count: "true", results: "false" };

		assert.equal(await status(reader, page, "mailSources"), 500);
		assert.equal(await status(reader, page, "settings"), 500);
		assert.equal(await status(reader, page, "labels"), 500);
		assert.equal(await status(reader, nothingFound, "labels"), 200);
		assert.equal(await status(reader, count, "labels"), 200);
		assert.equal(await status(stranger, page, "labels"), 200);
	});

	test("the settings fail on a read they need, and only then", async () => {
		const settings = (sub: string, ...refused: Read[]) =>
			get<ConfigDescriptionResponse>(sub, "/config", {}, without(...refused));

		for (const read of [
			"accountConfig",
			"accounts",
			"settings",
			"imports",
		] as const) {
			assert.equal((await settings(reader, read)).statusCode, 500);
		}
		const { statusCode, body } = await settings(
			stranger,
			"accounts",
			"settings",
			"imports",
		);
		assert.equal(statusCode, 200);
		assert.deepEqual(body.accounts, []);
	});

	test("a list carries the labels and the account of its mail, and only for its owner", async () => {
		const own = await get<ThreadSearchResponse>(reader, "/threads");
		const [row] = own.body.items ?? [];
		assert.deepEqual(
			row.labels?.map(({ name }) => name),
			["Work"],
		);
		const [{ accountId }] = (
			await get<ConfigDescriptionResponse>(reader, "/config")
		).body.accounts;
		assert.equal(row.accountId, accountId);

		const foreign = await get<ThreadSearchResponse>(stranger, "/threads");
		assert.deepEqual(foreign.body.items, []);
	});
});
