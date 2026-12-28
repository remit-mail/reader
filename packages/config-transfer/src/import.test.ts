import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	AccountAsRead,
	AccountItem,
	AccountSettingItem,
	AddressItem,
	FilterItem,
	IAccountRepository,
	IFilterRepository,
	LabelItem,
	MailboxItem,
} from "@remit/data-ports";
import { AccountRemovedError, NotFoundError } from "@remit/data-ports/errors";
import {
	composeFolderRoleAppointmentLabelName,
	composeFolderRoleAppointmentName,
} from "@remit/data-ports/folder-role";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
	type SqliteRepositories,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	savingAccountConfig,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import type { AccountProvider } from "@remit/mail-oauth-service";
import {
	bindImportedFolders as bindFoldersOf,
	type ConfigBinderDeps,
	disableFiltersMissingFolders,
	pendingImportOf,
} from "./binder.js";
import { readConfigForExport } from "./export.js";
import {
	ACCOUNT_CONFIG_ID,
	asRepositories,
	type ConfigFixture,
	makeAccount,
	makeAccountConfig,
	makeAddress,
	makeFilter,
	makeJunkOnlyFlaggedAddress,
	makeLabel,
	makeLegacyFlaggedAddress,
	makeMailbox,
	makeSetting,
	OAUTH_ACCOUNT_ID,
	PASSWORD_ACCOUNT_ID,
	suggestable,
} from "./fixtures.js";
import { importConfig } from "./import.js";
import type { ConfigImportDeps } from "./import-repositories.js";

const IDENTITY = {
	app: "reader",
	version: "v0.1.0",
	exportedAt: "2026-08-27T09:15:00+02:00",
	instance: "reader.ischen.nl",
};

const TARGET_CONFIG_ID = "1a2b3c4d5e6f7a8b9c0d1e2f3";

const INBOX_ID = "mbx-inbox";
const SENT_ID = "mbx-sent";
const INVOICES_ID = "mbx-invoices";
const LISTS_ID = "mbx-lists";
const OAUTH_INBOX_ID = "mbx-oauth-inbox";

// ---------------------------------------------------------------------------
// A configuration behind the repositories both halves take. Accounts, filters and
// imports live in the real store, because what an import keeps and what a filter
// waits for is decided there. The rest is in memory: what is under test is which
// decisions cross and which never do, and a store is not what decides either.
// ---------------------------------------------------------------------------

interface Store {
	settings: Map<string, AccountSettingItem>;
	/** The accounts whose folders were asked to be read again. */
	readAgain: string[][];
	mailboxes: MailboxItem[];
	labels: LabelItem[];
	addresses: AddressItem[];
	sql: Pick<
		SqliteRepositories,
		"accountConfig" | "account" | "filter" | "configImport"
	>;
	/** Set to make the write of this kind or this filter fail, for the abort path. */
	failOn?: string;
}

const NOW = 1756281600000;
let ids = 0;
const nextId = (prefix: string): string => `${prefix}-${++ids}`;

const openSql = (): Store["sql"] => {
	const handle = createShippedSqliteDb();
	const sql = createSqliteRepositories(
		sharedDatabases(handle),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	savingAccountConfig(handle.db, sql.account, "create");
	savingAccountConfig(handle.db, sql.configImport, "create");
	return sql;
};

const emptyStore = (): Store => ({
	settings: new Map(),
	readAgain: [],
	mailboxes: [],
	labels: [],
	addresses: [],
	sql: openSql(),
});

const storeFromFixture = async (fixture: ConfigFixture): Promise<Store> => {
	const sql = openSql();
	await sql.accountConfig.create(fixture.accountConfig);
	for (const account of fixture.accounts) await sql.account.create(account);
	return {
		settings: new Map(
			fixture.settings.map((setting) => [setting.name, setting] as const),
		),
		readAgain: [],
		mailboxes: [...fixture.mailboxes],
		labels: [...fixture.labels],
		addresses: [...fixture.addresses],
		sql,
	};
};

const accountsOf = (store: Store): Promise<AccountItem[]> =>
	store.sql.account.listAll();

const filtersOf = (store: Store): Promise<FilterItem[]> =>
	store.sql.filter.listByAccountConfig(TARGET_CONFIG_ID);

const importsOf = (store: Store) =>
	store.sql.configImport.listByAccountConfig(TARGET_CONFIG_ID);

const pendingFoldersOf = async (store: Store): Promise<string[]> =>
	pendingImportOf(await importsOf(store))?.folderPaths ?? [];

/** The one filter of the source fixture that moves mail. */
const invoicesOf = async (store: Store): Promise<FilterItem> => {
	const invoices = (await filtersOf(store)).find(
		(filter) => filter.name === "Invoices to Facturen",
	);
	assert.ok(invoices);
	return invoices;
};

const awaitedFoldersOf = async (
	store: Store,
	filterId: string,
): Promise<string[]> =>
	(await store.sql.configImport.listPendingRefs(TARGET_CONFIG_ID)).flatMap(
		(row) =>
			row.unresolvedRefs
				.filter((ref) => ref.target === filterId)
				.map((ref) => ref.folderPath),
	);

// biome-ignore lint/suspicious/noExplicitAny: one fake standing in for every port
const repositoriesOf = (store: Store, accountConfigId: string): any => {
	const fail = (kind: string): void => {
		if (store.failOn === kind) throw new Error(`store refused a ${kind} write`);
	};
	return {
		accountConfig: store.sql.accountConfig,
		account: {
			listAllByAccountConfig: (id: string) =>
				store.sql.account.listAllByAccountConfig(id),
			create: async (...args: Parameters<IAccountRepository["create"]>) => {
				fail("account");
				return store.sql.account.create(...args);
			},
			updateUnchanged: (
				...args: Parameters<IAccountRepository["updateUnchanged"]>
			) => store.sql.account.updateUnchanged(...args),
		},
		accountSetting: {
			listByAccountConfig: async () => [...store.settings.values()],
			getMany: async (_: readonly string[], names: readonly string[]) =>
				names.flatMap((name) => store.settings.get(name) ?? []),
			upsert: async (input: {
				name: string;
				value: AccountSettingItem["value"];
			}) => {
				const row = makeSetting(input.name, input.value);
				store.settings.set(input.name, row);
				return row;
			},
			upsertOfAccount: async (
				_account: AccountAsRead,
				input: { name: string; value: AccountSettingItem["value"] },
			) => {
				store.settings.set(input.name, makeSetting(input.name, input.value));
			},
		},
		mailbox: {
			listAllByAccount: async (accountId: string) =>
				store.mailboxes.filter((mailbox) => mailbox.accountId === accountId),
			readAgain: async (accountId: string, from: string) => {
				store.readAgain.push([accountId, from]);
			},
			resolveAccountId: async (mailboxId: string) =>
				store.mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId)
					?.accountId ?? null,
		},
		label: {
			listByAccountConfig: async () => [...store.labels],
			upsertByName: async (input: Pick<LabelItem, "name" | "color">) => {
				const at = store.labels.findIndex(({ name }) => name === input.name);
				const row = makeLabel({
					...(store.labels[at] ?? { labelId: nextId("lbl"), accountConfigId }),
					...input,
				});
				store.labels.splice(at === -1 ? store.labels.length : at, 1, row);
				return row;
			},
		},
		filter: {
			listByAccountConfig: (id: string) =>
				store.sql.filter.listByAccountConfig(id),
			createUnlessNamed: async (
				...args: Parameters<IFilterRepository["createUnlessNamed"]>
			) => {
				fail("filter");
				return store.sql.filter.createUnlessNamed(...args);
			},
			get: (...args: Parameters<IFilterRepository["get"]>) =>
				store.sql.filter.get(...args),
			update: (...args: Parameters<IFilterRepository["update"]>) =>
				store.sql.filter.update(...args),
			updateUnchanged: async (
				...args: Parameters<IFilterRepository["updateUnchanged"]>
			) => {
				fail(`filter ${args[1].name}`);
				return store.sql.filter.updateUnchanged(...args);
			},
			settleAwaitedFolder: (
				...args: Parameters<IFilterRepository["settleAwaitedFolder"]>
			) => store.sql.filter.settleAwaitedFolder(...args),
		},
		address: {
			// Both reads, so the stub can tell them apart: the suggest listing
			// hides a junk-only row, and the import must not be reading it (#1029).
			listByAccountConfig: async () => ({
				items: store.addresses.filter(suggestable),
				continuationToken: undefined,
			}),
			listAllByAccountConfigPage: async () => ({
				items: [...store.addresses],
				continuationToken: undefined,
			}),
			deleteManyAddresses: async (_: string, addressIds: string[]) => {
				store.addresses = store.addresses.filter(
					({ addressId }) => !addressIds.includes(addressId),
				);
			},
			upsertAddress: async (
				input: Partial<AddressItem> & {
					addressId: string;
					normalizedEmail: string;
				},
			) => {
				const at = store.addresses.findIndex(
					(address) => address.addressId === input.addressId,
				);
				const row = makeAddress({
					...(at === -1 ? {} : store.addresses[at]),
					...input,
					accountConfigId,
				});
				if (at === -1) store.addresses.push(row);
				else store.addresses[at] = row;
				return row;
			},
			mergeFlags: async (
				_configId: string,
				addressId: string,
				patch: Record<string, unknown>,
			) => {
				const at = store.addresses.findIndex(
					(address) => address.addressId === addressId,
				);
				if (at === -1)
					throw new NotFoundError(`Address not found: ${addressId}`);
				const next = {
					...store.addresses[at],
					flags: { ...store.addresses[at].flags, ...patch },
				};
				store.addresses[at] = next as AddressItem;
				return next;
			},
		},
		configImport: store.sql.configImport,
	};
};

