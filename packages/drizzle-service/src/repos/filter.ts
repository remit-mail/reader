import {
	type AwaitedFilterFolder,
	type CreateFilterInput,
	FILTER_NO_ACTION,
	type FilterClauses,
	type FilterItem,
	type IFilterRepository,
	type ResultList,
	readStoredFilterRule,
	type UpdateFilterInput,
} from "@remit/data-ports";
import { decodeToken } from "@remit/data-ports/continuation-token";
import { AccountRemovedError } from "@remit/data-ports/errors";
import {
	ConfigImportRefKind,
	FilterDisabledReason,
	FilterScope,
	FilterState,
} from "@remit/domain-enums";
import { and, asc, eq, exists, gt, or, type SQL, sql } from "drizzle-orm";
import type { SqliteBatchItem, WriteBatch } from "../batch.js";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { resultList } from "../pagination.js";
import { configImportTable } from "../schema/i4-config-import.js";
import { filterTable } from "../schema.js";
import { holdsRef, isFilterRef, swapRefs } from "./config-import-refs.js";
import { insertRowWhere } from "./sighted-mail.js";
import { keptConfigExists } from "./still-there.js";

type DB = RepositoryDb;

const RULE_ASSERTION_FIELDS = [
	"rule",
	"actionLabelId",
	"actionMailboxId",
	"scope",
	"expiresAt",
] as const satisfies readonly (keyof UpdateFilterInput)[];

/**
 * The subset of {@link RULE_ASSERTION_FIELDS} that changes what a filter
 * matches or what it does — excluding `scope`/`expiresAt`, which only change
 * how long the filter runs. Backs `actionChangedAt` (reader #384), the
 * narrower signal exclusive-move precedence reads.
 */
