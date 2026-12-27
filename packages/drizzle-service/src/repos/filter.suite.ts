import assert from "node:assert";
import { after, before, describe, test } from "node:test";
import {
	type FilterRuleV1Item,
	filterClausesFromRule,
	filterRuleFromClauses,
} from "@remit/data-ports";
import {
	AccountService,
	ConfigImportRefKind,
	ConfigImportState,
	FilterClauseField,
	FilterDisabledReason,
	FilterMatchOperator,
	FilterScope,
	FilterState,
} from "@remit/domain-enums";
import { eq, sql } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { accountTable } from "../schema/i4-account-config.js";
import { configImportTable } from "../schema/i4-config-import.js";
import { filterTable } from "../schema.js";
import { savedAccountConfig } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import { FilterRepo } from "./filter.js";
import { ConfigImportRepo } from "./i4-config-import.js";

const CLAUSES = [{ field: FilterClauseField.Subject, value: "booking" }];
const RULE = filterRuleFromClauses({
	matchOperator: FilterMatchOperator.And,
	literalClauses: CLAUSES,
});

export const filterRepoSuite = (open: OpenTestStores): void => {
	describe("FilterRepo", () => {
		let close: () => Promise<void>;
		let repo: FilterRepo;
		let db: RepositoryDb;

		const storedRule = async (filterId: string) => {
			const [row] = await db
				.select({
					rule: filterTable.rule,
					literalClauses: filterTable.literalClauses,
				})
				.from(filterTable)
				.where(eq(filterTable.filterId, filterId));
			return row;
		};

		before(async () => {
			const opened = await open();
			close = opened.close;
			db = opened.stores.app.db;
			repo = new FilterRepo(db, opened.stores.app.batch);
		});

		after(async () => {
			await close();
		});

		test("create fills in every defaulted field, never leaving it absent", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "Booking confirmations",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			assert.equal(filter.state, FilterState.Active);
			assert.equal(filter.disabledReason, FilterDisabledReason.None);
			assert.equal(filter.priority, 0);
			assert.equal(filter.stop, false);
			assert.deepEqual(filter.rule, RULE);
			assert.equal(filter.actionLabelId, "None");
			assert.equal(filter.actionMailboxId, "None");
			assert.ok(
				filter.ruleChangedAt > 0,
				"ruleChangedAt should be set on create",
			);
			assert.ok(
				filter.actionChangedAt > 0,
				"actionChangedAt should be set on create",
			);
			assert.equal(filter.expiresAt, undefined);
			assert.equal(filter.ttl, undefined);
		});

		test("a disabled filter keeps its reason and drops out of the Active listing (#1103)", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "Invoices",
				scope: FilterScope.Standing,
				rule: RULE,
				state: FilterState.Disabled,
				disabledReason: FilterDisabledReason.AwaitingFolder,
			});

			assert.equal(filter.state, FilterState.Disabled);
			assert.equal(filter.disabledReason, FilterDisabledReason.AwaitingFolder);
			assert.deepEqual(
				await repo.listByAccountAndState(accountConfigId, FilterState.Active),
				[],
			);

			const enabled = await repo.update(accountConfigId, filter.filterId, {
				state: FilterState.Active,
				disabledReason: FilterDisabledReason.None,
			});
			assert.equal(enabled.disabledReason, FilterDisabledReason.None);
			assert.deepEqual(
				(
					await repo.listByAccountAndState(accountConfigId, FilterState.Active)
				).map((item) => item.filterId),
				[filter.filterId],
			);
		});

		test("a Temporary filter round-trips expiresAt and ttl", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const expiresAt = "2026-08-01T00:00:00+02:00";
			const ttl = Math.floor(new Date(expiresAt).getTime() / 1000);

			const filter = await repo.create({
				accountConfigId,
				name: "Until my trip",
				scope: FilterScope.Temporary,
				rule: RULE,
				expiresAt,
				ttl,
			});

			assert.equal(filter.scope, FilterScope.Temporary);
			assert.equal(filter.expiresAt, expiresAt);
			assert.equal(filter.ttl, ttl);
		});

		test("create round-trips literal clauses", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const literalClauses = [
				{ field: "From", value: "billing@example.com" },
				{ field: "Subject", value: "invoice" },
			] as const;

			const filter = await repo.create({
				accountConfigId,
				name: "Invoices",
				scope: FilterScope.Standing,
				rule: filterRuleFromClauses({
					matchOperator: FilterMatchOperator.And,
					literalClauses: [...literalClauses],
				}),
			});

			assert.deepEqual(
				filterClausesFromRule(filter.rule).literalClauses,
				literalClauses,
			);
		});

		test("a version 0 row reads as version 1 and stays version 0 (#1621)", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filterId = randomId();
			const literalClauses = [
				{ field: FilterClauseField.From, value: "billing@example.com" },
				{ field: FilterClauseField.FromDomain, value: "example.com" },
			];
			await db.insert(filterTable).values({
				filterId,
				accountConfigId,
				name: "Billing",
				scope: FilterScope.Standing,
				matchOperator: FilterMatchOperator.Or,
				literalClauses,
				ruleChangedAt: 0,
				actionChangedAt: 0,
				createdAt: 0,
				updatedAt: 0,
			});

			const filter = await repo.get(accountConfigId, filterId);

			assert.deepEqual(
				filter.rule,
				filterRuleFromClauses({
					matchOperator: FilterMatchOperator.Or,
					literalClauses,
				}),
			);
			assert.deepEqual(await storedRule(filterId), {
				rule: { version: 0 },
				literalClauses,
			});
		});

		test("a nested rule round-trips", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const rule: FilterRuleV1Item = {
				version: 1,
				test: {
					test: "allof",
					tests: [
						{
							test: "not",
							operand: {
								test: "header",
								match: "Contains",
								header: "Subject",
								key: "digest",
							},
						},
						{
							test: "anyof",
							tests: [
								{
									test: "address",
									match: "Is",
									part: "Domain",
									key: "example.com",
								},
								{ test: "hasWords", words: ["invoice"] },
							],
						},
					],
				},
			};
			const filter = await repo.create({
				accountConfigId,
				name: "Nested",
				scope: FilterScope.Standing,
				rule,
				priority: 3,
				stop: true,
			});

			const read = await repo.get(accountConfigId, filter.filterId);
			assert.deepEqual(read.rule, rule);
			assert.equal(read.priority, 3);
			assert.equal(read.stop, true);
		});

		test("create and a rule update store version 1 with empty clauses (#1621)", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "Booking confirmations",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			assert.deepEqual(filter.rule, RULE);
			assert.deepEqual(await storedRule(filter.filterId), {
				rule: RULE,
				literalClauses: [],
			});

			const literalClauses = [
				{ field: FilterClauseField.ListId, value: "news.example.com" },
				{ field: FilterClauseField.HasWords, value: "weekly digest" },
			];
			const updated = await repo.update(accountConfigId, filter.filterId, {
				rule: filterRuleFromClauses({
					matchOperator: FilterMatchOperator.Or,
					literalClauses,
				}),
			});

			const rule = filterRuleFromClauses({
				matchOperator: FilterMatchOperator.Or,
				literalClauses,
			});
			assert.deepEqual(updated.rule, rule);
			assert.deepEqual(await storedRule(filter.filterId), {
				rule,
				literalClauses: [],
			});
		});

		test("get throws NotFoundError for a missing filter", async () => {
			await assert.rejects(repo.get(randomId(), randomId()), NotFoundError);
		});

		test("update does not bump ruleChangedAt on a cosmetic rename", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "Newsletter admin",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			const renamed = await repo.update(accountConfigId, filter.filterId, {
				name: "Newsletter admin (renamed)",
			});

			assert.equal(renamed.name, "Newsletter admin (renamed)");
			assert.equal(
				renamed.ruleChangedAt,
				filter.ruleChangedAt,
				"a name-only edit must not move ruleChangedAt (RFC 034 Decision 3.2)",
			);
			assert.equal(
				renamed.actionChangedAt,
				filter.actionChangedAt,
				"a name-only edit must not move actionChangedAt either",
			);
		});

		test("update bumps both ruleChangedAt and actionChangedAt when the action changes", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "Move to archive",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			await new Promise((resolve) => setTimeout(resolve, 1100));

			const updated = await repo.update(accountConfigId, filter.filterId, {
				actionMailboxId: randomId(),
			});

			assert.ok(
				updated.ruleChangedAt > filter.ruleChangedAt,
				"an action edit must move ruleChangedAt forward",
			);
			assert.ok(
				updated.actionChangedAt > filter.actionChangedAt,
				"an action edit must move actionChangedAt forward too — it is what a matching message's exclusive move goes by",
			);
		});

		test("update bumps ruleChangedAt but NOT actionChangedAt when scope changes (reader #266, #384)", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "Trip out-of-office",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			await new Promise((resolve) => setTimeout(resolve, 1100));

			const expiresAt = "2027-01-01T00:00:00+00:00";
			const updated = await repo.update(accountConfigId, filter.filterId, {
				scope: FilterScope.Temporary,
				expiresAt,
				ttl: Math.floor(new Date(expiresAt).getTime() / 1000),
				state: FilterState.Active,
			});

			assert.equal(updated.scope, FilterScope.Temporary);
			assert.equal(updated.expiresAt, expiresAt);
			assert.ok(
				updated.ruleChangedAt > filter.ruleChangedAt,
				"a scope edit must move ruleChangedAt forward, so a lapsed filter's back-application can be offered again",
			);
			assert.equal(
				updated.actionChangedAt,
				filter.actionChangedAt,
				"a scope edit changes the filter's lifecycle, not what it matches or does — it must not move actionChangedAt, or it would wrongly promote the filter to move-winner",
			);
		});

		test("update bumps ruleChangedAt but NOT actionChangedAt when only expiresAt changes (reader #266, #384)", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const initialExpiresAt = "2026-08-01T00:00:00+00:00";
			const filter = await repo.create({
				accountConfigId,
				name: "Until my trip",
				scope: FilterScope.Temporary,
				rule: RULE,
				expiresAt: initialExpiresAt,
				ttl: Math.floor(new Date(initialExpiresAt).getTime() / 1000),
			});

			await new Promise((resolve) => setTimeout(resolve, 1100));

			const extendedExpiresAt = "2026-09-01T00:00:00+00:00";
			const updated = await repo.update(accountConfigId, filter.filterId, {
				expiresAt: extendedExpiresAt,
				ttl: Math.floor(new Date(extendedExpiresAt).getTime() / 1000),
			});

			assert.equal(updated.expiresAt, extendedExpiresAt);
			assert.ok(
				updated.ruleChangedAt > filter.ruleChangedAt,
				"an expiresAt edit must move ruleChangedAt forward",
			);
			assert.equal(
				updated.actionChangedAt,
				filter.actionChangedAt,
				"extending a filter's expiry alone must not promote it to move-winner (reader #384) — actionChangedAt must not move",
			);
		});

		test("update to Standing clears expiresAt and ttl at the storage layer, even if the caller didn't null them (reader #266)", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const expiresAt = "2026-08-01T00:00:00+00:00";
			const filter = await repo.create({
				accountConfigId,
				name: "Until my trip",
				scope: FilterScope.Temporary,
				rule: RULE,
				expiresAt,
				ttl: Math.floor(new Date(expiresAt).getTime() / 1000),
			});

			const updated = await repo.update(accountConfigId, filter.filterId, {
				scope: FilterScope.Standing,
			});

			assert.equal(updated.scope, FilterScope.Standing);
			assert.equal(updated.expiresAt, undefined);
			assert.equal(updated.ttl, undefined);

			const reread = await repo.get(accountConfigId, filter.filterId);
			assert.equal(reread.expiresAt, undefined);
			assert.equal(reread.ttl, undefined);
		});

		test("update throws NotFoundError for a missing filter", async () => {
			await assert.rejects(
				repo.update(randomId(), randomId(), { name: "x" }),
				NotFoundError,
			);
		});

		test("listByAccountConfig and listByAccountAndState scope to the account", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const other = await savedAccountConfig(db);

			const standing = await repo.create({
				accountConfigId,
				name: "Standing",
				scope: FilterScope.Standing,
				rule: RULE,
			});
			await repo.create({
				accountConfigId: other,
				name: "Foreign",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			const all = await repo.listByAccountConfig(accountConfigId);
			assert.equal(all.length, 1);
			assert.equal(all[0]?.filterId, standing.filterId);

			const active = await repo.listByAccountAndState(
				accountConfigId,
				FilterState.Active,
			);
			assert.equal(active.length, 1);
			assert.equal(active[0]?.filterId, standing.filterId);

			const expired = await repo.listByAccountAndState(
				accountConfigId,
				FilterState.Expired,
			);
			assert.equal(expired.length, 0);
		});

		test("refreshExpiry leaves a Standing filter untouched", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "Standing",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			const result = await repo.refreshExpiry(filter);
			assert.equal(result.state, FilterState.Active);
		});

		test("refreshExpiry leaves a not-yet-expired Temporary filter Active", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const future = new Date(Date.now() + 86_400_000).toISOString();
			const filter = await repo.create({
				accountConfigId,
				name: "Until tomorrow",
				scope: FilterScope.Temporary,
				rule: RULE,
				expiresAt: future,
				ttl: Math.floor(new Date(future).getTime() / 1000),
			});

			const result = await repo.refreshExpiry(filter);
			assert.equal(result.state, FilterState.Active);
		});

		test("refreshExpiry leaves a disabled filter and its reason alone (#1103)", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const past = new Date(Date.now() - 86_400_000).toISOString();
			const filter = await repo.create({
				accountConfigId,
				name: "Until yesterday, awaiting its folder",
				scope: FilterScope.Temporary,
				rule: RULE,
				expiresAt: past,
				ttl: Math.floor(new Date(past).getTime() / 1000) + 172_800,
				state: FilterState.Disabled,
				disabledReason: FilterDisabledReason.AwaitingFolder,
			});

			const result = await repo.refreshExpiry(filter);
			assert.equal(result.state, FilterState.Disabled);
			assert.equal(result.disabledReason, FilterDisabledReason.AwaitingFolder);
		});

		test("refreshExpiry lazily patches a past-expiresAt Temporary filter to Expired", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const past = new Date(Date.now() - 86_400_000).toISOString();
			const filter = await repo.create({
				accountConfigId,
				name: "Until yesterday",
				scope: FilterScope.Temporary,
				rule: RULE,
				expiresAt: past,
				ttl: Math.floor(new Date(past).getTime() / 1000) + 172_800,
			});

			assert.equal(filter.state, FilterState.Active, "starts Active on create");

			const result = await repo.refreshExpiry(filter);
			assert.equal(result.state, FilterState.Expired);

			const reread = await repo.get(accountConfigId, filter.filterId);
			assert.equal(
				reread.state,
				FilterState.Expired,
				"the patch is persisted, not just returned",
			);
		});

		test("delete removes the row", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const filter = await repo.create({
				accountConfigId,
				name: "To delete",
				scope: FilterScope.Standing,
				rule: RULE,
			});

			await repo.delete(accountConfigId, filter.filterId);

			await assert.rejects(
				repo.get(accountConfigId, filter.filterId),
				NotFoundError,
			);
		});

		test("listPageByAccountConfig round-trips a continuationToken across pages", async () => {
			const accountConfigId = await savedAccountConfig(db);
			const created = await Promise.all([
				repo.create({
					accountConfigId,
					name: "One",
					scope: FilterScope.Standing,
					rule: RULE,
				}),
				repo.create({
					accountConfigId,
					name: "Two",
					scope: FilterScope.Standing,
					rule: RULE,
				}),
				repo.create({
					accountConfigId,
					name: "Three",
					scope: FilterScope.Standing,
					rule: RULE,
				}),
			]);

			const first = await repo.listPageByAccountConfig(accountConfigId, {
				limit: 2,
			});
			assert.equal(first.items.length, 2);
			assert.ok(
				first.continuationToken,
				"a full page returns a continuationToken",
			);

			const second = await repo.listPageByAccountConfig(accountConfigId, {
				limit: 2,
				continuationToken: first.continuationToken,
			});
			assert.equal(second.items.length, 1);
			assert.equal(
				second.continuationToken,
				undefined,
				"the last page carries no continuationToken",
			);

			const seen = new Set([
				...first.items.map((f) => f.filterId),
				...second.items.map((f) => f.filterId),
			]);
			assert.equal(
				seen.size,
				created.length,
				"every filter is paged exactly once",
			);
		});

		describe("a filter that waits for its folder (#1337)", () => {
			const AWAITING = {
				state: FilterState.Disabled,
				disabledReason: FilterDisabledReason.AwaitingFolder,
			} as const;
			const RUNNING = {
				state: FilterState.Active,
				disabledReason: FilterDisabledReason.None,
			} as const;
			const ROLE = {
				kind: ConfigImportRefKind.FolderRole,
				accountId: "acc",
				folderPath: "Sent",
				target: "Sent",
				mailboxId: "None",
			} as const;

			const given = async () => {
				const imports = new ConfigImportRepo(db);
				const accountConfigId = await savedAccountConfig(db);
				await db
					.insert(accountTable)
					.values({
						accountId: "acc",
						accountConfigId,
						username: "person@example.com",
						email: "person@example.com",
						syncedServices: [AccountService.Mail],
						imapHost: "imap.example.com",
						imapPort: 993,
						imapTls: true,
						imapStartTls: false,
						isActive: true,
						connectionState: "authenticated",
						createdAt: 0,
						updatedAt: 0,
					})
					.onConflictDoNothing();
				const startImport = async () =>
					(
						await imports.create(
							{
								accountConfigId,
								schemaVersion: 4,
								state: ConfigImportState.Complete,
								document: {},
								unresolvedRefs: [],
								completedAt: 1,
							},
							[],
						)
					).importId;
				const importId = await startImport();
				const filter = await repo.create(
					{
						accountConfigId,
						name: "Invoices",
						scope: FilterScope.Standing,
						rule: RULE,
						...AWAITING,
					},
					{ importId, accountId: "acc", folderPath: "Invoices" },
				);
				return {
					imports,
					startImport,
					importId,
					filter,
					stored: () => repo.get(accountConfigId, filter.filterId),
					awaited: async (id: string) => {
						const { state, unresolvedRefs } = await imports.get(id);
						return {
							state,
							folders: unresolvedRefs.map((ref) => ref.folderPath),
						};
					},
				};
			};

			const NOTHING = { state: ConfigImportState.Complete, folders: [] };

			test("a later folder choice replaces the earlier one", async () => {
				const { filter, importId, startImport, awaited } = await given();
				assert.deepEqual(await awaited(importId), {
					state: ConfigImportState.Pending,
					folders: ["Invoices"],
				});

				const later = await startImport();
				await repo.update(
					filter.accountConfigId,
					filter.filterId,
					{ priority: 1 },
					{ importId: later, accountId: "acc", folderPath: "Receipts" },
				);
				assert.deepEqual(await awaited(importId), NOTHING);
				assert.deepEqual((await awaited(later)).folders, ["Receipts"]);

				await repo.update(
					filter.accountConfigId,
					filter.filterId,
					{ actionMailboxId: "mbx-picked" },
					null,
				);
				assert.deepEqual(await awaited(later), NOTHING);
			});

			test("createUnlessNamed at once leaves one filter, which waits for its own folder", async () => {
				const { filter, importId, startImport, awaited } = await given();
				const later = await startImport();
				const createIn = (awaitingImport: string, name: string) =>
					repo.createUnlessNamed(
						{
							accountConfigId: filter.accountConfigId,
							name,
							scope: FilterScope.Standing,
							rule: RULE,
							...AWAITING,
						},
						{ importId: awaitingImport, accountId: "acc", folderPath: name },
					);

				assert.equal(await createIn(later, filter.name), null);
				const created = await Promise.all([
					createIn(importId, "invoices"),
					createIn(later, "invoices"),
				]);

				assert.equal(created.filter((it) => it !== null).length, 1);
				const stored = await repo.listByAccountConfig(filter.accountConfigId);
				assert.deepEqual(stored.map(({ name }) => name).sort(), [
					"Invoices",
					"invoices",
				]);
				assert.deepEqual(
					[
						...(await awaited(importId)).folders,
						...(await awaited(later)).folders,
					].sort(),
					["Invoices", "invoices"],
				);
			});

			test("the filter stays as it was when its reference cannot be written", async () => {
				const { filter, importId, stored } = await given();
				await db
					.update(configImportTable)
					.set({ unresolvedRefs: sql`'not json'` })
					.where(eq(configImportTable.importId, importId));

				await assert.rejects(
					repo.update(
						filter.accountConfigId,
						filter.filterId,
						{ actionMailboxId: "mbx-picked" },
						null,
					),
				);
				assert.deepEqual(await stored(), filter);
			});

			test("settling writes the filter and drops only its own reference", async () => {
				const { filter, imports, importId, stored, awaited } = await given();
				await imports.addRefs(importId, [ROLE]);

				const change = { ...RUNNING, actionMailboxId: "mbx-invoices" };
				assert.equal(
					await repo.settleAwaitedFolder(filter, importId, change),
					true,
				);

				const { state, disabledReason, actionMailboxId } = await stored();
				assert.deepEqual({ state, disabledReason, actionMailboxId }, change);
				assert.deepEqual(await awaited(importId), {
					state: ConfigImportState.Pending,
					folders: ["Sent"],
				});
			});

			test("settling a reference that was removed writes nothing", async () => {
				const { filter, importId, stored, awaited } = await given();
				const kept = await repo.update(
					filter.accountConfigId,
					filter.filterId,
					{ name: "Invoices 2" },
					null,
				);

				assert.equal(
					await repo.settleAwaitedFolder(filter, importId, {
						...RUNNING,
						actionMailboxId: "mbx-invoices",
					}),
					false,
				);
				assert.deepEqual(await stored(), kept);
				assert.deepEqual(await awaited(importId), NOTHING);
			});

			test("settling a filter that was turned off since writes nothing and keeps the wait", async () => {
				const { filter, importId, stored, awaited } = await given();
				const off = await repo.update(filter.accountConfigId, filter.filterId, {
					disabledReason: FilterDisabledReason.UserDisabled,
				});

				assert.equal(
					await repo.settleAwaitedFolder(filter, importId, {
						...RUNNING,
						actionMailboxId: "mbx-invoices",
					}),
					false,
				);
				assert.deepEqual(await stored(), off);
				assert.deepEqual((await awaited(importId)).folders, ["Invoices"]);
			});

			test("an update of a filter that changed since writes neither the filter nor its reference", async () => {
				const { filter, importId, startImport, stored, awaited } =
					await given();
				const later = await startImport();
				const bound = await repo.update(
					filter.accountConfigId,
					filter.filterId,
					{ ...RUNNING, actionMailboxId: "mbx-invoices" },
				);
				const receipts = {
					importId: later,
					accountId: "acc",
					folderPath: "Receipts",
				};
				const change = { ...AWAITING, actionMailboxId: "None", priority: 1 };

				assert.equal(
					await repo.updateUnchanged(filter, change, receipts),
					false,
				);
				assert.deepEqual(await stored(), bound);
				assert.deepEqual((await awaited(importId)).folders, ["Invoices"]);
				assert.deepEqual(await awaited(later), NOTHING);

				assert.equal(await repo.updateUnchanged(bound, change, receipts), true);
				assert.equal((await stored()).priority, 1);
				assert.deepEqual(await awaited(importId), NOTHING);
				assert.deepEqual((await awaited(later)).folders, ["Receipts"]);
			});

			test("a filter another import made wait keeps that folder, even when it looks as this update would leave it", async () => {
				const { filter, importId, startImport, stored, awaited } =
					await given();
				const later = await startImport();
				const change = { ...AWAITING, actionMailboxId: "None", priority: 1 };

				assert.equal(
					await repo.updateUnchanged({ ...filter, ...RUNNING }, change, {
						importId: later,
						accountId: "acc",
						folderPath: "Receipts",
					}),
					false,
				);
				assert.deepEqual(await stored(), filter);
				assert.deepEqual((await awaited(importId)).folders, ["Invoices"]);
				assert.deepEqual(await awaited(later), NOTHING);
			});

			test("a stale replacement never puts a removed reference back", async () => {
				const { imports, importId, awaited } = await given();
				await imports.addRefs(importId, [ROLE]);
				await imports.replaceRef(importId, ROLE, null);

				await imports.replaceRef(importId, ROLE, {
					...ROLE,
					mailboxId: "mbx-created",
				});

				assert.deepEqual((await awaited(importId)).folders, ["Invoices"]);
			});
		});

		describe("continuation token rejection (#172)", () => {
			for (const [label, token] of [
				["an unparseable", "not-a-cursor"],
				["a bare number", Buffer.from("123").toString("base64url")],
				["a JSON array", Buffer.from("[1,2]").toString("base64url")],
			] as const) {
				test(`${label} token is rejected as a 400`, async () => {
					await assert.rejects(
						() =>
							repo.listPageByAccountConfig(randomId(), {
								continuationToken: token,
							}),
						(error: unknown) => {
							assert.equal((error as { statusCode?: number }).statusCode, 400);
							assert.equal((error as Error).name, "BadRequestError");
							return true;
						},
					);
				});
			}
		});
	});
};