/**
 * The one writer of a folder-role appointment, stood in for. The pair of rows
 * moves together, the way `writeFolderRoleAppointment` writes them.
 */
const appointFolderRoleInto =
	(store: Store) =>
	async (
		_accountConfigId: string,
		{ accountId }: AccountAsRead,
		role: string,
		mailboxId: string,
		lastKnownPath: string,
	): Promise<void> => {
		const named = composeFolderRoleAppointmentName(accountId, role as "Sent");
		const labelled = composeFolderRoleAppointmentLabelName(
			accountId,
			role as "Sent",
		);
		store.settings.set(
			named,
			makeSetting(named, { kind: "String", value: mailboxId }),
		);
		store.settings.set(
			labelled,
			makeSetting(labelled, { kind: "String", value: lastKnownPath }),
		);
	};

const bindImportedFolders = (
	binder: ConfigBinderDeps,
	accountConfigId: string,
	accountId: string,
) => bindFoldersOf(binder, accountConfigId, { accountId, createdAt: NOW });

const createFolderInto =
	(store: Store) =>
	async (
		accountId: string,
		fullPath: string,
	): Promise<{ outcome: "Created"; mailbox: MailboxItem }> => {
		const row = makeMailbox({
			mailboxId: nextId("mbx"),
			accountId,
			fullPath,
			syncStatus: "pending",
			uidValidity: 0,
		});
		store.mailboxes.push(row);
		return { outcome: "Created", mailbox: row };
	};

const settle = (
	store: Store,
	fullPath: string,
	syncStatus: MailboxItem["syncStatus"],
	confirmedPath: string = fullPath,
): MailboxItem => {
	const at = store.mailboxes.findIndex(
		(mailbox) =>
			mailbox.fullPath === fullPath && mailbox.syncStatus === "pending",
	);
	assert.notEqual(at, -1, `no pending create for ${fullPath}`);
	const next = { ...store.mailboxes[at], syncStatus, fullPath: confirmedPath };
	store.mailboxes[at] = next;
	return next;
};

/** What the sweep does to a row the server lists no folder for. */
const dropFolder = (store: Store, fullPath: string): void => {
	store.mailboxes = store.mailboxes.filter(
		(mailbox) => mailbox.fullPath !== fullPath,
	);
};

const depsOf = (store: Store, accountConfigId: string): ConfigImportDeps => ({
	repositories: repositoriesOf(store, accountConfigId),
	appointFolderRole: appointFolderRoleInto(store),
	providers: async () => [
		{
			provider: { key: "microsoft", name: "Microsoft" } as AccountProvider,
			client: {
				clientId: "client",
				clientSecret: "secret",
				redirectUri: "https://reader.example/callback",
				services: ["Mail", "Calendar"],
			},
		},
	],
	now: () => NOW,
});

const binderOf = (store: Store): ConfigBinderDeps => ({
	repositories: repositoriesOf(store, TARGET_CONFIG_ID),
	appointFolderRole: appointFolderRoleInto(store),
	createFolder: createFolderInto(store),
});

// ---------------------------------------------------------------------------
// A configuration worth carrying across: two accounts, both auth types, folder
// roles, per-folder overrides, labels, two filters, and two
// flagged senders.
// ---------------------------------------------------------------------------

const sourceFixture = (): ConfigFixture => ({
	accountConfig: makeAccountConfig(),
	accounts: [
		makeAccount({ accountId: PASSWORD_ACCOUNT_ID }),
		makeAccount({
			accountId: OAUTH_ACCOUNT_ID,
			email: "work@example.com",
			username: "work@example.com",
			authType: "oauth",
			provider: "microsoft",
			imapHost: "outlook.office365.com",
			smtpEnabled: false,
			smtpHost: "",
		}),
	],
	settings: [
		makeSetting("DefaultComposerFormat", {
			kind: "String",
			value: "markdown",
		}),
		makeSetting(`AccountDisplayName#${PASSWORD_ACCOUNT_ID}`, {
			kind: "String",
			value: "Matthijs van Henten",
		}),
		makeSetting(`AccountComposeLanguages#${PASSWORD_ACCOUNT_ID}`, {
			kind: "StringList",
			value: ["nl-NL", "en-GB"],
		}),
		makeSetting(`AccountSignaturePlainText#${PASSWORD_ACCOUNT_ID}`, {
			kind: "String",
			value: "Matthijs\n",
		}),
		makeSetting(`AccountSignatureHtml#${PASSWORD_ACCOUNT_ID}`, {
			kind: "String",
			value: "<p>Matthijs</p>",
		}),
		makeSetting(`AccountMuted#${OAUTH_ACCOUNT_ID}`, {
			kind: "MutedFlag",
			value: { value: true, setAt: 1750000000000, setBy: "web-client" },
		}),
		makeSetting("PinnedFolders", {
			kind: "StringList",
			value: ["INBOX", "INBOX.Facturen"],
		}),
		makeSetting(`MailboxDisplayName#${LISTS_ID}`, {
			kind: "String",
			value: "dev/null",
		}),
		makeSetting(`MailboxMuted#${LISTS_ID}`, {
			kind: "MutedFlag",
			value: { value: true, setAt: 1756281600000 },
		}),
		makeSetting(composeFolderRoleAppointmentName(PASSWORD_ACCOUNT_ID, "Sent"), {
			kind: "String",
			value: SENT_ID,
		}),
		makeSetting(
			composeFolderRoleAppointmentLabelName(PASSWORD_ACCOUNT_ID, "Sent"),
			{ kind: "String", value: "INBOX.Sent" },
		),
	],
	mailboxes: [
		makeMailbox({
			mailboxId: INBOX_ID,
			accountId: PASSWORD_ACCOUNT_ID,
			fullPath: "INBOX",
		}),
		makeMailbox({
			mailboxId: SENT_ID,
			accountId: PASSWORD_ACCOUNT_ID,
			fullPath: "INBOX.Sent",
		}),
		makeMailbox({
			mailboxId: INVOICES_ID,
			accountId: PASSWORD_ACCOUNT_ID,
			fullPath: "INBOX.Facturen",
		}),
		makeMailbox({
			mailboxId: LISTS_ID,
			accountId: PASSWORD_ACCOUNT_ID,
			fullPath: "INBOX.Lists.dev-null",
		}),
		makeMailbox({
			mailboxId: OAUTH_INBOX_ID,
			accountId: OAUTH_ACCOUNT_ID,
			fullPath: "INBOX",
		}),
	],
	labels: [
		makeLabel({ labelId: "lbl-facturen", name: "Facturen", color: "Blue" }),
		makeLabel({ labelId: "lbl-lezen", name: "Te lezen" }),
	],
	filters: [
		makeFilter({
			filterId: "flt-invoices",
			name: "Invoices to Facturen",
			matchOperator: "Or",
			literalClauses: [
				{ field: "Subject", value: "factuur" },
				{ field: "FromDomain", value: "moneybird.com" },
			],
			actionLabelId: "lbl-facturen",
			actionMailboxId: INVOICES_ID,
		}),
		makeFilter({
			filterId: "flt-release",
			name: "Release notes",
			scope: "Temporary",
			expiresAt: "2026-12-31T23:59:59+01:00",
		}),
	],
	addresses: [
		makeAddress({
			addressId: "adr-bank",
			normalizedEmail: "post@bank.example",
			displayName: "Bank",
			flags: {
				vip: { value: true, setAt: 1750000000000, setBy: "web-client" },
				wellknown: { value: true, setAt: 1750000000000 },
			},
		}),
		makeAddress({
			addressId: "adr-news",
			normalizedEmail: "noreply@newsletter.example",
			flags: {
				unsubscribed: {
					value: true,
					setAt: 1755000000000,
					reason: "unsubscribe link never worked",
				},
			},
		}),
	],
});

