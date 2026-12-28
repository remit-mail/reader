import {
	type CreateOrganizeJobRequestInput,
	filterClausesFromRule,
	type IOrganizeJobRequestRepository,
	type OrganizeJobRequestItem,
	type ResultList,
	readStoredFilterRule,
	type UpdateOrganizeJobRequestInput,
} from "@remit/data-ports";
import { decodeToken } from "@remit/data-ports/continuation-token";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { resultList } from "../pagination.js";
import { organizeJobRequestTable } from "../schema/i4-organize-job-request.js";
import { takeBackWhenConfigRemoved } from "./removed-account.js";

type DB = RepositoryDb;

function rowToItem(
	row: typeof organizeJobRequestTable.$inferSelect,
): OrganizeJobRequestItem {
	return {
		organizeJobId: row.organizeJobId,
		accountConfigId: row.accountConfigId,
		userId: row.userId,
		state: row.state as OrganizeJobRequestItem["state"],
		filterId: row.filterId,
		...readStoredFilterRule(row.rule, {
			matchOperator: row.matchOperator,
			literalClauses:
				row.literalClauses as OrganizeJobRequestItem["literalClauses"],
		}),
		actionLabelId: row.actionLabelId,
		actionMailboxId: row.actionMailboxId,
		sourceMailboxId: row.sourceMailboxId,
		sentAfter: row.sentAfter,
		sentBefore: row.sentBefore,
		matchedCount: row.matchedCount,
		appliedCount: row.appliedCount,
		failedCount: row.failedCount,
		startPosition: row.startPosition,
		nextPosition: row.nextPosition,
		remainingCount: row.remainingCount,
		errorMessage: row.errorMessage,
		ttl: row.ttl,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

const GOES_ON = ["Pending", "Running"] as const;

/** A person can stop a job while its worker writes, so the row itself decides. */
const stateAfter = (state: OrganizeJobRequestItem["state"] | undefined) => {
	if (state === undefined) return {};
	return state === "Pending" || state === "Running"
		? {
				state: sql`CASE WHEN ${organizeJobRequestTable.state} IN ('Stopping', 'Stopped') THEN 'Stopped' ELSE ${state} END`,
			}
		: { state };
};

export class OrganizeJobRequestRepo implements IOrganizeJobRequestRepository {
	/** `app` holds the account config, whose removal a new job looks at. */
	constructor(
		private db: DB,
		private app: DB,
	) {}

	async create(
		input: CreateOrganizeJobRequestInput,
	): Promise<OrganizeJobRequestItem> {
		const now = Date.now();
		const [row] = await this.db
			.insert(organizeJobRequestTable)
			.values({
				organizeJobId: randomId(),
				accountConfigId: input.accountConfigId,
				userId: input.userId,
				state: input.state ?? "Pending",
				filterId: input.filterId,
				matchOperator: filterClausesFromRule(input.rule).matchOperator,
				literalClauses: [],
				rule: input.rule,
				actionLabelId: input.actionLabelId,
				actionMailboxId: input.actionMailboxId,
				sourceMailboxId: input.sourceMailboxId,
				sentAfter: input.sentAfter,
				sentBefore: input.sentBefore,
				matchedCount: 0,
				appliedCount: 0,
				failedCount: 0,
				startPosition: input.startPosition,
				nextPosition: "",
				remainingCount: 0,
				errorMessage: "",
				ttl: input.ttl,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		await takeBackWhenConfigRemoved(this.app, input.accountConfigId, () =>
			this.db
				.delete(organizeJobRequestTable)
				.where(eq(organizeJobRequestTable.organizeJobId, row.organizeJobId)),
		);
		return rowToItem(row);
	}

	async get(organizeJobId: string): Promise<OrganizeJobRequestItem> {
		const [row] = await this.db
			.select()
			.from(organizeJobRequestTable)
			.where(eq(organizeJobRequestTable.organizeJobId, organizeJobId));
		if (!row)
			throw new NotFoundError(`OrganizeJobRequest not found: ${organizeJobId}`);
		return rowToItem(row);
	}

	async stop(organizeJobId: string): Promise<OrganizeJobRequestItem> {
		await this.db
			.update(organizeJobRequestTable)
			.set({
				state: sql`CASE WHEN ${organizeJobRequestTable.state} = 'Running' THEN 'Stopping' ELSE 'Stopped' END`,
				updatedAt: Date.now(),
			})
			.where(
				and(
					eq(organizeJobRequestTable.organizeJobId, organizeJobId),
					inArray(organizeJobRequestTable.state, GOES_ON),
				),
			);
		return this.get(organizeJobId);
	}

	async update(
		organizeJobId: string,
		input: UpdateOrganizeJobRequestInput,
	): Promise<OrganizeJobRequestItem> {
		const now = Date.now();
		const updates: Partial<typeof organizeJobRequestTable.$inferInsert> = {
			updatedAt: now,
		};
		if (input.matchedCount !== undefined)
			updates.matchedCount = input.matchedCount;
		if (input.appliedCount !== undefined)
			updates.appliedCount = input.appliedCount;
		if (input.failedCount !== undefined)
			updates.failedCount = input.failedCount;
		if (input.errorMessage !== undefined)
			updates.errorMessage = input.errorMessage;
		if (input.nextPosition !== undefined)
			updates.nextPosition = input.nextPosition;

		const [row] = await this.db
			.update(organizeJobRequestTable)
			.set({ ...updates, ...stateAfter(input.state) })
			.where(eq(organizeJobRequestTable.organizeJobId, organizeJobId))
			.returning();
		if (!row)
			throw new NotFoundError(`OrganizeJobRequest not found: ${organizeJobId}`);
		return rowToItem(row);
	}

	async listByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<OrganizeJobRequestItem>> {
		const limit = options?.limit ?? 100;

		if (options?.continuationToken) {
			decodeToken(options.continuationToken);
		}

		const rows = await this.db
			.select()
			.from(organizeJobRequestTable)
			.where(eq(organizeJobRequestTable.accountConfigId, accountConfigId))
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const items = rows.slice(0, limit).map(rowToItem);
		const lastItem = items[items.length - 1];
		return resultList(
			items,
			limit,
			hasMore && lastItem
				? {
						createdAt: lastItem.createdAt,
						organizeJobId: lastItem.organizeJobId,
					}
				: undefined,
		);
	}
}
