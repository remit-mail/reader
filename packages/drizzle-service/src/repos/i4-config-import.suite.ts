import assert from "node:assert";
import { after, before, describe, test } from "node:test";
import {
	type CreateAccountInput,
	filterRuleFromClauses,
} from "@remit/data-ports";
import { ImportTakenOverError } from "@remit/data-ports/errors";
import {
	ConfigImportRefKind,
	ConfigImportState,
	ConnectionState,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
} from "@remit/domain-enums";
import { randomId } from "../id.js";
import type { OpenTestStores } from "../test-stores.js";
import { FilterRepo } from "./filter.js";
import { AccountRepo } from "./i4-account.js";
import { ConfigImportRepo } from "./i4-config-import.js";
import { LabelRepo } from "./label.js";

const RULE = filterRuleFromClauses({
	matchOperator: FilterMatchOperator.And,
	literalClauses: [{ field: FilterClauseField.Subject, value: "booking" }],
});

export const configImportRepoSuite = (open: OpenTestStores): void => {
	describe("ConfigImportRepo", () => {
		let close: () => Promise<void>;
		let imports: ConfigImportRepo;
		let labels: LabelRepo;
		let filters: FilterRepo;
		let accounts: AccountRepo;

		before(async () => {
			const opened = await open();
			close = opened.close;
			const { db, batch } = opened.stores.app;
			imports = new ConfigImportRepo(db, batch);
			labels = new LabelRepo(db);
			filters = new FilterRepo(db, batch);
			accounts = new AccountRepo(db, { listAllByAccount: async () => [] });
		});

		after(() => close());

		const start = (accountConfigId: string) =>
			imports.start({ accountConfigId, schemaVersion: 4, document: {} });

		const started = async (accountConfigId: string): Promise<string> => {
			const run = await start(accountConfigId);
			assert.ok(run);
			return run.importId;
		};

		const labelIn = (accountConfigId: string, importId?: string) =>
			labels.create({ accountConfigId, name: "Work" }, importId);

		const filterIn = (accountConfigId: string, importId: string) =>
			filters.create(
				{
					accountConfigId,
					name: "Bookings",
					scope: FilterScope.Standing,
					rule: RULE,
				},
				{ importId, accountId: "acc", folderPath: "Bookings" },
				importId,
			);

		const accountInput = (accountConfigId: string): CreateAccountInput => ({
			accountId: randomId(),
			accountConfigId,
			username: "person@example.com",
			email: "person@example.com",
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: false,
			connectionState: ConnectionState.CredentialsMissing,
		});

		test("lets one of two imports started at once run", async () => {
			const accountConfigId = randomId();
			const runs = await Promise.all([
				start(accountConfigId),
				start(accountConfigId),
			]);
			assert.equal(runs.filter((run) => run !== null).length, 1);
			assert.ok(await start(randomId()), "another configuration is free");
		});

		test("refuses every other import for as long as the running one writes", async () => {
			const accountConfigId = randomId();
			const running = await started(accountConfigId);
			for (let attempt = 0; attempt < 3; attempt++) {
				assert.equal(await start(accountConfigId), null);
				await imports.keepRunning(running);
			}
			await imports.end(running, []);
			assert.ok(await start(accountConfigId));
		});

		test("frees the configuration when an import is discarded", async () => {
			const accountConfigId = randomId();
			await imports.discard(await started(accountConfigId));
			assert.deepEqual(await imports.listByAccountConfig(accountConfigId), []);
			assert.ok(await start(accountConfigId));
		});

		test("lets the second try take over from an import that was cut off", async () => {
			const accountConfigId = randomId();
			const cutOff = await started(accountConfigId);
			await filterIn(accountConfigId, cutOff);

			assert.equal(await start(accountConfigId), null);
			const next = await started(accountConfigId);

			assert.equal(await start(accountConfigId), null);
			await imports.keepRunning(next);
			assert.equal((await imports.get(cutOff)).completedAt, 0);
		});

		test("keeps what a running import waits for where every server reads it", async () => {
			const accountConfigId = randomId();
			const awaited = async () => {
				const [row] = await imports.listPendingRefs(accountConfigId);
				return row?.unresolvedRefs.map((ref) => ref.folderPath);
			};
			await filterIn(accountConfigId, await started(accountConfigId));
			assert.deepEqual(await awaited(), ["Bookings"]);
			assert.equal(await start(accountConfigId), null);
			assert.deepEqual(await awaited(), ["Bookings"]);
			await started(accountConfigId);
			assert.deepEqual(await awaited(), ["Bookings"]);
		});

		test("creates nothing more for an import that was taken over", async () => {
			const accountConfigId = randomId();
			const late = await started(accountConfigId);
			await start(accountConfigId);
			const next = await started(accountConfigId);

			await assert.rejects(imports.keepRunning(late), ImportTakenOverError);
			await assert.rejects(
				labelIn(accountConfigId, late),
				ImportTakenOverError,
			);
			await assert.rejects(
				filterIn(accountConfigId, late),
				ImportTakenOverError,
			);
			await assert.rejects(
				accounts.create(accountInput(accountConfigId), late),
				ImportTakenOverError,
			);
			await imports.end(late, []);

			assert.deepEqual(await labels.listByAccountConfig(accountConfigId), []);
			assert.deepEqual(await filters.listByAccountConfig(accountConfigId), []);
			assert.deepEqual(
				await accounts.listAllByAccountConfig(accountConfigId),
				[],
			);
			assert.deepEqual((await imports.get(late)).unresolvedRefs, []);
			await imports.keepRunning(next);
		});

		test("creates the same row for a running import as without one", async () => {
			const accountConfigId = randomId();
			const importId = await started(accountConfigId);
			const input = accountInput(accountConfigId);
			const plain = await accounts.create({ ...input, accountId: randomId() });
			const imported = await accounts.create(input, importId);
			assert.deepEqual(
				{ ...imported, createdAt: 0, updatedAt: 0 },
				{ ...plain, accountId: input.accountId, createdAt: 0, updatedAt: 0 },
			);

			const label = await labelIn(accountConfigId, importId);
			assert.deepEqual(await labels.get(accountConfigId, label.labelId), label);
			const filter = await filterIn(accountConfigId, importId);
			assert.deepEqual(filter.rule, RULE);
			assert.equal(filter.stop, false);
		});

		test("ends Pending while a folder it named is not there", async () => {
			const importId = await started(randomId());
			await imports.end(importId, [
				{
					kind: ConfigImportRefKind.FolderRole,
					accountId: "acc",
					folderPath: "Sent",
					target: "Sent",
					mailboxId: "None",
				},
			]);
			const ended = await imports.get(importId);
			assert.equal(ended.state, ConfigImportState.Pending);
			assert.equal(ended.unresolvedRefs.length, 1);
		});
	});
};
