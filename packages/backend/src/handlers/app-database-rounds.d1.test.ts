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

const NOW = 1_700_000_000_000;

/** A test whose reads wait for one another ends here instead of hanging. */
const LIMIT = { timeout: 10_000 };

const tableOf = (query: string): string =>
	/from "(\w+)"/.exec(query)?.[1] ?? query;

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
		await repos.message.create({
			messageId,
			mailboxId,
			uid: 1,
			sequenceNumber: 1,
			rfc822Size: 1,
			internalDate: 1,
		});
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

	const get = async <T>(
		sub: string | undefined,
		path: string,
		query: Record<string, string> = {},
	): Promise<{ statusCode: number; body: T }> => {
		const { statusCode, body } = await lambdaHandler(
			async () =>
				({
					...repos,
					providers: testApiConfig().providers,
					getClassificationDefault: async () => ({ state: "None" }),
				}) as unknown as RemitClient,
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

	/**
	 * The tables `run` asks D1 for. D1 answers nothing until `together`
	 * statements have been sent, so reads that wait for one another never end.
	 */
	const asked = async (
		together: number,
		run: () => Promise<{ statusCode: number }>,
		status = 200,
	): Promise<string[]> => {
		const tables: string[] = [];
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const { statusCode } = await app.gated((query) => {
			tables.push(tableOf(query));
			if (tables.length === together) answer();
			return answered;
		}, run);
		assert.equal(statusCode, status);
		return tables.sort();
	};

	const refusing = <T>(tables: string[], run: () => Promise<T>): Promise<T> =>
		app.gated(async (query) => {
			if (tables.includes(tableOf(query))) throw new Error("D1 refused");
		}, run);

	test("a unified list asks three questions together", LIMIT, async () => {
		assert.deepEqual(await asked(3, () => get(reader, "/threads")), [
			"account",
			"account_setting",
			"label",
		]);
	});

	test("a count asks for no labels", LIMIT, async () => {
		assert.deepEqual(
			await asked(2, () =>
				get(reader, "/threads", { count: "true", results: "false" }),
			),
			["account", "account_setting"],
		);
	});

	test(
		"a folder and a conversation ask three questions together",
		LIMIT,
		async () => {
			for (const path of [
				`/mailboxes/${mailboxId}/threads`,
				`/threads/${threadId}/messages`,
			]) {
				assert.deepEqual(await asked(3, () => get(reader, path)), [
					"account",
					"account_setting",
					"label",
				]);
			}
		},
	);

	test("the settings ask five questions together", LIMIT, async () => {
		assert.deepEqual(await asked(5, () => get(reader, "/config")), [
			"account",
			"account_config",
			"account_setting",
			"calendar_change",
			"config_import",
		]);
	});

	test("nothing is asked before it is known who asks", LIMIT, async () => {
		for (const path of ["/threads", "/config"]) {
			assert.deepEqual(await asked(1, () => get(undefined, path), 401), []);
		}
	});

	test("refused labels fail a page with mail, and no empty page", async () => {
		const page = (sub: string, query: Record<string, string> = {}) =>
			refusing(["label"], () => get(sub, "/threads", query));

		assert.equal((await page(reader)).statusCode, 500);
		assert.equal((await page(reader, { subject: "absent" })).statusCode, 200);
		assert.equal((await page(stranger)).statusCode, 200);
	});

	test("a refused read fails the settings of a config, and not of a missing one", async () => {
		const reads = [
			"account",
			"account_setting",
			"calendar_change",
			"config_import",
		];
		for (const read of reads) {
			const { statusCode } = await refusing([read], () =>
				get(reader, "/config"),
			);
			assert.equal(statusCode, 500, read);
		}

		const { statusCode, body } = await refusing(reads, () =>
			get<ConfigDescriptionResponse>(stranger, "/config"),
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