/**
 * The same configuration with one sender flagged before `setAt` existed. Held
 * apart from the source fixture rather than folded into it: half the tests here
 * count what the file carries, and a legacy row is a fact about the database
 * this instance happens to hold, not about every configuration.
 */
const sourceWithLegacyFlagsFixture = (): ConfigFixture => {
	const fixture = sourceFixture();
	fixture.addresses = [...fixture.addresses, makeLegacyFlaggedAddress()];
	return fixture;
};

const exportSource = (fixture: ConfigFixture = sourceFixture()) =>
	readConfigForExport(asRepositories(fixture), ACCOUNT_CONFIG_ID, IDENTITY);

const apply = (
	store: Store,
	document: unknown,
	onExisting: "abort" | "merge" = "abort",
) =>
	importConfig(depsOf(store, TARGET_CONFIG_ID), {
		accountConfigId: TARGET_CONFIG_ID,
		document,
		mode: "apply",
		onExisting,
	});

const reportOf = (outcome: Awaited<ReturnType<typeof apply>>) => {
	assert.equal(outcome.outcome, "report");
	if (outcome.outcome !== "report") throw new Error("unreachable");
	return outcome.report;
};

/** Discovery, after the fact: the same folders under ids of this instance's own. */
const discover = (
	store: Store,
	accountId: string,
	paths: readonly string[],
): void => {
	for (const fullPath of paths) {
		store.mailboxes.push(
			makeMailbox({ mailboxId: nextId("mbx"), accountId, fullPath }),
		);
	}
};

test("a configuration survives an export, an import and a discovery unchanged", async () => {
	const document = await exportSource(sourceWithLegacyFlagsFixture());
	const store = emptyStore();

	const report = reportOf(await apply(store, document));
	assert.equal(report.applied, true);
	assert.equal(report.valid, true);

	discover(store, PASSWORD_ACCOUNT_ID, [
		"INBOX",
		"INBOX.Sent",
		"INBOX.Facturen",
		"INBOX.Lists.dev-null",
	]);
	discover(store, OAUTH_ACCOUNT_ID, ["INBOX"]);

	const binder = binderOf(store);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, OAUTH_ACCOUNT_ID);

	const reexported = await readConfigForExport(
		repositoriesOf(store, TARGET_CONFIG_ID),
		TARGET_CONFIG_ID,
		IDENTITY,
	);

	assert.deepEqual(withoutProvenance(reexported), withoutProvenance(document));
});

/**
 * Provenance records where a file came from and is never applied, an import
 * deliberately parks every account inactive until its credential is back, and
 * the store lists filters in no fixed order. Those three aside, the document
 * that comes back out is the document that went in.
 */
const withoutProvenance = (document: {
	provenance: unknown;
	accounts: { isActive: boolean }[];
	filters: { name: string }[];
}): unknown => ({
	...document,
	provenance: null,
	filters: document.filters.toSorted((a, b) => a.name.localeCompare(b.name)),
	accounts: document.accounts.map((account) => ({
		...account,
		isActive: null,
	})),
});

test("imported accounts land inactive, each needing the credential the file named", async () => {
	const document = await exportSource();
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	assert.deepEqual(
		[...report.accountsNeedingCredentials].sort(),
		[OAUTH_ACCOUNT_ID, PASSWORD_ACCOUNT_ID].sort(),
	);

	const accounts = await accountsOf(store);
	const password = accounts.find(
		(account) => account.accountId === PASSWORD_ACCOUNT_ID,
	);
	const oauth = accounts.find(
		(account) => account.accountId === OAUTH_ACCOUNT_ID,
	);
	assert.equal(password?.isActive, false);
	assert.equal(password?.connectionState, "credentials_missing");
	assert.equal(oauth?.isActive, false);
	assert.equal(oauth?.connectionState, "reauth_required");
	assert.equal(password?.passwordHash, undefined);
});

test("validate writes nothing and still says what an apply would do", async () => {
	const document = await exportSource();
	const store = emptyStore();

	const outcome = await importConfig(depsOf(store, TARGET_CONFIG_ID), {
		accountConfigId: TARGET_CONFIG_ID,
		document,
		mode: "validate",
		onExisting: "abort",
	});
	const report = reportOf(outcome);

	assert.equal(report.valid, true);
	assert.equal(report.applied, false);
	assert.equal(report.importId, undefined);
	assert.deepEqual(
		report.items.filter((item) => item.section === "accounts"),
		[
			{ section: "accounts", key: "matthijs@ischen.nl", verdict: "created" },
			{ section: "accounts", key: "work@example.com", verdict: "created" },
		],
	);
	assert.deepEqual(await accountsOf(store), []);
	assert.deepEqual(store.labels, []);
	assert.deepEqual(await importsOf(store), []);
});

test("a configuration that already holds something refuses the default import", async () => {
	const document = await exportSource();
	const store = await storeFromFixture(sourceFixture());

	const outcome = await importConfig(depsOf(store, ACCOUNT_CONFIG_ID), {
		accountConfigId: ACCOUNT_CONFIG_ID,
		document,
		mode: "apply",
		onExisting: "abort",
	});

	assert.equal(outcome.outcome, "conflict");
	if (outcome.outcome !== "conflict") throw new Error("unreachable");
	assert.equal(outcome.conflict.code, "config_not_empty");
	assert.equal(outcome.conflict.details.accounts, "2");
	assert.equal(outcome.conflict.details.labels, "2");
	assert.equal(outcome.conflict.details.addressFlags, "2");
});

test("a junk-only sender the user decided about still holds the configuration", async () => {
	const document = await exportSource();
	const store = emptyStore();
	store.addresses.push(makeJunkOnlyFlaggedAddress());

	assert.equal(
		store.addresses.filter(suggestable).length,
		0,
		"the suggest listing hides it, and is not the read the import may use",
	);

	const outcome = await importConfig(depsOf(store, ACCOUNT_CONFIG_ID), {
		accountConfigId: ACCOUNT_CONFIG_ID,
		document,
		mode: "apply",
		onExisting: "abort",
	});

	assert.equal(outcome.outcome, "conflict");
	if (outcome.outcome !== "conflict") throw new Error("unreachable");
	assert.equal(outcome.conflict.code, "config_not_empty");
	assert.equal(outcome.conflict.details.addressFlags, "1");
});

test("merge folds the file in and deletes nothing the file left out", async () => {
	const document = await exportSource();
	const store = emptyStore();
	store.labels.push(
		makeLabel({
			labelId: "lbl-local",
			name: "Facturen",
			color: "Red",
			accountConfigId: TARGET_CONFIG_ID,
		}),
		makeLabel({
			labelId: "lbl-only-here",
			name: "Alleen hier",
			accountConfigId: TARGET_CONFIG_ID,
		}),
	);

	const report = reportOf(await apply(store, document, "merge"));

	assert.deepEqual(
		report.items.filter((item) => item.section === "labels"),
		[
			{ section: "labels", key: "Facturen", verdict: "updated" },
			{ section: "labels", key: "Te lezen", verdict: "created" },
		],
	);
	const held = store.labels.find((label) => label.labelId === "lbl-local");
	assert.equal(held?.color, "Blue");
	assert.equal(
		store.labels.some((label) => label.labelId === "lbl-only-here"),
		true,
	);
});

