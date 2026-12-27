import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
	ConfigDescriptionResponse,
	ConfigImportReport,
} from "@remit/api-openapi-types";
import { CONFIG_KIND, CURRENT_SCHEMA_VERSION } from "@remit/config-format";
import type { ReaderConfigDocument } from "@remit/config-format/document";
import type {
	AccountItem,
	CreateAccountInput,
	CreateFilterInput,
	FilterItem,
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
import type {
	AccountProvider,
	ListedProvider,
} from "@remit/mail-oauth-service";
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
let listed: ListedProvider[];

/** A provider that remit has never heard of. */
const example = (services?: ("Mail" | "Calendar")[]): ListedProvider => ({
	provider: {
		key: "example",
		name: "Example",
		signIn: {
			servicesGranted: (scopes: readonly string[]) =>
				(["Mail", "Calendar"] as const).filter((service) =>
					scopes.includes(service.toLowerCase()),
				),
		},
		mail: {},
	} as AccountProvider,
	...(services && {
		client: {
			clientId: "example-client",
			clientSecret: "example-client-secret",
			redirectUri: "https://reader.test/callback",
			services,
		},
	}),
});

const caller = (): HandlerContext<QueueName> => ({
	client: {
		...repos,
		providers: testApiConfig().providers,
		getClassificationDefault: async () => ({ state: "None" }),
		queues: { sync: recordingQueue().fifo, accountFanout: recordingQueue() },
	} as unknown as RemitClient,
	config: testApiConfig({ providers: async () => listed }),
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

const openRemit = (): void => {
	const store = createShippedSqliteDb();
	close = store.close;
	repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
};

beforeEach(() => {
	openRemit();
	listed = [example(["Mail", "Calendar"])];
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

type ExportedDocument = Omit<ReaderConfigDocument, "filters"> & {
	filters: ExportedFilter[];
};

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

/** The file as version 4 has it, where Microsoft is the only provider. */
const asV4 = (source: ExportedDocument) => ({
	...source,
	schemaVersion: 4,
	accounts: source.accounts.map(
		({ credentials: { required }, syncedServices: _services, ...account }) => ({
			...account,
			authType: required === "oauth" ? "oauthMicrosoft" : "password",
			credentials: { required },
		}),
	),
});

/** The file as a reader from before v4 wrote it. */
const asV3 = (source: ExportedDocument) => ({
	...asV4(source),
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

	it("keeps what somebody saves while it runs, unless the file changes it", async (t) => {
		const source = await givenPasswordAccount();
		const saved = { smtpEnabled: false, imapStartTls: true };
		const read = repos.account.listAllByAccountConfig.bind(repos.account);
		t.mock.method(
			repos.account,
			"listAllByAccountConfig",
			async (accountConfigId: string) => {
				const accounts = await read(accountConfigId);
				await repos.account.update(ACCOUNT_ID, saved);
				return accounts;
			},
		);

		const file = withServers(source, { imap: { host: "IMAP.example.com" } });
		const report = await importDocument({
			...file,
			accounts: file.accounts.map((account) => ({
				...account,
				email: "other@example.com",
			})),
		});

		assert.equal(report.applied, true);
		const stored = await repos.account.get(ACCOUNT_ID);
		assert.equal(stored.email, "other@example.com");
		assert.equal(stored.imapHost, "imap.example.com");
		assert.deepEqual({ ...stored, ...saved }, stored);
	});

	it("stops when the SMTP server changes while it runs, and finishes the next time", async (t) => {
		const source = await givenPasswordAccount();
		const file = withServers(source, { imap: { startTls: true } });
		const before = await repos.account.get(ACCOUNT_ID);
		const read = repos.account.listAllByAccountConfig.bind(repos.account);
		t.mock.method(
			repos.account,
			"listAllByAccountConfig",
			async (accountConfigId: string) => {
				const accounts = await read(accountConfigId);
				await repos.account.update(ACCOUNT_ID, {
					smtpHost: "smtp.example.net",
				});
				return accounts;
			},
			{ times: 1 },
		);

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
			smtpHost: "smtp.example.net",
			updatedAt: stored.updatedAt,
		});

		assert.equal((await importDocument(file)).applied, true);
		assert.equal((await repos.account.get(ACCOUNT_ID)).imapStartTls, true);
	});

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

describe("an import while one of its accounts is removed", () => {
	const signatureOf = async (accountId: string) =>
		(
			await repos.accountSetting.get(
				ACCOUNT_CONFIG_ID,
				`AccountSignaturePlainText#${accountId}`,
			)
		)?.value.value;
	const sign = async (accountId: string, value: string) =>
		repos.accountSetting.upsertOfAccount(await repos.account.get(accountId), {
			accountConfigId: ACCOUNT_CONFIG_ID,
			name: `AccountSignaturePlainText#${accountId}`,
			value: { kind: "String", value },
		});

	for (const isAddedAgain of [false, true]) {
		it(
			isAddedAgain
				? "leaves an account that is added again its own settings"
				: "saves nothing for it, and goes on with the rest",
			async (t) => {
				t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
				await givenAccount();
				const inbox = await givenFolder("INBOX");
				const { accountId: _, ...other } = await repos.account.get(ACCOUNT_ID);
				const kept = await repos.account.create({
					...other,
					username: "kept@example.com",
					email: "kept@example.com",
				});
				await sign(kept.accountId, "Kept");
				const exported = await exportDocument();
				const everySetting = {
					displayName: "Work",
					muted: { value: true, setAt: 1 },
					composeLanguages: ["en"],
					signature: { plainText: "Regards", html: "<p>Regards</p>" },
					folderRoles: [{ role: "Sent", folderPath: "INBOX" }],
					folderOverrides: [
						{
							folderPath: "INBOX",
							displayName: "Mine",
							muted: { value: true, setAt: 1 },
						},
					],
				};
				const file = {
					...exported,
					labels: [{ name: "Later", color: "Blue" }],
					accounts: exported.accounts.map((account) =>
						account.accountId === ACCOUNT_ID
							? { ...account, ...everySetting }
							: { ...account, signature: { plainText: "From file", html: "" } },
					),
				};
				const { upsertByName } = repos.label;
				t.mock.method(
					repos.label,
					"upsertByName",
					async (...label: Parameters<typeof upsertByName>) => {
						await repos.account.markRemoved(ACCOUNT_ID, Date.now());
						await repos.account.delete(ACCOUNT_ID);
						t.mock.timers.tick(1000);
						if (isAddedAgain) {
							await givenAccount();
							await sign(ACCOUNT_ID, "Its own");
						}
						return upsertByName.apply(repos.label, label);
					},
					{ times: 1 },
				);

				const report = await importDocument(file);

				assert.deepEqual(report.errors, []);
				assert.equal(report.applied, true);
				assert.equal(await signatureOf(kept.accountId), "From file");
				assert.equal(
					await signatureOf(ACCOUNT_ID),
					isAddedAgain ? "Its own" : undefined,
				);
				const settings =
					await repos.accountSetting.listByAccountConfig(ACCOUNT_CONFIG_ID);
				assert.deepEqual(
					settings
						.map(({ name }) => name)
						.filter(
							(name) => name.includes(ACCOUNT_ID) || name.includes(inbox),
						),
					isAddedAgain ? [`AccountSignaturePlainText#${ACCOUNT_ID}`] : [],
				);
			},
		);
	}
});

describe("the provider of an account, through an export and an import", () => {
	const OTHER_ID = "b3a1d0c75e644f1b8c2a77e9d";
	const PERSON = { provider: "example", providerAccountId: "person-1" };
	const SERVERS = {
		imapHost: "imap.example.com",
		smtpEnabled: true,
		smtpHost: "smtp.example.com",
	};
	const PASSWORD = {
		...SERVERS,
		authType: "password",
		passwordHash: "stored-password",
	} as const;
	const SIGN_IN = {
		...PERSON,
		oauthRefreshTokenHash: "stored-token",
		oauthTokenUpdatedAt: 1750000000,
	};
	const KINDS = {
		"signs in for its mail and calendar": {
			...SERVERS,
			...SIGN_IN,
			authType: "oauth",
			syncedServices: ["Mail", "Calendar"],
			grantedScopes: ["mail", "calendar"],
		},
		"has an app password and a calendar sign-in": {
			...PASSWORD,
			...SIGN_IN,
			syncedServices: ["Mail", "Calendar"],
			grantedScopes: ["calendar"],
		},
		"has only a calendar": {
			...SIGN_IN,
			authType: "oauth",
			imapHost: "",
			syncedServices: ["Calendar"],
			grantedScopes: ["calendar"],
		},
	} as const satisfies Record<string, Partial<CreateAccountInput>>;
	const [SIGNED_IN, WITH_PASSWORD, CALENDAR_ONLY] = Object.values(KINDS);

	const given = async (
		account: Partial<CreateAccountInput>,
	): Promise<AccountItem> => {
		await ensureAccountConfig(repos.accountConfig, ACCOUNT_CONFIG_ID);
		return repos.account.create({
			accountId: ACCOUNT_ID,
			accountConfigId: ACCOUNT_CONFIG_ID,
			username: "person@example.com",
			email: "person@example.com",
			imapHost: "",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: "authenticated",
			...account,
		});
	};
	/** The file of a remit that has this account, and then another, empty remit. */
	const fileWith = async (
		account: Partial<CreateAccountInput>,
	): Promise<ExportedDocument> => {
		await given(account);
		const file = await exportDocument();
		close();
		openRemit();
		return file;
	};
	const onlyAccount = async (): Promise<AccountItem> => {
		const [account, ...rest] =
			await repos.account.listAllByAccountConfig(ACCOUNT_CONFIG_ID);
		assert.ok(account);
		assert.equal(rest.length, 0);
		return account;
	};
	/** Imports the file, and requires that its preview said the same. */
	const imported = async (file: unknown): Promise<ConfigImportReport> => {
		const preview = await importDocument(file, "validate");
		const report = await importDocument(file);
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			preview.accountsNeedingCredentials,
			report.accountsNeedingCredentials,
		);
		assert.deepEqual(preview.warnings, report.warnings);
		return report;
	};

	for (const [kind, account] of Object.entries(KINDS)) {
		it(`moves an account that ${kind}, without its secrets`, async () => {
			const file = await fileWith(account);
			assert.doesNotMatch(JSON.stringify(file), /stored-|client/);

			const report = await imported(file);

			assert.deepEqual(report.warnings, []);
			assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
			const landed = await onlyAccount();
			assert.equal(landed.authType, account.authType);
			assert.equal(landed.provider, "example");
			assert.equal(landed.providerAccountId, "person-1");
			assert.equal(landed.imapHost, account.imapHost);
			assert.deepEqual(landed.syncedServices, account.syncedServices);
			assert.deepEqual(landed.grantedScopes, []);
			assert.equal(landed.oauthRefreshTokenHash, undefined);
			assert.equal(landed.passwordHash, undefined);
			assert.equal(
				landed.connectionState,
				account.authType === "oauth"
					? "reauth_required"
					: "credentials_missing",
			);
		});

		it(`asks again for an account that ${kind}, until somebody signs in`, async () => {
			const file = await fileWith(account);
			await imported(file);

			const again = await imported(file);
			assert.deepEqual(again.accountsNeedingCredentials, [ACCOUNT_ID]);

			await repos.account.update(
				ACCOUNT_ID,
				account.authType === "oauth"
					? {
							oauthRefreshTokenHash: "stored-token",
							connectionState: "not_authenticated",
						}
					: { passwordHash: "stored-password" },
			);
			const after = await imported(file);
			assert.deepEqual(after.accountsNeedingCredentials, []);
		});

		it(`changes nothing when the file comes back to an account that ${kind}`, async () => {
			const { updatedAt: _before, ...before } = await given(account);

			const report = await imported(await exportDocument());

			assert.deepEqual(report.accountsNeedingCredentials, []);
			const { updatedAt: _after, ...after } = await onlyAccount();
			assert.deepEqual(after, before);
		});
	}

	it("asks to sign in again when the provider ended the sign-in", async () => {
		const file = await fileWith(SIGNED_IN);
		await given({ ...SIGNED_IN, connectionState: "reauth_required" });

		const report = await imported(file);

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
	});

	it("takes a version 4 file with a Microsoft account, in the form such a row has", async () => {
		const source = await fileWith({
			...SERVERS,
			authType: "oauth",
			provider: "microsoft",
		});

		const report = await imported(asV4(source));

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
		const landed = await onlyAccount();
		assert.equal(landed.authType, "oauthMicrosoft");
		assert.equal(landed.provider, "");
		assert.equal(landed.connectionState, "reauth_required");
	});

	it("takes only the passwords when the file has another mail server", async () => {
		const file = await fileWith({
			...WITH_PASSWORD,
			imapHost: "imap.example.net",
			smtpHost: "smtp.example.net",
		});

		for (const source of [file, asV4(file)]) {
			const { updatedAt: _before, ...before } = await given({
				...WITH_PASSWORD,
				smtpPasswordHash: "stored-smtp",
			});

			const report = await imported(source);

			assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
			assert.deepEqual(report.warnings, []);
			const { updatedAt: _after, ...after } = await onlyAccount();
			assert.deepEqual(after, {
				...before,
				imapHost: "imap.example.net",
				smtpHost: "smtp.example.net",
				passwordHash: undefined,
				smtpPasswordHash: undefined,
				connectionState: "credentials_missing",
			});
			close();
			openRemit();
		}
	});

	it("adds the calendar sign-in to a password account, which keeps its password", async () => {
		// Microsoft has mail servers, so an account there has them for its calendar too.
		const withServers = { ...CALENDAR_ONLY, imapHost: "imap.example.net" };
		for (const account of [WITH_PASSWORD, CALENDAR_ONLY, withServers]) {
			const file = await fileWith(account);
			await given({ ...PASSWORD });

			const report = await imported(file);

			assert.deepEqual(report.accountsNeedingCredentials, []);
			const landed = await onlyAccount();
			assert.equal(landed.authType, "password");
			assert.equal(landed.passwordHash, "stored-password");
			assert.equal(landed.imapHost, "imap.example.com");
			assert.equal(landed.connectionState, "authenticated");
			assert.equal(landed.provider, "example");
			assert.equal(landed.providerAccountId, "person-1");
			assert.deepEqual(landed.syncedServices, ["Mail", "Calendar"]);
			close();
			openRemit();
		}
	});

	it("puts the mail of a password account on the one that has only a calendar", async () => {
		const file = await fileWith(PASSWORD);
		await given(CALENDAR_ONLY);

		const report = await imported(file);

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
		const landed = await onlyAccount();
		assert.equal(landed.authType, "password");
		assert.equal(landed.imapHost, "imap.example.com");
		assert.equal(landed.connectionState, "credentials_missing");
		assert.deepEqual(landed.syncedServices, ["Mail", "Calendar"]);
		assert.equal(landed.provider, "example");
		assert.equal(landed.oauthRefreshTokenHash, "stored-token");
		assert.deepEqual(landed.grantedScopes, ["calendar"]);
	});

	it("keeps the calendar sign-in when the file has an app password at the provider's own servers", async () => {
		const file = await fileWith(PASSWORD);
		await given({ ...CALENDAR_ONLY, ...SERVERS });

		const report = await imported(file);

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
		const landed = await onlyAccount();
		assert.equal(landed.authType, "password");
		assert.equal(landed.connectionState, "credentials_missing");
		assert.deepEqual(landed.syncedServices, ["Mail", "Calendar"]);
		assert.equal(landed.provider, "example");
		assert.equal(landed.oauthRefreshTokenHash, "stored-token");

		const again = await imported(file);
		assert.deepEqual(again.accountsNeedingCredentials, [ACCOUNT_ID]);
		await repos.account.update(ACCOUNT_ID, { passwordHash: "stored-password" });
		const after = await imported(file);
		assert.deepEqual(after.accountsNeedingCredentials, []);
	});

	it("turns the mail on that the file has, when the sign-in here already brings it", async () => {
		const file = await fileWith(SIGNED_IN);
		await given({ ...SIGNED_IN, syncedServices: ["Calendar"] });

		const report = await imported(file);

		assert.deepEqual(report.accountsNeedingCredentials, []);
		const landed = await onlyAccount();
		assert.deepEqual(landed.syncedServices, ["Mail", "Calendar"]);
		assert.equal(landed.oauthRefreshTokenHash, "stored-token");
	});

	it("asks to sign in again when it turns the mail on of a sign-in that the provider ended", async () => {
		const file = await fileWith(SIGNED_IN);
		await given({
			...SIGNED_IN,
			syncedServices: ["Calendar"],
			connectionState: "reauth_required",
		});

		const report = await imported(file);

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
		assert.deepEqual((await onlyAccount()).syncedServices, [
			"Mail",
			"Calendar",
		]);
	});

	it("asks to sign in every time when nobody can do that here and no app password is stored", async () => {
		const file = await fileWith(SIGNED_IN);
		await given({ ...PASSWORD, passwordHash: undefined });
		listed = [example()];

		for (const _time of ["first", "again"]) {
			const report = await imported(file);

			assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
			assert.deepEqual(
				report.warnings.map(({ code }) => code),
				["sign_in_not_offered"],
			);
			assert.equal((await onlyAccount()).connectionState, "reauth_required");
		}
	});

	it("keeps an app password that works when nobody can sign in with the provider here", async () => {
		const file = await fileWith({
			...SIGNED_IN,
			imapHost: "imap.example.net",
		});
		const { updatedAt: _before, ...before } = await given(PASSWORD);

		for (const [here, name] of [
			[[], "example"],
			[[example()], "Example"],
			[[example(["Calendar"])], "Example"],
		] as const) {
			listed = [...here];

			const report = await imported(file);

			assert.deepEqual(report.accountsNeedingCredentials, []);
			assert.deepEqual(report.warnings, [
				{
					code: "sign_in_not_offered",
					message: `person@example.com signs in with ${name} in this file, and nobody can do that on this Remit yet. The app password that is here stays. Its operator has to set up the sign-in with ${name} first.`,
					details: { accountId: ACCOUNT_ID, provider: "example" },
				},
			]);
			const { updatedAt: _after, ...after } = await onlyAccount();
			assert.deepEqual(after, before);
		}
	});

	it("keeps the mail sign-in when the file has only the calendar", async () => {
		const file = await fileWith(CALENDAR_ONLY);
		const { updatedAt: _before, ...before } = await given(SIGNED_IN);

		assert.deepEqual((await imported(file)).accountsNeedingCredentials, []);

		const { updatedAt: _after, ...after } = await onlyAccount();
		assert.deepEqual(after, before);
	});

	for (const [from, to] of [
		[WITH_PASSWORD, SIGNED_IN],
		[SIGNED_IN, WITH_PASSWORD],
	]) {
		it(`asks to sign in again when the mail goes from ${from.authType} to ${to.authType}`, async () => {
			const file = await fileWith(to);
			await given(from);

			const report = await imported(file);

			assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
			const landed = await onlyAccount();
			assert.equal(landed.authType, to.authType);
			assert.equal(landed.provider, "example");
			assert.equal(landed.passwordHash, undefined);
			assert.equal(landed.oauthRefreshTokenHash, undefined);
			assert.deepEqual(landed.grantedScopes, []);
		});
	}

	it("finds the account of a person whose address changed at the provider", async () => {
		const file = await fileWith(SIGNED_IN);
		const before = await given({
			...SIGNED_IN,
			accountId: OTHER_ID,
			email: "new@example.com",
			username: "new@example.com",
		});

		const report = await imported(file);

		assert.deepEqual(report.accountsNeedingCredentials, []);
		const { accountId, email, username, oauthRefreshTokenHash } =
			await onlyAccount();
		assert.equal(accountId, before.accountId);
		assert.equal(email, "new@example.com");
		assert.equal(username, "new@example.com");
		assert.equal(oauthRefreshTokenHash, "stored-token");
	});

	it("refuses a file that has one person twice", async () => {
		const file = await fileWith(SIGNED_IN);
		const [account] = file.accounts;

		const report = await importDocument({
			...file,
			accounts: [
				account,
				{
					...account,
					accountId: OTHER_ID,
					email: "new@example.com",
				},
			],
		});

		assert.deepEqual(
			report.errors.map(({ code }) => code),
			["duplicate_key"],
		);
		assert.deepEqual(
			await repos.account.listAllByAccountConfig(ACCOUNT_CONFIG_ID),
			[],
		);
	});

	it("makes another account for somebody else with the same address", async () => {
		const file = await fileWith(SIGNED_IN);
		await given({
			...SIGNED_IN,
			accountId: OTHER_ID,
			providerAccountId: "person-2",
		});

		const report = await imported(file);

		assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
		const stored =
			await repos.account.listAllByAccountConfig(ACCOUNT_CONFIG_ID);
		assert.deepEqual(
			new Map(
				stored.map(({ accountId, providerAccountId }) => [
					accountId,
					providerAccountId,
				]),
			),
			new Map([
				[OTHER_ID, "person-2"],
				[ACCOUNT_ID, "person-1"],
			]),
		);
		assert.equal(
			(await repos.account.get(OTHER_ID)).oauthRefreshTokenHash,
			"stored-token",
		);
	});

	for (const [inFile, here] of [
		[CALENDAR_ONLY, SIGNED_IN],
		[SIGNED_IN, CALENDAR_ONLY],
		[WITH_PASSWORD, SIGNED_IN],
	]) {
		it(`keeps two providers of one address apart, with ${inFile.syncedServices.join(" and ")} by ${inFile.authType} in the file and ${here.syncedServices.join(" and ")} here`, async () => {
			const file = await fileWith(inFile);
			const before = await given({
				...here,
				accountId: OTHER_ID,
				provider: "another",
			});

			const report = await imported(file);

			assert.deepEqual(report.accountsNeedingCredentials, [ACCOUNT_ID]);
			assert.deepEqual(await repos.account.get(OTHER_ID), before);
			const landed = await repos.account.get(ACCOUNT_ID);
			assert.equal(landed.provider, "example");
			assert.deepEqual(landed.syncedServices, inFile.syncedServices);
		});
	}

	for (const here of [
		{ provider: "another" },
		{ providerAccountId: "person-2" },
	]) {
		it(`keeps one account for one app password, and the calendar sign-in of ${Object.values(here)} that is here`, async () => {
			const file = await fileWith(WITH_PASSWORD);
			const { updatedAt: _before, ...before } = await given({
				...WITH_PASSWORD,
				...here,
				accountId: OTHER_ID,
			});

			const report = await imported(file);

			assert.deepEqual(report.accountsNeedingCredentials, []);
			assert.deepEqual(report.warnings, [
				{
					code: "sign_in_kept",
					message:
						"person@example.com already has another sign-in here, which stays. The one with Example in this file is left out.",
					details: { accountId: OTHER_ID, provider: "example" },
				},
			]);
			const { updatedAt: _after, ...after } = await onlyAccount();
			assert.deepEqual(after, before);
		});
	}

	it("asks to sign in for the mail first when only the calendar is here", async () => {
		const file = await fileWith(SIGNED_IN);
		for (const here of [CALENDAR_ONLY, { ...CALENDAR_ONLY, ...SERVERS }]) {
			const before = await given(here);

			const report = await importDocument(file);

			assert.deepEqual(
				report.errors.map(({ code }) => code),
				["mail_sign_in_missing"],
			);
			assert.deepEqual(await onlyAccount(), before);
			close();
			openRemit();
		}
	});

	for (const signIn of [SIGN_IN, { provider: "example" }]) {
		it(`moves an app password and a sign-in for one address as two accounts, ${"providerAccountId" in signIn ? "with" : "without"} the provider's id`, async () => {
			const signedIn = {
				...SIGNED_IN,
				providerAccountId: "",
				...signIn,
				accountId: OTHER_ID,
			};
			await given(PASSWORD);
			const file = await fileWith(signedIn);
			assert.equal(file.accounts.length, 2);

			const report = await imported(file);
			assert.equal(report.accountsNeedingCredentials.length, 2);

			// Only the sign-in is here, under another id, and the file comes again.
			close();
			openRemit();
			const here = "c4b2e1d86f755a2c9d3b88f0e";
			await given({ ...signedIn, accountId: here });
			const again = await imported(file);

			assert.deepEqual(again.accountsNeedingCredentials, [ACCOUNT_ID]);
			const kept = await repos.account.get(here);
			assert.equal(kept.authType, "oauth");
			assert.equal(kept.oauthRefreshTokenHash, "stored-token");
			assert.equal((await repos.account.get(ACCOUNT_ID)).authType, "password");
		});
	}

	it("makes the account here the sign-in and adds the app password, when the file has both for its address", async () => {
		await given(SIGNED_IN);
		const file = await fileWith({ ...PASSWORD, accountId: OTHER_ID });
		await given(PASSWORD);

		const report = await imported(file);

		assert.deepEqual(
			new Set(report.accountsNeedingCredentials),
			new Set([ACCOUNT_ID, OTHER_ID]),
		);
		assert.equal((await repos.account.get(ACCOUNT_ID)).authType, "oauth");
		assert.equal((await repos.account.get(OTHER_ID)).authType, "password");
	});

	it("refuses a file with the calendar and the mail apart when one account here has both", async () => {
		await given(PASSWORD);
		const file = await fileWith({ ...CALENDAR_ONLY, accountId: OTHER_ID });
		const before = await given({
			...WITH_PASSWORD,
			accountId: "c4b2e1d86f755a2c9d3b88f0e",
		});

		const report = await importDocument(file);

		assert.deepEqual(report.errors, [
			{
				code: "duplicate_key",
				message:
					"Two accounts in this file belong to person@example.com, which is one account here. Take one of them out of the file, then import it again.",
				details: { section: "accounts", key: before.accountId },
			},
		]);
		assert.deepEqual(await onlyAccount(), before);

		for (const entry of file.accounts) {
			await imported({ ...file, accounts: [entry] });
			assert.equal((await onlyAccount()).passwordHash, before.passwordHash);
		}
	});

	it("refuses two entries for one account here, also when a sign-in has the same address", async () => {
		const file = await fileWith(PASSWORD);
		const [entry] = file.accounts;
		await given(PASSWORD);
		await given({ ...SIGNED_IN, accountId: OTHER_ID });
		const before =
			await repos.account.listAllByAccountConfig(ACCOUNT_CONFIG_ID);

		const report = await importDocument({
			...file,
			accounts: [
				{ ...entry, email: "new@example.com" },
				{ ...entry, accountId: "c4b2e1d86f755a2c9d3b88f0e" },
			],
		});

		assert.deepEqual(
			report.errors.map(({ code }) => code),
			["duplicate_key"],
		);
		assert.deepEqual(
			await repos.account.listAllByAccountConfig(ACCOUNT_CONFIG_ID),
			before,
		);
	});

	it("keeps a service that somebody turns on while it runs", async (t) => {
		const file = await fileWith(PASSWORD);
		await given(PASSWORD);
		const read = repos.account.listAllByAccountConfig.bind(repos.account);
		t.mock.method(
			repos.account,
			"listAllByAccountConfig",
			async (accountConfigId: string) => {
				const accounts = await read(accountConfigId);
				await repos.account.update(ACCOUNT_ID, {
					syncedServices: ["Mail", "Calendar"],
				});
				return accounts;
			},
			{ times: 1 },
		);

		assert.equal((await importDocument(file)).applied, true);

		const { syncedServices } = await onlyAccount();
		assert.deepEqual(syncedServices, ["Mail", "Calendar"]);
	});

	it("refuses a file when the id of one account is here for the person of another", async () => {
		await given(PASSWORD);
		const file = await fileWith({ ...SIGNED_IN, accountId: OTHER_ID });
		const before = await given(WITH_PASSWORD);

		const report = await importDocument(file);

		assert.deepEqual(
			report.errors.map(({ code }) => code),
			["duplicate_key"],
		);
		assert.deepEqual(await onlyAccount(), before);
	});

	for (const [here, providers, name] of [
		["doesn't know the provider", [], "example"],
		["has no client for it", [example()], "Example"],
		["offers no calendar", [example(["Mail"])], "Example"],
	] as const) {
		it(`says that nobody can sign in when this remit ${here}`, async () => {
			const file = await fileWith(WITH_PASSWORD);
			listed = [...providers];

			const { valid, warnings } = await imported(file);

			assert.equal(valid, true);
			assert.deepEqual(warnings, [
				{
					code: "sign_in_not_offered",
					message: `person@example.com signs in with ${name} for its calendar, and nobody can do that on this Remit yet. Its operator has to set up the sign-in with ${name} first.`,
					details: { accountId: ACCOUNT_ID, provider: "example" },
				},
			]);
			assert.equal((await onlyAccount()).provider, "example");
		});
	}

	it("says nothing about a sign-in that is still there", async () => {
		await given(SIGNED_IN);
		listed = [];

		assert.deepEqual((await imported(await exportDocument())).warnings, []);
	});
});
