import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	exportConfigFor,
	importConfigFor,
} from "@remit/backend/config-operations";
import type { FilterItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { ConfigImportRefKind } from "@remit/domain-enums";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { MailboxManagementEvent } from "../events.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { processMailboxManagement } from "./mailbox-management.js";
import { syncMailboxes } from "./sync-mailboxes.js";

let store: Awaited<ReturnType<typeof openStore>>;
let worlds = 0;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const USER_DISABLED = { state: "Disabled", disabledReason: "UserDisabled" };
const ACTIVE = { state: "Active" };

const exported = async (w: World) =>
	(
		await exportConfigFor(w.client, w.account.accountConfigId, {
			app: "reader",
			version: "0.1.0",
			exportedAt: "2026-10-26T09:00:00+01:00",
			instance: "reader.example",
		})
	).document;

const merge = async (w: World, document: unknown): Promise<void> => {
	const report = await importConfigFor(w.client, w.account.accountConfigId, {
		mode: "apply",
		onExisting: "merge",
		document: document as Record<string, never>,
	});
	assert.deepEqual(report.errors, []);
};

const filterOf = async (w: World): Promise<FilterItem> => {
	const [filter] = await w.client.filter.listByAccountConfig(
		w.account.accountConfigId,
	);
	assert.ok(filter);
	return filter;
};

/** An account whose one filter came from a file and names a folder it lacks. */
const importedFilter = async (status: unknown): Promise<World> => {
	const w = await store.world(deriveAccountConfigId(`import-${++worlds}`));
	await w.folder("INBOX");
	await w.client.filter.create({
		accountConfigId: w.account.accountConfigId,
		name: "Invoices",
		scope: "Standing",
		rule: { version: 1, test: { test: "hasWords", words: ["invoice"] } },
	});
	const document = await exported(w);
	await merge(w, {
		...document,
		filters: document.filters.map((filter) => ({
			...filter,
			status,
			actionFolder: {
				accountId: w.account.accountId,
				folderPath: "Invoices",
			},
		})),
	});
	return w;
};

const discover = (w: World): Promise<void> =>
	syncMailboxes(
		{
			type: "SYNC_MAILBOXES",
			eventId: "mailbox-discovery",
			timestamp: Date.now(),
			accountId: w.account.accountId,
			explicitRequest: true,
		},
		w.ctx(),
	);

const creates = (w: World): MailboxManagementEvent[] =>
	w
		.queued()
		.filter(
			(body) => body.type === "MAILBOX_CREATE" && body.path === "Invoices",
		) as unknown as MailboxManagementEvent[];

const runCreate = async (w: World, receiveCount = 1): Promise<void> => {
	const [event] = creates(w);
	assert.ok(event);
	await processMailboxManagement(event, w.ctx(), receiveCount);
};

const folderIdOf = async (w: World, path: string): Promise<string> => {
	const folder = await w.client.mailbox.findByPath(w.account.accountId, path);
	assert.ok(folder);
	return folder.mailboxId;
};

describe("a filter imported before its folder exists", () => {
	for (const [status, disabledReason] of [
		[USER_DISABLED, "UserDisabled"],
		[{ state: "Expired" }, "None"],
	] as const) {
		it(`stays ${status.state} when the folder arrives`, async () => {
			const w = await importedFilter(status);

			await discover(w);
			await runCreate(w);
			await discover(w);

			const filter = await filterOf(w);
			assert.equal(filter.actionMailboxId, await folderIdOf(w, "Invoices"));
			assert.equal(filter.state, status.state);
			assert.equal(filter.disabledReason, disabledReason);
		});

		it(`stays ${status.state} when the server refuses the folder`, async () => {
			const w = await importedFilter(status);

			await discover(w);
			w.imap.failNext.CREATE = imapError("NOPERM", "Permission denied");
			await runCreate(w);
			await discover(w);

			const filter = await filterOf(w);
			assert.equal(filter.state, status.state);
			assert.equal(filter.disabledReason, disabledReason);
			assert.deepEqual(
				await w.client.configImport.listPendingRefs(w.account.accountConfigId),
				[],
			);
		});
	}

	it("turns off with FolderCreateFailed when it was on and the server refuses the folder", async () => {
		const w = await importedFilter(ACTIVE);

		await discover(w);
		w.imap.failNext.CREATE = imapError("NOPERM", "Permission denied");
		await runCreate(w);
		await discover(w);

		const filter = await filterOf(w);
		assert.equal(filter.state, "Disabled");
		assert.equal(filter.disabledReason, "FolderCreateFailed");
	});

	it("turns on when a retry creates the folder, after a sync ran in between", async () => {
		const w = await importedFilter(ACTIVE);
		await discover(w);
		w.imap.failNext.CREATE = new Error("Connection reset");
		await assert.rejects(runCreate(w, 1), /Connection reset/);

		await discover(w);
		assert.equal((await filterOf(w)).disabledReason, "AwaitingFolder");

		await runCreate(w, 2);
		await discover(w);

		const filter = await filterOf(w);
		assert.equal(filter.state, "Active");
		assert.equal(filter.disabledReason, "None");
		assert.equal(filter.actionMailboxId, await folderIdOf(w, "Invoices"));
	});

	it("turns off with FolderCreateFailed when the create runs out of attempts", async () => {
		const w = await importedFilter(ACTIVE);
		await discover(w);
		w.imap.failNext.CREATE = new Error("Connection reset");
		await assert.rejects(runCreate(w, 3), /Connection reset/);

		await discover(w);

		const filter = await filterOf(w);
		assert.equal(filter.state, "Disabled");
		assert.equal(filter.disabledReason, "FolderCreateFailed");
	});

	it("waits one more sync when a delete of its folder fails before that folder was identified", async (t) => {
		const w = await importedFilter(ACTIVE);
		await discover(w);
		w.imap.addFolder("Invoices", { uidValidity: 7 });
		w.imap.failNext.CREATE = imapError("ALREADYEXISTS", "Mailbox exists");
		await runCreate(w);
		const folderId = await folderIdOf(w, "Invoices");
		await w.client.mailboxQueue.deleteMailbox(folderId, w.account.accountId);
		const failDelete = async (): Promise<void> => {
			const event = w.queued().find((body) => body.type === "MAILBOX_DELETE");
			assert.ok(event);
			await processMailboxManagement(
				event as unknown as MailboxManagementEvent,
				w.ctx(),
				1,
			);
			const { syncStatus, uidValidity } = await w.client.mailbox.get(
				w.account.accountId,
				folderId,
			);
			assert.deepEqual(
				{ syncStatus, uidValidity },
				{ syncStatus: "failed", uidValidity: 0 },
			);
		};

		// The binder's first read, so the sync has already read the server.
		const { configImport } = w.client;
		const listImports = configImport.listByAccountConfig.bind(configImport);
		t.mock.method(
			configImport,
			"listByAccountConfig",
			async (accountConfigId: string) => {
				await failDelete();
				return listImports(accountConfigId);
			},
			{ times: 1 },
		);
		await discover(w);

		const waiting = await filterOf(w);
		assert.equal(waiting.state, "Disabled");
		assert.equal(waiting.disabledReason, "AwaitingFolder");

		await discover(w);

		const bound = await filterOf(w);
		assert.equal(bound.state, "Active");
		assert.equal(bound.disabledReason, "None");
		assert.equal(bound.actionMailboxId, folderId);
	});

	it("turns on once, when its own export is merged back while the folder is being created", async () => {
		const w = await importedFilter(ACTIVE);
		await discover(w);

		await merge(w, await exported(w));
		await discover(w);
		assert.equal((await filterOf(w)).disabledReason, "AwaitingFolder");
		assert.equal((await filterOf(w)).actionMailboxId, "None");

		await runCreate(w);
		await discover(w);

		const filter = await filterOf(w);
		assert.equal(filter.state, "Active");
		assert.equal(filter.actionMailboxId, await folderIdOf(w, "Invoices"));
		assert.equal(creates(w).length, 1);
	});

	it("moves into the folder the newest import names when two still wait", async (t) => {
		const w = await importedFilter(ACTIVE);
		await w.folder("Invoices");
		await w.folder("Receipts");
		const [older] = await w.client.configImport.listByAccountConfig(
			w.account.accountConfigId,
		);
		assert.ok(older);
		t.mock.timers.enable({ apis: ["Date"], now: older.createdAt + 1000 });
		await w.client.configImport.create({
			accountConfigId: older.accountConfigId,
			schemaVersion: older.schemaVersion,
			document: older.document,
			unresolvedRefs: older.unresolvedRefs
				.filter((ref) => ref.kind === ConfigImportRefKind.FilterAction)
				.map((ref) => ({ ...ref, folderPath: "Receipts" })),
		});
		t.mock.timers.reset();

		await discover(w);

		assert.equal(
			(await filterOf(w)).actionMailboxId,
			await folderIdOf(w, "Receipts"),
		);
	});
});