test("a filter's label travels by name, and the imported filter points at the new id", async () => {
	const document = await exportSource();
	const store = emptyStore();

	await apply(store, document);

	const label = store.labels.find((row) => row.name === "Facturen");
	const filter = await invoicesOf(store);
	assert.notEqual(label?.labelId, "lbl-facturen");
	assert.equal(filter?.actionLabelId, label?.labelId);
});

test("a nested rule with its priority and stop survives an export and an import", async () => {
	const rule: FilterItem["rule"] = {
		version: 1,
		test: {
			test: "allof",
			tests: [
				{
					test: "address",
					match: "Is",
					part: "RegistrableDomain",
					key: "github.com",
				},
				{
					test: "not",
					operand: {
						test: "anyof",
						tests: [
							{
								test: "header",
								match: "Contains",
								header: "Subject",
								key: "security",
							},
							{ test: "hasWords", words: ["urgent"] },
						],
					},
				},
			],
		},
	};
	const fixture = sourceFixture();
	fixture.filters = [
		makeFilter({
			filterId: "flt-github",
			name: "Quiet GitHub",
			rule,
			priority: 4,
			stop: true,
		}),
	];
	const document = await exportSource(fixture);
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	assert.deepEqual(report.errors, []);
	const [imported] = await filtersOf(store);
	assert.deepEqual(imported?.rule, rule);
	assert.equal(imported?.priority, 4);
	assert.equal(imported?.stop, true);
});

test("a flagged sender arrives ahead of its mail, keyed on the email string", async () => {
	const document = await exportSource();
	const store = emptyStore();
	// A sighting the resync already harvested: the import must merge onto it
	// rather than replace it, so the counters survive.
	store.addresses.push(
		makeAddress({
			addressId: deriveAddressId(TARGET_CONFIG_ID, "post@bank.example"),
			normalizedEmail: "post@bank.example",
			accountConfigId: TARGET_CONFIG_ID,
			inboundCount: 12,
			flags: { junkOnly: { value: true, setAt: 1750000000000 } },
		}),
	);

	await apply(store, document, "merge");

	const bank = store.addresses.find(
		(address) =>
			address.addressId ===
			deriveAddressId(TARGET_CONFIG_ID, "post@bank.example"),
	);
	assert.equal(bank?.inboundCount, 12);
	assert.equal(bank?.flags?.vip?.value, true);
	assert.equal(bank?.flags?.junkOnly?.value, true);
	assert.equal(bank?.flags?.wellknown, undefined);

	const news = store.addresses.find(
		(address) => address.normalizedEmail === "noreply@newsletter.example",
	);
	assert.equal(
		news?.addressId,
		deriveAddressId(TARGET_CONFIG_ID, "noreply@newsletter.example"),
	);
	assert.equal(news?.flags?.unsubscribed?.value, true);
});

test("an import keeps no flagged sender for a Remit account that is gone", async () => {
	const store = emptyStore();
	const deps = depsOf(store, TARGET_CONFIG_ID);
	const { address } = deps.repositories;
	const { mergeFlags } = address;
	address.mergeFlags = async (...args) => {
		await store.sql.accountConfig.deleteMany([TARGET_CONFIG_ID]);
		return mergeFlags(...args);
	};

	await assert.rejects(
		importConfig(deps, {
			accountConfigId: TARGET_CONFIG_ID,
			document: await exportSource(),
			mode: "apply",
			onExisting: "abort",
		}),
		AccountRemovedError,
	);
	assert.deepEqual(store.addresses, []);
});

test("a flag that arrives at the sentinel is stored at the sentinel", async () => {
	const document = await exportSource(sourceWithLegacyFlagsFixture());
	const store = emptyStore();

	await apply(store, document);

	const legacy = store.addresses.find(
		(address) => address.normalizedEmail === "old@legacy.example",
	);
	assert.equal(legacy?.flags?.vip?.setAt, 0);
	assert.equal(legacy?.flags?.category?.setAt, 0);
});

test("a folder discovery did not produce is created, and bound once the server confirms it", async () => {
	const document = await exportSource();
	const store = emptyStore();

	const report = reportOf(await apply(store, document));
	assert.equal(
		report.warnings.some((warning) => warning.code === "folder_not_found_yet"),
		true,
	);

	const row = (await importsOf(store))[0];
	assert.equal(row.state, "Pending");
	assert.equal(
		(await pendingFoldersOf(store)).includes("INBOX.Facturen"),
		true,
	);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Facturen"]);
	const binder = binderOf(store);
	const first = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	assert.equal(first.bound > 0, true);
	assert.equal(first.created, 2);
	assert.equal(first.stillPending > 0, true);
	const invoices = store.mailboxes.find(
		(mailbox) => mailbox.fullPath === "INBOX.Facturen",
	);
	assert.equal((await invoicesOf(store)).actionMailboxId, invoices?.mailboxId);

	// Replayable: a second discovery over the same folders creates nothing again.
	const again = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);
	assert.equal(again.bound, 0);
	assert.equal(again.created, 0);
	assert.equal(
		store.mailboxes.filter((mailbox) => mailbox.fullPath === "INBOX.Sent")
			.length,
		1,
	);
	assert.equal((await importsOf(store))[0].state, "Pending");

	settle(store, "INBOX.Sent", "synced");
	const lists = settle(
		store,
		"INBOX.Lists.dev-null",
		"synced",
		"INBOX.Lists.dev-null-normalized",
	);
	discover(store, OAUTH_ACCOUNT_ID, ["INBOX"]);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);

	assert.equal((await importsOf(store))[0].state, "Complete");
	assert.notEqual((await importsOf(store))[0].completedAt, 0);
	assert.equal(pendingImportOf(await importsOf(store)), undefined);
	assert.equal(
		store.settings.get(
			composeFolderRoleAppointmentName(PASSWORD_ACCOUNT_ID, "Sent"),
		)?.value.kind,
		"String",
	);
	assert.equal(
		store.settings.get(`MailboxDisplayName#${lists.mailboxId}`)?.value.value,
		"dev/null",
	);
});

test("a filter whose folder is missing lands disabled, awaiting the folder, and the report says so", async () => {
	const document = await exportSource();
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	const invoices = await invoicesOf(store);
	assert.equal(invoices?.state, "Disabled");
	assert.equal(invoices?.disabledReason, "AwaitingFolder");
	assert.match(
		report.items.find((item) => item.key === "Invoices to Facturen")?.reason ??
			"",
		/Off until "INBOX\.Facturen" exists/,
	);
});

test("the dry run names the filters an apply would leave off", async () => {
	const document = await exportSource();
	const store = emptyStore();

	const outcome = await importConfig(depsOf(store, TARGET_CONFIG_ID), {
		accountConfigId: TARGET_CONFIG_ID,
		document,
		mode: "validate",
		onExisting: "abort",
	});

	assert.match(
		reportOf(outcome).items.find((item) => item.key === "Invoices to Facturen")
			?.reason ?? "",
		/Off until "INBOX\.Facturen" exists/,
	);
});

test("an imported filter turns on once the folder the binder created settles, under the path the server chose", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await apply(store, document);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Sent"]);
	const binder = binderOf(store);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);

	const waiting = await invoicesOf(store);
	assert.equal(waiting?.state, "Disabled");
	assert.equal(waiting?.disabledReason, "AwaitingFolder");
	assert.equal(waiting?.actionMailboxId, "None");

	const created = settle(store, "INBOX.Facturen", "synced", "INBOX/Facturen");
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);

	const bound = await invoicesOf(store);
	assert.equal(bound?.state, "Active");
	assert.equal(bound?.disabledReason, "None");
	assert.equal(bound?.actionMailboxId, created.mailboxId);
});

