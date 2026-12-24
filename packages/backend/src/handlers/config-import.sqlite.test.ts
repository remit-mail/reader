import assert from "node:assert/strict";
import {
	afterEach,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import type {
	ConfigDescriptionResponse,
	ConfigImportReport,
} from "@remit/api-openapi-types";
import { CONFIG_KIND, CURRENT_SCHEMA_VERSION } from "@remit/config-format";
import type {
	CreateFilterInput,
	FilterItem,
	UpdateAccountInput,
} from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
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
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import { exportIdentity } from "../service/export-identity.js";
import type { QueueName } from "../service/queues.js";
import type { HandlerContext } from "../types.js";
import { configOperations } from "./config.js";

const ConfigOperations = configOperations(exportIdentity);

const SUB = "host-sub-1452";
const ACCOUNT_CONFIG_ID = deriveAccountConfigId(SUB);

let repos: SqliteRepositories;
let close: () => void;

const caller = (): HandlerContext<QueueName> => ({
	client: {
		...repos,
		queues: { sync: recordingQueue().fifo, accountFanout: recordingQueue() },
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

const document = {
	kind: CONFIG_KIND,
	schemaVersion: CURRENT_SCHEMA_VERSION,
	generator: {
		app: "reader",
		version: "0.1.0",
		exportedAt: "2026-10-26T09:00:00+01:00",
	},
	provenance: {
		accountConfigId: "0d9c8b7a6e5f4d3cb2a10f9e8",
		instance: "reader.example",
	},
	accountConfig: { name: "Imported" },
	accounts: [],
	labels: [],
	filters: [],
	addressFlags: [],
};

const getConfig = (): Promise<ConfigDescriptionResponse> =>
	ConfigOperations.ConfigOperations_getConfig(context(), caller());

beforeEach(() => {
	const store = createShippedSqliteDb();
	close = store.close;
	repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
});

afterEach(() => {
	close();
});

describe("the account config an import creates", () => {
	it("is the row every later request reads and writes", async () => {
		const before = await getConfig();

		await ConfigOperations.ConfigOperations_importConfig(
			context({ mode: "apply", onExisting: "abort", document }),
			caller(),
		);
		const after = await getConfig();

		assert.equal(after.accountConfig.name, "Imported");
		assert.equal(
			after.accountConfig.accountConfigId,
			before.accountConfig.accountConfigId,
		);
		assert.equal(after.accountConfig.userId, before.accountConfig.userId);

		const held = await repos.accountConfig.get(ACCOUNT_CONFIG_ID);
		assert.deepEqual(
			await ensureAccountConfig(repos.accountConfig, ACCOUNT_CONFIG_ID),
			held,
		);
		assert.equal(held.userId, ACCOUNT_CONFIG_ID);
	});
});

const ACCOUNT_ID = "6f4c2c309a2c4a7f9f9f1f2c3";

interface ExportedFilter {
	name: string;
	status: unknown;
	actionFolder: { accountId: string; folderPath: string } | null;
}

type ExportedDocument = Record<string, unknown> & { filters: ExportedFilter[] };

const exportDocument = async (): Promise<ExportedDocument> => {
	const exported = await ConfigOperations.ConfigOperations_exportConfig(
		context(),
		caller(),
	);
	return exported.document as unknown as ExportedDocument;
};

const importDocument = (
	source: unknown,
	mode: "validate" | "apply" = "apply",
): Promise<ConfigImportReport> =>
	ConfigOperations.ConfigOperations_importConfig(
		context({ mode, onExisting: "merge", document: source }),
		caller(),
	);

const storedFilter = async (): Promise<FilterItem> => {
	const [filter, ...rest] =
		await repos.filter.listByAccountConfig(ACCOUNT_CONFIG_ID);
	assert.ok(filter);
	assert.equal(rest.length, 0);
	return filter;
};

const givenAccount = async (): Promise<void> => {
	await ensureAccountConfig(repos.accountConfig, ACCOUNT_CONFIG_ID);
	await repos.account.create({
		accountId: ACCOUNT_ID,
		accountConfigId: ACCOUNT_CONFIG_ID,
		username: "person@example.com",
		email: "person@example.com",
		authType: "password",
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: false,
		connectionState: "credentials_missing",
	});
};

const givenFilter = (
	patch: Partial<CreateFilterInput> = {},
): Promise<FilterItem> =>
	repos.filter.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		name: "Invoices",
		scope: "Standing",
		rule: { version: 1, test: { test: "hasWords", words: ["invoice"] } },
		...patch,
	});

const givenFolder = async (
	fullPath: string,
	syncStatus: "synced" | "pending" | "deleting" = "synced",
): Promise<string> => {
	const created = await repos.mailbox.create({
		accountId: ACCOUNT_ID,
		namespacePrefix: "",
		hierarchyDelimiter: "/",
		fullPath,
		uidValidity: 1,
		uidNext: 1,
		highestModseq: "0",
		messageCount: 0,
		unseenCount: 0,
		deletedCount: 0,
		totalSize: 0,
		lastSyncUid: 0,
		highWaterMarkUid: 0,
		lastMessageSyncAt: 0,
		statusRefused: false,
		syncStatus,
	});
	assert.equal(created.outcome, "Created");
	if (created.outcome !== "Created") throw new Error("path taken");
	return created.mailbox.mailboxId;
};

const movingInto = (
	source: ExportedDocument,
	folderPath: string | null,
	status: unknown = { state: "Active" },
): ExportedDocument => ({
	...source,
	filters: source.filters.map((filter) => ({
		...filter,
		status,
		actionFolder:
			folderPath === null ? null : { accountId: ACCOUNT_ID, folderPath },
	})),
});

/** The file as a reader from before v4 wrote it. */
const asV3 = (source: ExportedDocument) => ({
	...source,
	schemaVersion: 3,
	filters: source.filters.map(({ status: _status, ...filter }) => filter),
});

describe("a filter's state across an export and an import", () => {
	beforeEach(givenAccount);

	const states: Partial<CreateFilterInput>[] = [
		{ state: "Active", disabledReason: "None" },
		{ state: "Disabled", disabledReason: "UserDisabled" },
		{ state: "Disabled", disabledReason: "FolderCreateFailed" },
		{
			state: "Disabled",
			disabledReason: "FolderMissing",
			actionMailboxId: "mbx-gone",
		},
		{
			state: "Expired",
			disabledReason: "None",
			scope: "Temporary",
			expiresAt: "2026-01-01T00:00:00+00:00",
		},
	];
	for (const stored of states) {
		it(`restores ${stored.state} with the reason ${stored.disabledReason}`, async () => {
			const { filterId } = await givenFilter(stored);
			const exported = await exportDocument();
			await repos.filter.delete(ACCOUNT_CONFIG_ID, filterId);

			await importDocument(exported);

			const restored = await storedFilter();
			assert.equal(restored.state, stored.state);
			assert.equal(restored.disabledReason, stored.disabledReason);
		});
	}

	it("starts a v3 file's new filter on and leaves one the user turned off", async () => {
		const { filterId } = await givenFilter();
		const old = asV3(movingInto(await exportDocument(), "Invoices"));
		await repos.filter.delete(ACCOUNT_CONFIG_ID, filterId);
		await givenFolder("Invoices");

		await importDocument(old);
		const started = await storedFilter();
		assert.equal(started.state, "Active");

		await repos.filter.update(ACCOUNT_CONFIG_ID, started.filterId, {
			state: "Disabled",
			disabledReason: "UserDisabled",
		});
		await importDocument(old);
		assert.equal((await storedFilter()).disabledReason, "UserDisabled");
	});

	it("reports an old file it cannot read instead of failing", async () => {
		const report = await importDocument({
			...(await exportDocument()),
			schemaVersion: 3,
			filters: null,
		});

		assert.equal(report.valid, false);
		assert.equal(report.errors[0]?.code, "Malformed");
	});
});

describe("the folder an imported filter moves mail into", () => {
	beforeEach(givenAccount);

	it("travels with a filter still waiting for it, and turns the filter on where it exists", async () => {
		await givenFilter();
		await importDocument(movingInto(await exportDocument(), "Invoices"));
		assert.equal((await storedFilter()).disabledReason, "AwaitingFolder");

		const waiting = await exportDocument();
		assert.deepEqual(waiting.filters[0]?.actionFolder, {
			accountId: ACCOUNT_ID,
			folderPath: "Invoices",
		});

		const folderId = await givenFolder("Invoices");
		await importDocument(waiting);
		const bound = await storedFilter();
		assert.equal(bound.state, "Active");
		assert.equal(bound.actionMailboxId, folderId);
	});

	it("is the one the newest import names, or none when that removed it", async () => {
		await givenFilter();
		const source = await exportDocument();
		const folderOf = async () =>
			(await exportDocument()).filters[0]?.actionFolder;

		await importDocument(movingInto(source, "Old"));
		await importDocument(movingInto(source, "New"));
		assert.equal((await folderOf())?.folderPath, "New");

		await importDocument(movingInto(source, null));
		assert.equal(await folderOf(), null);
		assert.equal((await storedFilter()).state, "Active");
		assert.deepEqual(
			await repos.configImport.listPendingRefs(ACCOUNT_CONFIG_ID),
			[],
		);
	});

	it("leaves a filter off, not waiting, when the file no longer names its folder", async () => {
		await givenFilter();
		const source = await exportDocument();
		await importDocument(movingInto(source, "Invoices"));

		await importDocument(asV3(movingInto(source, null)));

		const filter = await storedFilter();
		assert.equal(filter.state, "Disabled");
		assert.equal(filter.disabledReason, "UserDisabled");
	});

	for (const syncStatus of ["pending", "deleting"] as const) {
		it(`is not bound while the folder is ${syncStatus}`, async () => {
			await givenFilter();
			const source = movingInto(await exportDocument(), "Invoices");
			await givenFolder("Invoices", syncStatus);

			await importDocument({
				...source,
				accounts: (source.accounts as Record<string, unknown>[]).map(
					(account) => ({
						...account,
						folderRoles: [{ role: "Archive", folderPath: "Invoices" }],
					}),
				),
			});

			const filter = await storedFilter();
			assert.equal(filter.actionMailboxId, "None");
			assert.equal(filter.disabledReason, "AwaitingFolder");
			const [pending] =
				await repos.configImport.listPendingRefs(ACCOUNT_CONFIG_ID);
			assert.deepEqual(pending?.unresolvedRefs.map((ref) => ref.kind).sort(), [
				"FilterAction",
				"FolderRole",
			]);
		});
	}
});

describe("two imports of the same configuration at once", () => {
	it("leave one label and one filter, waiting for its folder once", async () => {
		await givenAccount();
		await repos.label.create({
			accountConfigId: ACCOUNT_CONFIG_ID,
			name: "Work",
		});
		await givenFilter();
		const held = await exportDocument();
		const file = {
			...held,
			labels: [
				...(held.labels as object[]),
				{ name: "Trips", color: "Default" },
			],
			filters: [
				...held.filters,
				{
					...held.filters[0],
					name: "Bookings",
					actionLabelName: "Trips",
					actionFolder: { accountId: ACCOUNT_ID, folderPath: "Bookings" },
				},
			],
		};

		const reports = await Promise.all([
			importDocument(file),
			importDocument(file),
		]);

		assert.deepEqual(
			reports.map((report) => report.applied),
			[true, true],
		);
		// Listed in the order of their random ids.
		const after = await exportDocument();
		assert.deepEqual(
			(after.labels as { name: string }[]).map(({ name }) => name).sort(),
			["Trips", "Work"],
		);
		assert.deepEqual(
			after.filters
				.map(
					({ name, actionFolder }) => `${name} > ${actionFolder?.folderPath}`,
				)
				.sort(),
			["Bookings > Bookings", "Invoices > undefined"],
		);
		assert.equal((await importDocument(after)).valid, true);
	});
});

describe("an import onto an account that is already there", () => {
	const givenPasswordAccount = async (): Promise<ExportedDocument> => {
		await givenAccount();
		await repos.account.update(ACCOUNT_ID, {
			passwordHash: "stored",
			smtpEnabled: true,
			smtpHost: "smtp.example.com",
			smtpUsername: "sender",
			smtpPasswordHash: "stored-smtp",
			isActive: true,
			connectionState: "authenticated",
		});
		return exportDocument();
	};
	const withServers = (
		source: ExportedDocument,
		{ imap, smtp }: { imap?: object; smtp?: object },
	) => ({
		...source,
		accounts: (source.accounts as { imap: object; smtp: object }[]).map(
			(account) => ({
				...account,
				imap: { ...account.imap, ...imap },
				smtp: { ...account.smtp, ...smtp },
			}),
		),
	});
	const shownAccount = async () => {
		const [account] = (await getConfig()).accounts;
		assert.ok(account);
		return account;
	};

	it("keeps the password when the servers are the same", async () => {
		const source = await givenPasswordAccount();

		const report = await importDocument(source);

		assert.deepEqual(report.accountsNeedingCredentials, []);
		assert.equal((await repos.account.get(ACCOUNT_ID)).passwordHash, "stored");
		assert.equal((await shownAccount()).connectionState, "authenticated");
	});

	it("asks for the password of another IMAP server, and keeps the mail and the SMTP password", async () => {
		const source = await givenPasswordAccount();
		const folder = await givenFolder("INBOX");

		const report = await importDocument(
			withServers(source, { imap: { host: "imap.example.net" } }),
		);
		// A sync that started before the import ends after it.
		await repos.account.markAuthenticated(ACCOUNT_ID);

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
		const stored = await repos.account.get(ACCOUNT_ID);
		assert.equal(stored.imapHost, "imap.example.net");
		assert.equal(stored.passwordHash, undefined);
		assert.equal(stored.smtpPasswordHash, "stored-smtp");
		assert.equal(stored.isActive, true);
		const shown = await shownAccount();
		assert.equal(shown.connectionState, "credentials_missing");
		assert.equal(shown.lastError, undefined);
		assert.deepEqual(
			(await repos.mailbox.listAllByAccount(ACCOUNT_ID)).map(
				({ mailboxId }) => mailboxId,
			),
			[folder],
		);
	});

	for (const smtp of [
		{ host: "smtp.example.net" },
		{ username: "other" },
		{ username: "other", enabled: false },
		{ username: "" },
		{ username: "", enabled: false },
	]) {
		it(`asks for the password with ${JSON.stringify(smtp)} for sending, in the preview too`, async () => {
			const document = withServers(await givenPasswordAccount(), { smtp });

			const preview = await importDocument(document, "validate");
			const report = await importDocument(document);

			assert.deepEqual(preview.accountsNeedingCredentials, [ACCOUNT_ID]);
			assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
			const stored = await repos.account.get(ACCOUNT_ID);
			assert.equal(stored.passwordHash, undefined);
			assert.equal(stored.smtpPasswordHash, undefined);
			assert.equal(
				(await shownAccount()).connectionState,
				"credentials_missing",
			);
		});
	}

	it("keeps the passwords when the SMTP server goes away with its login, and asks when it comes back", async () => {
		const source = await givenPasswordAccount();

		const report = await importDocument(
			withServers(source, {
				smtp: { enabled: false, host: "", username: "" },
			}),
		);

		assert.deepEqual(report.accountsNeedingCredentials, []);
		const stored = await repos.account.get(ACCOUNT_ID);
		assert.equal(stored.smtpHost, "");
		assert.equal(stored.passwordHash, "stored");
		assert.equal(stored.smtpPasswordHash, "stored-smtp");

		const back = await importDocument(source);

		assert.deepEqual(back.accountsNeedingCredentials, [ACCOUNT_ID]);
		const waiting = await repos.account.get(ACCOUNT_ID);
		assert.equal(waiting.passwordHash, undefined);
		assert.equal(waiting.smtpPasswordHash, undefined);
	});

	const OTHER_ID = "b3a1d0c75e644f1b8c2a77e9d";
	const here = { accountId: ACCOUNT_ID, email: "person@example.com" };
	for (const { title, entries } of [
		{
			title: "two entries for one account, by its id and by its address",
			entries: [
				{ ...here, email: "other@example.com" },
				{ ...here, accountId: OTHER_ID },
			],
		},
		{
			title: "one id for an account here and a new one",
			entries: [
				{ ...here, accountId: OTHER_ID },
				{ accountId: OTHER_ID, email: "other@example.com" },
			],
		},
		{
			title: "one id for two new accounts",
			entries: [
				{ accountId: OTHER_ID, email: "other@example.com" },
				{ accountId: OTHER_ID, email: "third@example.com" },
			],
		},
	]) {
		it(`refuses ${title}, in either order and in the preview too`, async () => {
			const source = await givenPasswordAccount();
			const [entry] = source.accounts as object[];
			const before = await repos.account.get(ACCOUNT_ID);

			for (const ordered of [entries, entries.toReversed()]) {
				for (const mode of ["validate", "apply"] as const) {
					const report = await importDocument(
						{
							...source,
							accounts: ordered.map((patch) => ({ ...entry, ...patch })),
						},
						mode,
					);

					assert.equal(report.valid, false);
					assert.deepEqual(
						report.errors.map(({ code }) => code),
						["duplicate_key"],
					);
					assert.deepEqual(
						await repos.account.listAllByAccountConfig(ACCOUNT_CONFIG_ID),
						[before],
					);
				}
			}
		});
	}

	/** Saves `change` right after the next import read the accounts. */
	const changeOnceRead = (t: TestContext, change: UpdateAccountInput) => {
		const read = repos.account.listAllByAccountConfig.bind(repos.account);
		t.mock.method(
			repos.account,
			"listAllByAccountConfig",
			async (accountConfigId: string) => {
				const accounts = await read(accountConfigId);
				await repos.account.update(ACCOUNT_ID, change);
				return accounts;
			},
			{ times: 1 },
		);
	};
	const withEmail = (source: ExportedDocument, email: string) => ({
		...source,
		accounts: (source.accounts as object[]).map((account) => ({
			...account,
			email,
		})),
	});

	it("keeps what somebody saves while it runs, unless the file changes it", async (t) => {
		const source = await givenPasswordAccount();
		const saved = { smtpEnabled: false, imapStartTls: true };
		changeOnceRead(t, saved);

		const file = withServers(source, { imap: { host: "IMAP.example.com" } });
		const report = await importDocument(withEmail(file, "other@example.com"));

		assert.equal(report.applied, true);
		const stored = await repos.account.get(ACCOUNT_ID);
		assert.equal(stored.email, "other@example.com");
		assert.equal(stored.imapHost, "imap.example.com");
		assert.deepEqual({ ...stored, ...saved }, stored);
	});

	for (const change of [
		{ imapPort: 143 },
		{ smtpHost: "smtp.example.net" },
		{ smtpUsername: "" },
		{ passwordHash: "new" },
	]) {
		it(`stops when ${Object.keys(change)[0]} changes while it runs, and finishes the next time`, async (t) => {
			const source = await givenPasswordAccount();
			const before = await repos.account.get(ACCOUNT_ID);
			const file = withEmail(source, "other@example.com");
			changeOnceRead(t, change);

			const report = await importDocument(file);

			assert.equal(report.applied, false);
			assert.deepEqual(
				report.errors.map(({ code }) => code),
				["import_write_failed"],
			);
			assert.match(
				report.errors[0]?.message ?? "",
				/changed during the import\..* import the same file again/,
			);
			const stored = await repos.account.get(ACCOUNT_ID);
			assert.deepEqual(stored, {
				...before,
				...change,
				updatedAt: stored.updatedAt,
			});

			assert.equal((await importDocument(file)).applied, true);
			assert.equal(
				(await repos.account.get(ACCOUNT_ID)).email,
				"other@example.com",
			);
		});
	}

	const signedInWith = (provider: string) =>
		repos.account.update(
			ACCOUNT_ID,
			{
				authType: "oauth",
				provider,
				providerAccountId: "person-1",
				oauthRefreshTokenHash: "stored-token",
			},
			["passwordHash", "smtpPasswordHash"],
		);

	it("keeps the sign-in of a Microsoft account, and the form its row has", async () => {
		await givenPasswordAccount();
		await signedInWith("microsoft");

		const report = await importDocument(await exportDocument());

		assert.deepEqual(report.accountsNeedingCredentials, []);
		const stored = await repos.account.get(ACCOUNT_ID);
		assert.equal(stored.authType, "oauth");
		assert.equal(stored.provider, "microsoft");
		assert.equal(stored.oauthRefreshTokenHash, "stored-token");
		assert.equal((await shownAccount()).connectionState, "authenticated");
	});

	it("takes the sign-in of any provider away when the file has a password account", async () => {
		const source = await givenPasswordAccount();
		await signedInWith("example");

		const report = await importDocument(source);

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
		const stored = await repos.account.get(ACCOUNT_ID);
		assert.equal(stored.authType, "password");
		assert.equal(stored.provider, "");
		assert.equal(stored.providerAccountId, "");
		assert.equal(stored.oauthRefreshTokenHash, undefined);
		assert.equal((await shownAccount()).connectionState, "credentials_missing");
	});

	it("refuses other servers for an account of any provider", async () => {
		const source = await givenPasswordAccount();
		await signedInWith("example");
		const before = await repos.account.get(ACCOUNT_ID);

		const report = await importDocument(
			withServers(source, { imap: { host: "imap.example.net" } }),
		);

		assert.equal(report.valid, false);
		assert.deepEqual(
			report.errors.map(({ code }) => code),
			["account_servers_fixed"],
		);
		assert.deepEqual(await repos.account.get(ACCOUNT_ID), before);
	});

	for (const signIn of [
		{ authType: "oauthMicrosoft", provider: "" },
		{ authType: "oauth", provider: "microsoft" },
	] as const) {
		it(`keeps the sign-in of a Microsoft account stored as ${signIn.authType} when its login for sending goes away`, async () => {
			await givenPasswordAccount();
			await signedInWith("microsoft");
			await repos.account.update(ACCOUNT_ID, signIn);
			const document = withServers(await exportDocument(), {
				smtp: { username: "" },
			});

			const preview = await importDocument(document, "validate");
			const report = await importDocument(document);

			assert.deepEqual(preview.accountsNeedingCredentials, []);
			assert.deepEqual(report.accountsNeedingCredentials, []);
			assert.equal(
				(await repos.account.get(ACCOUNT_ID)).oauthRefreshTokenHash,
				"stored-token",
			);
			assert.equal((await shownAccount()).connectionState, "authenticated");
		});
	}
});