const ACTION_ASSERTION_FIELDS = [
	"rule",
	"actionLabelId",
	"actionMailboxId",
] as const satisfies readonly (keyof UpdateFilterInput)[];

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * Whether `input` touches the predicate, the action, the scope, or the
 * expiry (RFC 034 Decision 3.2, reader #266) — a plain rename (`name` only)
 * must not bump `ruleChangedAt`. Scope and expiry count as a rule assertion
 * alongside the predicate/action: re-asserting how long a filter runs is the
 * same kind of "the user just told Remit something new" moment, and it is
 * what lets a lapsed filter's back-application be offered again.
 *
 * This is deliberately broader than {@link changesActionAssertion} — it backs
 * `ruleChangedAt`, the settings UI's back-apply-offer signal, not exclusive-
 * move precedence (reader #384).
 */
const changesRuleAssertion = (input: UpdateFilterInput): boolean =>
	RULE_ASSERTION_FIELDS.some((field) => field in input);

/**
 * Whether `input` touches the predicate or the action — never `scope` or
 * `expiresAt` (reader #384). Backs `actionChangedAt`, which exclusive-move
 * precedence reads to decide an exclusive-move conflict: extending a filter's expiry or
 * flipping Standing/Temporary changes its lifecycle, not where a matching
 * message goes, so it must not promote the filter to move-winner.
 */
const changesActionAssertion = (input: UpdateFilterInput): boolean =>
	ACTION_ASSERTION_FIELDS.some((field) => field in input);

function rowToFilter(row: typeof filterTable.$inferSelect): FilterItem {
	return {
		filterId: row.filterId,
		accountConfigId: row.accountConfigId,
		name: row.name,
		scope: row.scope,
		expiresAt: row.expiresAt ?? undefined,
		ttl: row.ttl ?? undefined,
		state: row.state,
		disabledReason: row.disabledReason,
		ruleChangedAt: row.ruleChangedAt,
		actionChangedAt: row.actionChangedAt,
		rule: readStoredFilterRule(row.rule, {
			matchOperator: row.matchOperator,
			literalClauses: row.literalClauses as FilterClauses["literalClauses"],
		}).rule,
		priority: row.priority,
		stop: row.stop,
		actionLabelId: row.actionLabelId,
		actionMailboxId: row.actionMailboxId,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

const isUnchanged = (
	filter: Pick<
		FilterItem,
		| "accountConfigId"
		| "filterId"
		| "state"
		| "disabledReason"
		| "actionMailboxId"
	>,
) =>
	and(
		eq(filterTable.accountConfigId, filter.accountConfigId),
		eq(filterTable.filterId, filter.filterId),
		eq(filterTable.state, filter.state),
		eq(filterTable.disabledReason, filter.disabledReason),
		eq(filterTable.actionMailboxId, filter.actionMailboxId),
	);

const changedColumns = (
	input: UpdateFilterInput,
): Partial<typeof filterTable.$inferInsert> => {
	const changedAt = nowSeconds();
	const updates: Partial<typeof filterTable.$inferInsert> = {
		...input,
		...(changesRuleAssertion(input) ? { ruleChangedAt: changedAt } : {}),
		...(changesActionAssertion(input) ? { actionChangedAt: changedAt } : {}),
		updatedAt: Date.now(),
	};
	if (input.rule !== undefined) updates.literalClauses = [];
	if (input.scope === FilterScope.Standing) {
		updates.expiresAt = null;
		updates.ttl = null;
	}
	return updates;
};

export class FilterRepo implements IFilterRepository {
	constructor(
		private db: DB,
		private batch: WriteBatch,
	) {}

	private awaitFolder(
		accountConfigId: string,
		filterId: string,
		awaitedFolder: AwaitedFilterFolder | null | undefined,
		condition?: SQL,
	): SqliteBatchItem[] {
		if (awaitedFolder === undefined) return [];
		const forgotten = this.db
			.update(configImportTable)
			.set(swapRefs(isFilterRef(filterId), []))
			.where(
				and(
					eq(configImportTable.accountConfigId, accountConfigId),
					holdsRef(isFilterRef(filterId)),
					condition,
				),
			);
		if (awaitedFolder === null) return [forgotten];
		const { importId, accountId, folderPath } = awaitedFolder;
		return [
			forgotten,
			this.db
				.update(configImportTable)
				.set(
					swapRefs(null, [
						{
							kind: ConfigImportRefKind.FilterAction,
							accountId,
							folderPath,
							target: filterId,
							mailboxId: FILTER_NO_ACTION,
						},
					]),
				)
				.where(and(eq(configImportTable.importId, importId), condition)),
		];
	}

	/**
	 * `ruleChangedAt` and `actionChangedAt` are both set to the same instant as
	 * creation: a new filter's predicate/action (and its scope/expiry) are, by
	 * definition, freshly asserted (RFC 034 Decision 3.2).
	 */
	private insertion(filterId: string | SQL, input: CreateFilterInput) {
		const now = Date.now();
		const createdRuleChangedAt = nowSeconds();
		return insertRowWhere(
			this.db,
			filterTable,
			{
				filterId,
				accountConfigId: input.accountConfigId,
				name: input.name,
				scope: input.scope,
				expiresAt: input.expiresAt ?? null,
				ttl: input.ttl ?? null,
				state: input.state ?? FilterState.Active,
				disabledReason: input.disabledReason ?? FilterDisabledReason.None,
				ruleChangedAt: createdRuleChangedAt,
				actionChangedAt: createdRuleChangedAt,
				literalClauses: [],
				rule: input.rule,
				priority: input.priority ?? 0,
				stop: input.stop ?? false,
				actionLabelId: input.actionLabelId ?? "None",
				actionMailboxId: input.actionMailboxId ?? "None",
				createdAt: now,
				updatedAt: now,
			},
			keptConfigExists(this.db, input.accountConfigId),
		);
	}

	async create(
		input: CreateFilterInput,
		awaitedFolder?: AwaitedFilterFolder,
	): Promise<FilterItem> {
		const filterId = randomId();
		const [[row]] = await this.batch([
			this.insertion(filterId, input).returning(),
			...this.awaitFolder(input.accountConfigId, filterId, awaitedFolder),
		]);
		if (!row) throw new AccountRemovedError(input.accountConfigId);
		return rowToFilter(row);
	}

	/** The write itself looks the name up, so two at once end on one filter. */
	async createUnlessNamed(
		input: CreateFilterInput,
		awaitedFolder?: AwaitedFilterFolder,
	): Promise<FilterItem | null> {
		const filterId = randomId();
		const filterIdWhere = (condition: SQL) =>
			this.db
				.select({ filterId: filterTable.filterId })
				.from(filterTable)
				.where(
					and(
						eq(filterTable.accountConfigId, input.accountConfigId),
						condition,
					),
				)
				.limit(1);
		const held = filterIdWhere(eq(filterTable.name, input.name));
		const [[row]] = await this.batch([
			this.insertion(sql`coalesce(${held}, ${filterId})`, input)
				.onConflictDoNothing()
				.returning(),
			...this.awaitFolder(
				input.accountConfigId,
				filterId,
				awaitedFolder,
				exists(filterIdWhere(eq(filterTable.filterId, filterId))),
			),
		]);
		return row ? rowToFilter(row) : null;
	}

	async get(accountConfigId: string, filterId: string): Promise<FilterItem> {
		const [row] = await this.db
			.select()
			.from(filterTable)
			.where(
				and(
					eq(filterTable.accountConfigId, accountConfigId),
					eq(filterTable.filterId, filterId),
				),
			);
		if (!row) {
			throw new NotFoundError(`Filter not found: ${filterId}`);
		}
		return rowToFilter(row);
	}

	/**
	 * `ruleChangedAt` advances when `input` touches the predicate, the action,
	 * the scope, or the expiry — never on a cosmetic `name` edit (RFC 034
	 * Decision 3.2, reader #266). `actionChangedAt` advances only for the
	 * narrower predicate/action subset (reader #384): a scope/expiresAt-only
	 * edit bumps `ruleChangedAt` (so a lapsed filter's back-application can be
	 * offered again) without touching `actionChangedAt`, so it cannot flip
	 * exclusive-move precedence.
	 *
	 * A patch moving `scope` to `Standing` clears `expiresAt`/`ttl` at the SQL
	 * layer regardless of what `input` carries for them: the caller (the
	 * backend handler's `resolveFilterScopeExpiry`) already resolved `input` to
	 * `undefined` for both, but `undefined` in a `.set()` value means "leave
	 * column alone," not "clear it" — only an explicit `null` does that. This
	 * keeps the Filter model's invariant that a `Standing` filter never carries
	 * `expiresAt`/`ttl` (RFC 034 Decision 1.4) true at the storage layer itself,
	 * not just by caller convention.
	 */
	async update(
		accountConfigId: string,
		filterId: string,
		input: UpdateFilterInput,
		awaitedFolder?: AwaitedFilterFolder | null,
	): Promise<FilterItem> {
		const updated = this.db
			.update(filterTable)
			.set(changedColumns(input))
			.where(
				and(
					eq(filterTable.accountConfigId, accountConfigId),
					eq(filterTable.filterId, filterId),
				),
			)
			.returning();
		const [[row]] = await this.batch([
			updated,
			...this.awaitFolder(accountConfigId, filterId, awaitedFolder),
		]);
		if (!row) {
			throw new NotFoundError(`Filter not found: ${filterId}`);
		}
		return rowToFilter(row);
	}

	/**
	 * The references go first: they and the filter are written on the same
	 * condition, the filter as it still stands before its own write.
	 */
	async updateUnchanged(
		read: FilterItem,
		input: UpdateFilterInput,
		awaitedFolder: AwaitedFilterFolder | null,
	): Promise<boolean> {
		const isStillAsRead = exists(
			this.db
				.select({ held: sql`1` })
				.from(filterTable)
				.where(isUnchanged(read)),
		);
		const results = await this.batch([
			...this.awaitFolder(
				read.accountConfigId,
				read.filterId,
				awaitedFolder,
				isStillAsRead,
			),
			this.db
				.update(filterTable)
				.set(changedColumns(input))
				.where(isUnchanged(read))
				.returning({ filterId: filterTable.filterId }),
		] as const);
		return results[results.length - 1].length > 0;
	}

	/**
	 * The second statement runs after the first, so it finds the filter as this
	 * settle leaves it, and never drops a reference for a filter that was not
	 * settled.
	 */
	async settleAwaitedFolder(
		read: FilterItem,
		importId: string,
		input: Pick<
			UpdateFilterInput,
			"state" | "disabledReason" | "actionMailboxId"
		>,
	): Promise<boolean> {
		const isRefOfFilter = isFilterRef(read.filterId);
		const isAwaited = exists(
			this.db
				.select({ held: sql`1` })
				.from(configImportTable)
				.where(
					and(
						eq(configImportTable.importId, importId),
						holdsRef(isRefOfFilter),
					),
				),
		);
		const [settled] = await this.batch([
			this.db
				.update(filterTable)
				.set(changedColumns(input))
				.where(and(isUnchanged(read), isAwaited))
				.returning({ filterId: filterTable.filterId }),
			this.db
				.update(configImportTable)
				.set(swapRefs(isRefOfFilter, []))
				.where(
					and(
						eq(configImportTable.accountConfigId, read.accountConfigId),
						holdsRef(isRefOfFilter),
						isAwaited,
						exists(
							this.db
								.select({ held: sql`1` })
								.from(filterTable)
								.where(isUnchanged({ ...read, ...input })),
						),
					),
				),
		] as const);
		return settled.length > 0;
	}

	async delete(accountConfigId: string, filterId: string): Promise<void> {
		await this.db
			.delete(filterTable)
			.where(
				and(
					eq(filterTable.accountConfigId, accountConfigId),
					eq(filterTable.filterId, filterId),
				),
			);
	}

	async listByAccountConfig(accountConfigId: string): Promise<FilterItem[]> {
		const rows = await this.db
			.select()
			.from(filterTable)
			.where(eq(filterTable.accountConfigId, accountConfigId));
		return rows.map(rowToFilter);
	}

	/**
	 * A single signed page of an account config's filters (RFC 034), mirroring
	 * `MailboxRepo.listByAccount`: a `(createdAt, filterId)` keyset cursor that
	 * round-trips through `continuationToken`.
	 */
	async listPageByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<FilterItem>> {
		const limit = options?.limit ?? 100;
		const cursor = options?.continuationToken
			? decodeToken(options.continuationToken)
			: undefined;
		const after = cursor
			? {
					createdAt: cursor.createdAt as number,
					filterId: cursor.filterId as string,
				}
			: undefined;

		const rows = await this.db
			.select()
			.from(filterTable)
			.where(
				and(
					eq(filterTable.accountConfigId, accountConfigId),
					after
						? or(
								gt(filterTable.createdAt, after.createdAt),
								and(
									eq(filterTable.createdAt, after.createdAt),
									gt(filterTable.filterId, after.filterId),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(filterTable.createdAt), asc(filterTable.filterId))
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const items = rows.slice(0, limit).map(rowToFilter);
		const lastItem = items[items.length - 1];
		return resultList(
			items,
			limit,
			hasMore && lastItem
				? { createdAt: lastItem.createdAt, filterId: lastItem.filterId }
				: undefined,
		);
	}

	/**
	 * Lists filters via `byAccountAndState` (RFC 034 Decision 1.2) — the
	 * index-time worker's "what do I evaluate for this account" query.
	 */
	async listByAccountAndState(
		accountConfigId: string,
		state: FilterItem["state"],
	): Promise<FilterItem[]> {
		const rows = await this.db
			.select()
			.from(filterTable)
			.where(
				and(
					eq(filterTable.accountConfigId, accountConfigId),
					eq(filterTable.state, state),
				),
			);
		return rows.map(rowToFilter);
	}

	/**
	 * Patches a Temporary filter's `state` to `Expired` when read past its
	 * `expiresAt` (RFC 034 Decision 1.2). `expiresAt`/`now` are compared
	 * directly — `state` is only ever a lazily-refreshed cache of that
	 * comparison. A no-op for a Standing filter (no `expiresAt`) or one that is not
	 * Active: a Disabled filter keeps the reason it was turned off for.
	 *
	 * There is no TTL reaper here, so an Expired Temporary row is never deleted by
	 * a background sweep the way DynamoDB reaps it via the `ttl` attribute. That
	 * is correct by design: RFC 034 Decision 1.1 makes match-time correctness
	 * depend on the `expiresAt`/`now` comparison, never on the row's existence —
	 * the reaper is housekeeping, not a correctness mechanism.
	 */
	async refreshExpiry(item: FilterItem): Promise<FilterItem> {
		if (item.scope !== "Temporary" || !item.expiresAt) return item;
		if (item.state !== FilterState.Active) return item;
		if (new Date(item.expiresAt).getTime() > Date.now()) return item;

		const [row] = await this.db
			.update(filterTable)
			.set({
				state: FilterState.Expired,
				disabledReason: FilterDisabledReason.None,
				updatedAt: Date.now(),
			})
			.where(
				and(
					eq(filterTable.accountConfigId, item.accountConfigId),
					eq(filterTable.filterId, item.filterId),
				),
			)
			.returning();
		return row ? rowToFilter(row) : item;
	}
}