test("a folder whose create failed is waited for while its row exists, and turns its filter off once the row is gone", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await apply(store, document);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Sent"]);
	const binder = binderOf(store);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);
	settle(store, "INBOX.Facturen", "failed");

	const bind = () =>
		bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);

	assert.equal((await bind()).disabled, 0);
	assert.equal((await invoicesOf(store)).disabledReason, "AwaitingFolder");
	assert.ok((await pendingFoldersOf(store)).includes("INBOX.Facturen"));

	dropFolder(store, "INBOX.Facturen");
	const result = await bind();

	assert.equal(result.disabled, 1);
	const refused = await invoicesOf(store);
	assert.equal(refused?.state, "Disabled");
	assert.equal(refused?.disabledReason, "FolderCreateFailed");
	assert.equal(
		(await pendingFoldersOf(store)).includes("INBOX.Facturen"),
		false,
	);
});

test("a created folder that disappears before it settles means the create never landed", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await apply(store, document);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Sent"]);
	const binder = binderOf(store);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);
	dropFolder(store, "INBOX.Facturen");

	const result = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	assert.equal(result.disabled, 1);
	const refused = await invoicesOf(store);
	assert.equal(refused?.state, "Disabled");
	assert.equal(refused?.disabledReason, "FolderCreateFailed");
});

test("a create that finds its path already taken binds the existing folder on the next sync", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await apply(store, document);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Sent"]);
	const binder = {
		repositories: repositoriesOf(store, TARGET_CONFIG_ID),
		appointFolderRole: appointFolderRoleInto(store),
		createFolder: async () => ({ outcome: "PathTaken" as const }),
	};
	const first = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	assert.equal(first.created, 0);
	assert.equal(
		(await importsOf(store))[0].unresolvedRefs.find(
			(ref) => ref.folderPath === "INBOX.Facturen",
		)?.mailboxId,
		"None",
	);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX.Facturen"]);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);

	const existing = store.mailboxes.find(
		(mailbox) => mailbox.fullPath === "INBOX.Facturen",
	);
	const bound = await invoicesOf(store);
	assert.equal(bound?.state, "Active");
	assert.equal(bound?.actionMailboxId, existing?.mailboxId);
});

const withUnprefixedPaths = async () => {
	const document = (await exportSource()) as unknown as {
		accounts: {
			folderRoles: { role: string; folderPath: string }[];
		}[];
		filters: { actionFolder: { folderPath: string } | null }[];
	};
	for (const filter of document.filters) {
		if (filter.actionFolder?.folderPath === "INBOX.Facturen") {
			filter.actionFolder.folderPath = "Facturen";
		}
	}
	for (const account of document.accounts) {
		for (const role of account.folderRoles) {
			if (role.folderPath === "INBOX.Sent") role.folderPath = "Sent";
		}
	}
	return document;
};

const discoverUnderInbox = (store: Store, paths: readonly string[]): void => {
	for (const fullPath of ["INBOX", ...paths]) {
		store.mailboxes.push(
			makeMailbox({
				mailboxId: nextId("mbx"),
				accountId: PASSWORD_ACCOUNT_ID,
				fullPath,
				namespacePrefix: "INBOX.",
			}),
		);
	}
};

test("a folder the account already holds under its namespace is bound, not created", async () => {
	const store = emptyStore();
	await apply(store, await withUnprefixedPaths());

	discoverUnderInbox(store, ["INBOX.Facturen", "INBOX.Sent"]);
	const result = await bindImportedFolders(
		binderOf(store),
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	const facturen = store.mailboxes.find(
		(mailbox) => mailbox.fullPath === "INBOX.Facturen",
	);
	const sent = store.mailboxes.find(
		(mailbox) => mailbox.fullPath === "INBOX.Sent",
	);
	assert.equal(
		store.mailboxes.some((mailbox) => mailbox.fullPath === "Facturen"),
		false,
	);
	assert.equal(result.disabled, 0);
	const bound = await invoicesOf(store);
	assert.equal(bound?.state, "Active");
	assert.equal(bound?.actionMailboxId, facturen?.mailboxId);
	assert.equal(
		store.settings.get(
			composeFolderRoleAppointmentName(PASSWORD_ACCOUNT_ID, "Sent"),
		)?.value.value,
		sent?.mailboxId,
	);
});

test("a created folder the worker folds into one the server already held binds to that one", async () => {
	const store = emptyStore();
	await apply(store, await withUnprefixedPaths());

	discoverUnderInbox(store, ["INBOX.Sent"]);
	const binder = binderOf(store);
	const first = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);
	assert.equal(first.created > 0, true);

	store.mailboxes = store.mailboxes.filter(
		(mailbox) => mailbox.fullPath !== "Facturen",
	);
	const holder = makeMailbox({
		mailboxId: nextId("mbx"),
		accountId: PASSWORD_ACCOUNT_ID,
		fullPath: "INBOX.Facturen",
		namespacePrefix: "INBOX.",
	});
	store.mailboxes.push(holder);

	const second = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	assert.equal(second.disabled, 0);
	const bound = await invoicesOf(store);
	assert.equal(bound?.state, "Active");
	assert.equal(bound?.disabledReason, "None");
	assert.equal(bound?.actionMailboxId, holder.mailboxId);
});

test("a filter the user pointed at a folder keeps it when the imported folder appears", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await apply(store, document);

	const invoices = await invoicesOf(store);
	await store.sql.filter.update(TARGET_CONFIG_ID, invoices.filterId, {
		actionMailboxId: "mbx-picked",
	});

	discover(store, PASSWORD_ACCOUNT_ID, [
		"INBOX",
		"INBOX.Sent",
		"INBOX.Facturen",
	]);
	await bindImportedFolders(
		binderOf(store),
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	const picked = await invoicesOf(store);
	assert.equal(picked?.actionMailboxId, "mbx-picked");
	assert.equal(picked?.state, "Disabled");
	assert.equal(picked?.disabledReason, "UserDisabled");
	assert.equal(
		(await importsOf(store))[0].unresolvedRefs.some(
			(ref) => ref.target === invoices.filterId,
		),
		false,
	);
});

test("a filter the user already turned on with their own folder survives the import's failed create", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await apply(store, document);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Sent"]);
	const binder = binderOf(store);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID);

	const invoices = await invoicesOf(store);
	await store.sql.filter.update(TARGET_CONFIG_ID, invoices.filterId, {
		actionMailboxId: "mbx-picked",
		state: "Active",
		disabledReason: "None",
	});
	settle(store, "INBOX.Facturen", "failed");
	dropFolder(store, "INBOX.Facturen");

	const result = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	assert.equal(result.disabled, 0);
	const kept = await invoicesOf(store);
	assert.equal(kept?.state, "Active");
	assert.equal(kept?.actionMailboxId, "mbx-picked");
});

const REFUSED_CHANGES = {
	rename: { syncStatus: "failed", pendingPath: "INBOX.Elsewhere" },
	delete: { syncStatus: "failed" },
} as const satisfies Record<string, Partial<MailboxItem>>;

const REFUSED_PATHS = ["INBOX.Facturen", "INBOX.Sent", "INBOX.Lists.dev-null"];

/** The folders the file names, each left as the server's refusal leaves it. */
const discoverRefused = (
	store: Store,
	refused: Partial<MailboxItem>,
): string[] =>
	REFUSED_PATHS.map((fullPath) => {
		const mailboxId = nextId("mbx");
		store.mailboxes.push(
			makeMailbox({
				mailboxId,
				accountId: PASSWORD_ACCOUNT_ID,
				fullPath,
				...refused,
			}),
		);
		return mailboxId;
	});

const assertBoundTo = async (
	store: Store,
	[invoicesId, sentId, listsId]: string[],
): Promise<void> => {
	const { state, actionMailboxId } = await invoicesOf(store);
	assert.deepEqual(
		{ state, actionMailboxId },
		{ state: "Active", actionMailboxId: invoicesId },
	);
	assert.equal(
		store.settings.get(
			composeFolderRoleAppointmentName(PASSWORD_ACCOUNT_ID, "Sent"),
		)?.value.value,
		sentId,
	);
	assert.equal(
		store.settings.get(`MailboxDisplayName#${listsId}`)?.value.value,
		"dev/null",
	);
};

