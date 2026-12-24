import assert from "node:assert/strict";
import { test } from "node:test";
import {
	CanonicalMailboxRole,
	LabelColor,
	MessageCategory,
} from "@remit/domain-enums";
import {
	AccountSchema,
	AddressFlagsEntrySchema,
	FilterSchema,
	FilterStatusSchema,
	FolderOverrideSchema,
	LabelSchema,
	MessageDecisionsSchema,
	ReaderConfigDocumentSchema,
} from "./document.js";
import { readGoldenConfigDocument } from "./fixtures.js";
import { readConfigDocument } from "./read.js";

const goldenAccount = () =>
	structuredClone(
		readConfigDocument(readGoldenConfigDocument()).accounts[0],
	) as unknown as Record<string, unknown>;

test("the account schema is strict at every level it defines", () => {
	for (const mutate of [
		(account: Record<string, unknown>) => {
			account.legacyField = 1;
		},
		(account: Record<string, unknown>) => {
			(account.imap as Record<string, unknown>).compress = true;
		},
		(account: Record<string, unknown>) => {
			(account.signature as Record<string, unknown>).markdown = "";
		},
	]) {
		const account = goldenAccount();
		mutate(account);

		assert.equal(AccountSchema.safeParse(account).success, false);
	}
});

test("an account declares which credential it needs, and never more", () => {
	const accepts = (credentials: unknown) =>
		AccountSchema.safeParse({ ...goldenAccount(), credentials }).success;
	const person = { provider: "example", providerAccountId: "person-1" };
	const nobody = { provider: "", providerAccountId: "" };

	assert.equal(accepts({ required: "password", ...nobody }), true);
	assert.equal(accepts({ required: "password", ...person }), true);
	assert.equal(accepts({ required: "oauth", ...person }), true);
	assert.equal(accepts({ required: "oauth", ...nobody }), false);
	assert.equal(accepts({ required: "certificate", ...person }), false);
	assert.equal(accepts({ required: "oauth", ...person, scopes: [] }), false);
});

test("only an account that signs in with a provider can go without a mail server", () => {
	const account = goldenAccount();
	account.imap = { ...(account.imap as object), host: "" };
	assert.equal(AccountSchema.safeParse(account).success, false);

	account.credentials = {
		required: "oauth",
		provider: "example",
		providerAccountId: "",
	};
	assert.equal(AccountSchema.safeParse(account).success, true);
});

test("enum values come from the domain, so a stale spelling is rejected", () => {
	const account = goldenAccount();
	account.syncedServices = ["Contacts"];
	assert.equal(AccountSchema.safeParse(account).success, false);

	assert.equal(
		LabelSchema.safeParse({ name: "x", color: "Chartreuse" }).success,
		false,
	);
	assert.equal(
		LabelSchema.safeParse({ name: "x", color: LabelColor.Teal }).success,
		true,
	);
});

test("folder roles and overrides travel by IMAP path", () => {
	const account = goldenAccount();
	account.folderRoles = [
		{ role: CanonicalMailboxRole.Archive, mailboxId: "not-a-path" },
	];

	assert.equal(AccountSchema.safeParse(account).success, false);

	assert.equal(
		FolderOverrideSchema.safeParse({
			folderPath: "INBOX.Lists",
			displayName: "",
			muted: null,
		}).success,
		true,
	);
});

test("a filter names its label by name and its folder by account and path", () => {
	const filter = {
		name: "keep",
		scope: "Standing",
		expiresAt: null,
		status: { state: "Disabled", disabledReason: "UserDisabled" },
		rule: {
			version: 1,
			test: {
				test: "header",
				match: "Is",
				header: "ListId",
				key: "x.example",
			},
		},
		priority: 0,
		stop: false,
		actionLabelName: "Facturen",
		actionFolder: {
			accountId: "6f4c2c309a2c4a7f9f9f1f2c3",
			folderPath: "INBOX.Facturen",
		},
	};

	assert.equal(FilterSchema.safeParse(filter).success, true);
	assert.equal(
		FilterSchema.safeParse({ ...filter, actionLabelId: "Facturen" }).success,
		false,
	);
	assert.equal(
		FilterSchema.safeParse({
			...filter,
			actionFolder: { mailboxId: "6f4c2c309a2c4a7f9f9f1f2c3" },
		}).success,
		false,
	);
});