for (const [change, refused] of Object.entries(REFUSED_CHANGES)) {
	test(`a folder whose ${change} the server refused is bound by the discovery after the import`, async () => {
		const store = emptyStore();
		await apply(store, await exportSource());
		const folders = discoverRefused(store, refused);

		await bindImportedFolders(
			binderOf(store),
			TARGET_CONFIG_ID,
			PASSWORD_ACCOUNT_ID,
		);

		await assertBoundTo(store, folders);
	});

	test(`a folder whose ${change} the server refused is bound by the import itself`, async () => {
		const store = emptyStore();
		await store.sql.account.create(
			makeAccount({
				accountId: PASSWORD_ACCOUNT_ID,
				accountConfigId: TARGET_CONFIG_ID,
			}),
		);
		const folders = discoverRefused(store, refused);

		await apply(store, await exportSource(), "merge");

		await assertBoundTo(store, folders);
	});
}

test("a folder still pending on the server is waited for, never bound", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await apply(store, document);

	store.mailboxes.push(
		makeMailbox({
			mailboxId: nextId("mbx"),
			accountId: PASSWORD_ACCOUNT_ID,
			fullPath: "INBOX.Facturen",
			syncStatus: "pending",
		}),
	);
	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Sent"]);
	const result = await bindImportedFolders(
		binderOf(store),
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	assert.equal(
		store.mailboxes.filter((mailbox) => mailbox.fullPath === "INBOX.Facturen")
			.length,
		1,
	);
	assert.equal(result.stillPending > 0, true);
	assert.equal((await invoicesOf(store)).actionMailboxId, "None");
});

test("a running filter whose folder another client deleted turns off with FolderMissing", async () => {
	const store = emptyStore();
	await store.sql.accountConfig.create({
		accountConfigId: TARGET_CONFIG_ID,
		userId: TARGET_CONFIG_ID,
	});
	store.mailboxes.push(
		makeMailbox({
			mailboxId: INVOICES_ID,
			accountId: PASSWORD_ACCOUNT_ID,
			fullPath: "INBOX.Facturen",
		}),
	);
	const { rule } = makeFilter({ filterId: "flt", name: "any" });
	const land = (input: Pick<FilterItem, "name"> & Partial<FilterItem>) =>
		store.sql.filter.create({
			accountConfigId: TARGET_CONFIG_ID,
			scope: "Standing",
			rule,
			...input,
		});
	await land({ name: "Live", actionMailboxId: INVOICES_ID });
	await land({ name: "Gone", actionMailboxId: LISTS_ID });
	await land({
		name: "Off",
		state: "Disabled",
		disabledReason: "UserDisabled",
		actionMailboxId: SENT_ID,
	});

	const disabled = await disableFiltersMissingFolders(
		repositoriesOf(store, TARGET_CONFIG_ID),
		TARGET_CONFIG_ID,
	);

	assert.equal(disabled, 1);
	const byName = new Map(
		(await filtersOf(store)).map((filter) => [filter.name, filter]),
	);
	assert.equal(byName.get("Live")?.state, "Active");
	assert.equal(byName.get("Gone")?.state, "Disabled");
	assert.equal(byName.get("Gone")?.disabledReason, "FolderMissing");
	assert.equal(byName.get("Off")?.disabledReason, "UserDisabled");
});

test("an import with no folders to wait for is complete the moment it lands", async () => {
	const document = await exportSource();
	const store = emptyStore();
	await store.sql.account.create(
		makeAccount({
			accountId: PASSWORD_ACCOUNT_ID,
			accountConfigId: TARGET_CONFIG_ID,
		}),
	);
	await store.sql.account.create(
		makeAccount({
			accountId: OAUTH_ACCOUNT_ID,
			accountConfigId: TARGET_CONFIG_ID,
			email: "work@example.com",
			username: "work@example.com",
			authType: "oauth",
			provider: "microsoft",
			imapHost: "outlook.office365.com",
		}),
	);
	discover(store, PASSWORD_ACCOUNT_ID, [
		"INBOX",
		"INBOX.Sent",
		"INBOX.Facturen",
		"INBOX.Lists.dev-null",
	]);
	discover(store, OAUTH_ACCOUNT_ID, ["INBOX"]);

	const report = reportOf(await apply(store, document, "merge"));

	assert.deepEqual(report.warnings, []);
	assert.equal((await importsOf(store))[0].state, "Complete");
	assert.equal(
		report.items.filter((item) => item.section === "accounts")[0]?.verdict,
		"updated",
	);
	// A merge onto a live account leaves the credential it already has alone.
	assert.equal(
		(await store.sql.account.get(PASSWORD_ACCOUNT_ID)).isActive,
		true,
	);
});

test("a file carrying a credential is refused, not stripped", async () => {
	const document = (await exportSource()) as unknown as {
		accounts: Record<string, unknown>[];
	};
	document.accounts[0].password = "hunter2";
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	assert.equal(report.valid, false);
	assert.equal(report.applied, false);
	assert.equal(report.errors[0]?.code, "CredentialPresent");
	assert.match(report.errors[0]?.message ?? "", /never carries one/);
	assert.deepEqual(await accountsOf(store), []);
});

test("a document written by a newer reader is refused with its own version named", async () => {
	const store = emptyStore();
	const report = reportOf(
		await apply(store, {
			kind: "reader.config",
			schemaVersion: 99,
			generator: {
				app: "reader",
				version: "v9",
				exportedAt: IDENTITY.exportedAt,
			},
		}),
	);

	assert.equal(report.valid, false);
	assert.equal(report.schemaVersion, 99);
	assert.equal(report.errors[0]?.code, "UnsupportedVersion");
});

test("a document that is not a reader configuration is refused", async () => {
	const store = emptyStore();
	const report = reportOf(await apply(store, "not a document"));

	assert.equal(report.valid, false);
	assert.equal(report.schemaVersion, 0);
	assert.equal(report.errors[0]?.code, "NotAnObject");
});

test("a document naming the same label twice is refused before anything is written", async () => {
	const document = (await exportSource()) as unknown as {
		labels: { name: string; color: string }[];
	};
	document.labels.push({ name: "Facturen", color: "Green" });
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	assert.equal(report.valid, false);
	assert.equal(report.errors[0]?.code, "duplicate_key");
	assert.deepEqual(store.labels, []);
});

test("two filters whose names differ only in case survive an export and an import", async () => {
	const fixture = sourceFixture();
	fixture.filters = [
		...fixture.filters,
		makeFilter({
			filterId: "flt-release-lower",
			name: "release notes",
			literalClauses: [{ field: "Subject", value: "changelog" }],
		}),
	];
	const document = await exportSource(fixture);
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	assert.deepEqual(report.errors, []);
	assert.equal(report.applied, true);
	assert.deepEqual(
		(await filtersOf(store)).map((filter) => filter.name).sort(),
		["Invoices to Facturen", "Release notes", "release notes"],
	);
});

test("a filter pointing at a label no one has is refused", async () => {
	const document = (await exportSource()) as unknown as {
		labels: unknown[];
		filters: { actionLabelName: string | null }[];
	};
	document.labels = [];
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	assert.equal(report.valid, false);
	assert.deepEqual(
		report.errors.map((error) => error.code),
		["unknown_label"],
	);
});

test("a filter filing into an account the file does not carry is refused", async () => {
	const document = (await exportSource()) as unknown as {
		filters: {
			actionFolder: { accountId: string; folderPath: string } | null;
		}[];
	};
	document.filters[0].actionFolder = {
		accountId: "zzzzzzzzzzzzzzzzzzzzzzzzz",
		folderPath: "INBOX",
	};
	const store = emptyStore();

	const report = reportOf(await apply(store, document));

	assert.equal(report.valid, false);
	assert.equal(report.errors[0]?.code, "unknown_account");
});

test("the dry run names the same folders and credentials the apply does", async () => {
	const document = await exportSource();
	const planStore = emptyStore();

	const planned = reportOf(
		await importConfig(depsOf(planStore, TARGET_CONFIG_ID), {
			accountConfigId: TARGET_CONFIG_ID,
			document,
			mode: "validate",
			onExisting: "abort",
		}),
	);

	const applied = reportOf(await apply(emptyStore(), document));

	const codes = (report: { warnings: { code: string }[] }) =>
		report.warnings.map((warning) => warning.code).sort();

	assert.equal(planned.warnings.length > 0, true);
	assert.deepEqual(codes(planned), codes(applied));
	assert.deepEqual(
		[...planned.accountsNeedingCredentials].sort(),
		[...applied.accountsNeedingCredentials].sort(),
	);
	assert.deepEqual(await accountsOf(planStore), []);
});

test("a write that fails part-way reports what it did leave behind and names where it stopped", async () => {
	const document = await exportSource();
	const store = emptyStore();
	store.failOn = "filter";

	const report = reportOf(await apply(store, document));

	assert.equal(report.valid, true);
	assert.equal(report.errors[0]?.code, "import_write_failed");
	assert.equal(report.errors[0]?.details?.section, "filters");
	assert.equal(report.applied, true);
	assert.match(report.errors[0]?.message ?? "", /were written and remain/);
	assert.equal(
		report.items.some(
			(item) => item.section === "accounts" && item.verdict === "created",
		),
		true,
	);
	assert.equal((await accountsOf(store)).length > 0, true);
});

test("a stopped import imported again with merge reaches what one clean import holds", async () => {
	const document = await exportSource();
	const clean = emptyStore();
	await apply(clean, document);

	const store = emptyStore();
	store.failOn = "filter";
	await apply(store, document);
	store.failOn = undefined;
	const report = reportOf(await apply(store, document, "merge"));

	assert.deepEqual(report.errors, []);
	const held = async (target: Store) => ({
		accounts: (await accountsOf(target)).map((account) => account.email).sort(),
		labels: target.labels.map((label) => label.name).sort(),
		filters: (await filtersOf(target)).length,
		addresses: target.addresses.length,
		settings: [...target.settings.keys()].sort(),
	});
	assert.deepEqual(await held(store), await held(clean));
	assert.ok(
		(await held(clean)).filters > 0,
		"the file carries filters to land",
	);
});

test("the configuration row is created when the database holds none, and named from the file", async () => {
	const document = await exportSource();
	const store = emptyStore();

	await apply(store, document);

	const created = await store.sql.accountConfig.get(TARGET_CONFIG_ID);
	assert.equal(created.name, "Matthijs");
	assert.equal(created.userId, TARGET_CONFIG_ID);
	assert.equal(
		store.settings.get("DefaultComposerFormat")?.value.value,
		"markdown",
	);
	assert.deepEqual(store.settings.get("PinnedFolders")?.value.value, [
		"INBOX",
		"INBOX.Facturen",
	]);
	assert.equal(
		store.settings.get(`AccountSignatureHtml#${PASSWORD_ACCOUNT_ID}`)?.value
			.value,
		"<p>Matthijs</p>",
	);
});

test("the day from which an account reads comes in, and a file without it changes nothing", async () => {
	const document = await exportSource();
	const [account, ...others] = document.accounts;
	assert.ok(account);
	const withDay = (syncFrom: string) => ({
		...document,
		accounts: [{ ...account, syncFrom }, ...others],
	});
	const store = emptyStore();
	const day = () =>
		store.settings.get(`AccountSyncMonths#${account.accountId}`)?.value.value;

	await apply(store, withDay("2025-12-28T00:00:00+01:00"));
	await apply(store, document, "merge");
	assert.equal(day(), "2025-12-28T00:00:00+01:00");
	await apply(store, withDay(""), "merge");
	assert.equal(day(), "");
	assert.deepEqual(store.readAgain, [
		[account.accountId, "News"],
		[account.accountId, "NewestDown"],
	]);
});

test("a second import of the same file over the same configuration changes nothing new", async () => {
	const document = await exportSource();
	const store = emptyStore();

	await apply(store, document);
	const accounts = (await accountsOf(store)).length;
	const labels = store.labels.length;
	const filters = (await filtersOf(store)).length;

	const report = reportOf(await apply(store, document, "merge"));

	assert.equal((await accountsOf(store)).length, accounts);
	assert.equal(store.labels.length, labels);
	assert.equal((await filtersOf(store)).length, filters);
	assert.equal(
		report.items.every((item) => item.verdict === "updated"),
		true,
	);
});

test("a binder run on a configuration with no import does nothing", async () => {
	const store = emptyStore();
	const result = await bindImportedFolders(
		binderOf(store),
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);
	assert.deepEqual(result, {
		bound: 0,
		dropped: 0,
		created: 0,
		disabled: 0,
		stillPending: 0,
	});
	assert.equal(pendingImportOf([]), undefined);
});

test("a filter deleted before its folder is discovered drops its reference instead of failing the bind", async () => {
	const document = await exportSource(sourceWithLegacyFlagsFixture());
	const store = emptyStore();
	await apply(store, document);

	const invoices = await invoicesOf(store);
	await store.sql.filter.delete(TARGET_CONFIG_ID, invoices.filterId);

	discover(store, PASSWORD_ACCOUNT_ID, [
		"INBOX",
		"INBOX.Sent",
		"INBOX.Facturen",
		"INBOX.Lists.dev-null",
	]);
	discover(store, OAUTH_ACCOUNT_ID, ["INBOX"]);
	const binder = binderOf(store);

	const first = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);
	await bindImportedFolders(binder, TARGET_CONFIG_ID, OAUTH_ACCOUNT_ID);

	assert.equal(first.dropped, 1);
	assert.equal(
		(await importsOf(store))[0].unresolvedRefs.some(
			(ref) => ref.target === invoices.filterId,
		),
		false,
	);
	assert.equal((await importsOf(store))[0].state, "Complete");

	const again = await bindImportedFolders(
		binder,
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);
	assert.deepEqual(again, {
		bound: 0,
		dropped: 0,
		created: 0,
		disabled: 0,
		stillPending: 0,
	});
});