test("a filter names a disabled reason exactly when it is Disabled", () => {
	const accepts = (status: unknown) =>
		FilterStatusSchema.safeParse(status).success;

	assert.equal(accepts({ state: "Active" }), true);
	assert.equal(accepts({ state: "Expired" }), true);
	assert.equal(
		accepts({ state: "Active", disabledReason: "UserDisabled" }),
		false,
	);
	assert.equal(accepts({ state: "Disabled" }), false);
	assert.equal(accepts({ state: "Disabled", disabledReason: "None" }), false);
});

test("an address flag keeps its whole payload", () => {
	const entry = {
		normalizedEmail: "post@bank.example",
		displayName: "Bank",
		flags: {
			blocked: {
				value: true,
				setAt: 1750000000000,
				setBy: "web-client",
				expiresAt: 1790000000000,
				reason: "phishing",
			},
			category: {
				value: MessageCategory.transactional,
				setAt: 1750000000000,
			},
		},
	};

	const parsed = AddressFlagsEntrySchema.parse(entry);

	assert.deepEqual(parsed, entry);
	assert.equal(
		AddressFlagsEntrySchema.safeParse({
			...entry,
			flags: { blocked: true },
		}).success,
		false,
	);
});

test("an unknown flag key is refused, so a flag is added deliberately", () => {
	assert.equal(
		AddressFlagsEntrySchema.safeParse({
			normalizedEmail: "a@b.example",
			displayName: "",
			flags: { shouted: { value: true, setAt: 1 } },
		}).success,
		false,
	);
});

test("the two derived flags have no place in the file", () => {
	for (const flag of ["wellknown", "junkOnly"]) {
		assert.equal(
			AddressFlagsEntrySchema.safeParse({
				normalizedEmail: "a@b.example",
				displayName: "",
				flags: { [flag]: { value: true, setAt: 1 } },
			}).success,
			false,
		);
	}
});

test("the reserved decisions slot is defined and empty", () => {
	assert.equal(MessageDecisionsSchema.safeParse([]).success, true);
	assert.equal(MessageDecisionsSchema.safeParse([{}]).success, false);
});

test("an id is the stored 25-character form, never the RFC 4122 spelling", () => {
	// Every id in this database is a UUID re-encoded base36 to 25 characters,
	// and `UUID` in the API contract means exactly that. A schema that took the
	// dashed spelling would refuse every id a real export produces, so the
	// dashed one has to fail here for the stored one to be the contract.
	const account = goldenAccount();
	account.accountId = "6f4c2c30-9a2c-4a7f-9f9f-1f2c3d4e5a6b";

	assert.equal(AccountSchema.safeParse(account).success, false);
	assert.equal(
		AccountSchema.safeParse({
			...goldenAccount(),
			accountId: "6f4c2c309a2c4a7f9f9f1f2c3",
		}).success,
		true,
	);
});

test("the composer format is a server setting, not a browser one", () => {
	// It lives in an AccountSetting row the server owns and a database drop
	// takes with it, so it rides `accountConfig`. Carrying it in the block the
	// server ignores would have the file record it and the import discard it.
	const source = readGoldenConfigDocument() as {
		accountConfig: Record<string, unknown>;
		clientPreferences: Record<string, unknown>;
	};

	assert.equal(source.accountConfig.defaultComposerFormat, "markdown");
	assert.equal(
		ReaderConfigDocumentSchema.safeParse({
			...source,
			clientPreferences: {
				...source.clientPreferences,
				defaultComposerFormat: "markdown",
			},
		}).success,
		false,
	);
});

test("the document schema refuses an unknown top-level section", () => {
	const source = readGoldenConfigDocument() as Record<string, unknown>;

	assert.equal(
		ReaderConfigDocumentSchema.safeParse({ ...source, signatures: [] }).success,
		false,
	);
});