test("a deleted filter's reference is dropped even when its folder never appears", async () => {
	const document = await exportSource(sourceWithLegacyFlagsFixture());
	const store = emptyStore();
	await apply(store, document);

	const invoices = await invoicesOf(store);
	await store.sql.filter.delete(TARGET_CONFIG_ID, invoices.filterId);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX"]);
	const result = await bindImportedFolders(
		binderOf(store),
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	assert.equal(result.dropped, 1);
	assert.equal(
		(await importsOf(store))[0].unresolvedRefs.some(
			(ref) => ref.target === invoices.filterId,
		),
		false,
	);
	assert.equal(
		(await pendingFoldersOf(store)).includes("INBOX.Facturen"),
		false,
	);
});

/** Run a discovery that reads the filters and imports, and `between` before it writes. */
const discoverAround = async (
	store: Store,
	between: () => Promise<unknown>,
): Promise<void> => {
	const binder = binderOf(store);
	const { filter } = binder.repositories;
	await bindImportedFolders(
		{
			...binder,
			repositories: {
				...binder.repositories,
				filter: {
					...filter,
					listByAccountConfig: async (id) => {
						const read = await filter.listByAccountConfig(id);
						await between();
						return read;
					},
				},
			},
		},
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);
};

/** The source file with its moving filter pointed elsewhere, or nowhere. */
const movingTo = async (folderPath: string | null) => {
	const document = await exportSource();
	return {
		...document,
		filters: document.filters.map((filter) =>
			filter.actionFolder === null
				? filter
				: {
						...filter,
						actionFolder:
							folderPath === null
								? null
								: { ...filter.actionFolder, folderPath },
					},
		),
	};
};

test("a discovery that read a folder choice a merge then removed does not bring it back", async () => {
	const store = emptyStore();
	await apply(store, await exportSource());
	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Facturen"]);

	await discoverAround(store, async () =>
		apply(store, await movingTo(null), "merge"),
	);

	const invoices = await invoicesOf(store);
	assert.equal(invoices.actionMailboxId, "None");
	assert.equal(invoices.state, "Active");
	assert.deepEqual(await awaitedFoldersOf(store, invoices.filterId), []);
});

test("a discovery that read an older folder choice leaves the newer one waiting", async () => {
	const store = emptyStore();
	await apply(store, await exportSource());
	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Facturen"]);

	await discoverAround(store, async () =>
		apply(store, await movingTo("INBOX.Later"), "merge"),
	);

	const waiting = await invoicesOf(store);
	assert.equal(waiting.actionMailboxId, "None");
	assert.equal(waiting.disabledReason, "AwaitingFolder");
	assert.deepEqual(await awaitedFoldersOf(store, waiting.filterId), [
		"INBOX.Later",
	]);

	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX.Later"]);
	await bindImportedFolders(
		binderOf(store),
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	const later = store.mailboxes.find(
		(mailbox) => mailbox.fullPath === "INBOX.Later",
	);
	assert.equal((await invoicesOf(store)).actionMailboxId, later?.mailboxId);
});

test("a filter the user turned off while a discovery ran gets its folder and stays off", async () => {
	const store = emptyStore();
	await apply(store, await exportSource());
	const { filterId } = await invoicesOf(store);
	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Facturen"]);
	const off = { state: "Disabled", disabledReason: "UserDisabled" } as const;

	await discoverAround(store, () =>
		store.sql.filter.update(TARGET_CONFIG_ID, filterId, off),
	);
	assert.deepEqual(await awaitedFoldersOf(store, filterId), ["INBOX.Facturen"]);
	await bindImportedFolders(
		binderOf(store),
		TARGET_CONFIG_ID,
		PASSWORD_ACCOUNT_ID,
	);

	const { state, disabledReason, actionMailboxId } = await invoicesOf(store);
	assert.deepEqual({ state, disabledReason }, off);
	assert.notEqual(actionMailboxId, "None");
	assert.deepEqual(await awaitedFoldersOf(store, filterId), []);
});

test("a filter that changes before every write stops the merge and is named", async () => {
	const store = emptyStore();
	const file = await exportSource();
	await apply(store, file);
	const { filterId, name, priority } = await invoicesOf(store);
	const changes = [
		{ state: "Active", disabledReason: "None" },
		{ state: "Disabled", disabledReason: "UserDisabled" },
	] as const;
	const deps = depsOf(store, TARGET_CONFIG_ID);
	const { filter } = deps.repositories;
	let writes = 0;
	let last: FilterItem | undefined;
	const outcome = await importConfig(
		{
			...deps,
			repositories: {
				...deps.repositories,
				filter: {
					...filter,
					updateUnchanged: async (...args) => {
						const change = changes[writes++];
						assert.ok(change, "a third write");
						last = await store.sql.filter.update(
							TARGET_CONFIG_ID,
							filterId,
							change,
						);
						return filter.updateUnchanged(...args);
					},
				},
			},
		},
		{
			accountConfigId: TARGET_CONFIG_ID,
			document: {
				...file,
				filters: file.filters
					.filter((entry) => entry.name === name)
					.map((entry) => ({ ...entry, priority: priority + 7 })),
			},
			mode: "apply",
			onExisting: "merge",
		},
	);

	const [error] = reportOf(outcome).errors;
	assert.equal(error?.code, "import_write_failed");
	assert.ok(error?.message.includes(`"${name}"`));
	assert.equal(writes, 2);
	assert.equal(last?.disabledReason, "UserDisabled");
	assert.deepEqual(await invoicesOf(store), last);
});

/** Merge a version 3 file, and run `between` right before it writes a filter. */
const mergeOlderAround = async (
	store: Store,
	file: Awaited<ReturnType<typeof exportSource>>,
	between: () => Promise<unknown>,
) => {
	const deps = depsOf(store, TARGET_CONFIG_ID);
	const { filter } = deps.repositories;
	let ran = false;
	const outcome = await importConfig(
		{
			...deps,
			repositories: {
				...deps.repositories,
				filter: {
					...filter,
					updateUnchanged: async (...args) => {
						if (!ran) {
							ran = true;
							await between();
						}
						return filter.updateUnchanged(...args);
					},
				},
			},
		},
		{
			accountConfigId: TARGET_CONFIG_ID,
			document: {
				...file,
				schemaVersion: 3,
				accounts: file.accounts.map(
					({ credentials: { required }, syncedServices, ...rest }) => ({
						...rest,
						authType: required === "oauth" ? "oauthMicrosoft" : "password",
						credentials: { required },
					}),
				),
				filters: file.filters.map(({ status, ...rest }) => rest),
			},
			mode: "apply",
			onExisting: "merge",
		},
	);
	assert.equal(reportOf(outcome).applied, true);
};

for (const folderPath of ["INBOX.Facturen", "INBOX.Later"]) {
	test(`a filter the user turns off while an older file moves it to ${folderPath} stays off`, async () => {
		const store = emptyStore();
		await apply(store, await exportSource());
		discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Facturen"]);
		await bindImportedFolders(
			binderOf(store),
			TARGET_CONFIG_ID,
			PASSWORD_ACCOUNT_ID,
		);
		const { filterId, state: before } = await invoicesOf(store);
		assert.equal(before, "Active");
		const off = { state: "Disabled", disabledReason: "UserDisabled" } as const;

		const file = await movingTo(folderPath);
		await mergeOlderAround(
			store,
			{
				...file,
				filters: file.filters.map((filter) => ({ ...filter, priority: 7 })),
			},
			() => store.sql.filter.update(TARGET_CONFIG_ID, filterId, off),
		);

		const { state, disabledReason, priority } = await invoicesOf(store);
		assert.deepEqual(
			{ state, disabledReason, priority },
			{ ...off, priority: 7 },
		);
	});
}

test("a filter whose folder arrives while an older file moves it elsewhere waits for the new folder", async () => {
	const store = emptyStore();
	await apply(store, await exportSource());
	discover(store, PASSWORD_ACCOUNT_ID, ["INBOX", "INBOX.Facturen"]);

	await mergeOlderAround(store, await movingTo("INBOX.Later"), () =>
		bindImportedFolders(binderOf(store), TARGET_CONFIG_ID, PASSWORD_ACCOUNT_ID),
	);

	const { filterId, state, disabledReason, actionMailboxId } =
		await invoicesOf(store);
	assert.deepEqual(
		{ state, disabledReason, actionMailboxId },
		{
			state: "Disabled",
			disabledReason: "AwaitingFolder",
			actionMailboxId: "None",
		},
	);
	assert.deepEqual(await awaitedFoldersOf(store, filterId), ["INBOX.Later"]);
});

test("a merge that stops part-way leaves the filters it did not reach waiting for their folders", async () => {
	const waitingFor = async (folderPaths: readonly (string | null)[]) => {
		const document = await exportSource();
		const [first, second] = document.filters;
		return {
			...document,
			filters: [first, second].map((filter, at) => ({
				...filter,
				actionFolder: folderPaths[at]
					? { accountId: PASSWORD_ACCOUNT_ID, folderPath: folderPaths[at] }
					: null,
			})),
		};
	};
	const store = emptyStore();
	await apply(store, await waitingFor(["INBOX.One", "INBOX.Two"]));
	const file = await waitingFor([null, null]);

	store.failOn = `filter ${file.filters[1]?.name}`;
	const report = reportOf(await apply(store, file, "merge"));

	assert.equal(report.errors[0]?.code, "import_write_failed");
	const byName = new Map(
		(await filtersOf(store)).map((filter) => [filter.name, filter.filterId]),
	);
	const awaited = await Promise.all(
		file.filters.map((filter) =>
			awaitedFoldersOf(store, byName.get(filter.name) ?? ""),
		),
	);
	assert.deepEqual(awaited, [[], ["INBOX.Two"]]);
});

test("an account from a file keeps no calendar that its provider doesn't have", async () => {
	const store = emptyStore();
	const file = await exportSource();

	await apply(store, {
		...file,
		accounts: file.accounts.map((account) => ({
			...account,
			syncedServices: ["Mail", "Calendar"],
		})),
	});

	const imported = (await accountsOf(store)).find(
		({ provider }) => provider === "microsoft",
	);
	assert.deepEqual(imported?.syncedServices, ["Mail"]);
});
