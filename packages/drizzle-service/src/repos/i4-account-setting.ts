import { createHash } from "node:crypto";
import type {
	AccountAsRead,
	AccountSettingItem,
	AccountSettingValue,
	ClaimDailyCountInput,
	DailyCountClaim,
	IAccountSettingRepository,
	UpsertAccountSettingInput,
} from "@remit/data-ports";
import { AccountRemovedError } from "@remit/data-ports/errors";
import { and, eq, sql } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { accountSettingTable } from "../schema/i4-account-setting.js";
import { inList } from "./in-list.js";
import { insertWhere } from "./sighted-mail.js";
import { accountExists, keptConfigExists } from "./still-there.js";

type DB = RepositoryDb;

// The PG store derives its own deterministic id from the composite key. It is
// stable within this backend but not byte-identical to the DDB base36 UUIDv5
// id — the two stores key the same row differently by design.
function deriveId(accountConfigId: string, name: string): string {
	return createHash("sha256")
		.update(`accountSetting:${accountConfigId}:${name}`)
		.digest("hex");
}

function rowToAccountSetting(
	row: typeof accountSettingTable.$inferSelect,
): AccountSettingItem {
	return {
		accountSettingId: row.accountSettingId,
		accountConfigId: row.accountConfigId,
		name: row.name,
		value: row.value as AccountSettingValue,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export class AccountSettingRepo implements IAccountSettingRepository {
	constructor(private db: DB) {}

	async get(
		accountConfigId: string,
		name: string,
	): Promise<AccountSettingItem | null> {
		const accountSettingId = deriveId(accountConfigId, name);
		const [row] = await this.db
			.select()
			.from(accountSettingTable)
			.where(eq(accountSettingTable.accountSettingId, accountSettingId));
		return row ? rowToAccountSetting(row) : null;
	}

	/**
	 * The named settings of several configs in one read, for callers that would
	 * otherwise `get` once per account. Missing rows are simply absent from the
	 * result rather than an error.
	 */
	async getMany(
		accountConfigIds: readonly string[],
		names: readonly string[],
	): Promise<AccountSettingItem[]> {
		if (accountConfigIds.length === 0 || names.length === 0) return [];
		const rows = await this.db
			.select()
			.from(accountSettingTable)
			.where(
				and(
					inList(accountSettingTable.accountConfigId, accountConfigIds),
					inList(accountSettingTable.name, names),
				),
			);
		return rows.map(rowToAccountSetting);
	}

	async listByAccountConfig(
		accountConfigId: string,
	): Promise<AccountSettingItem[]> {
		const rows = await this.db
			.select()
			.from(accountSettingTable)
			.where(eq(accountSettingTable.accountConfigId, accountConfigId))
			.orderBy(accountSettingTable.name);
		return rows.map(rowToAccountSetting);
	}

	async upsert(input: UpsertAccountSettingInput): Promise<AccountSettingItem> {
		const now = Date.now();
		const accountSettingId = deriveId(input.accountConfigId, input.name);
		const [row] = await insertWhere(
			this.db,
			accountSettingTable,
			[
				{
					accountSettingId,
					accountConfigId: input.accountConfigId,
					name: input.name,
					value: input.value as never,
					createdAt: now,
					updatedAt: now,
				},
			],
			keptConfigExists(this.db, input.accountConfigId),
		)
			.onConflictDoUpdate({
				target: accountSettingTable.accountSettingId,
				set: {
					value: input.value as never,
					updatedAt: now,
				},
			})
			.returning();
		if (!row) throw new AccountRemovedError(input.accountConfigId);
		return rowToAccountSetting(row);
	}

	async upsertOfAccount(
		account: AccountAsRead,
		{ accountConfigId, name, value }: UpsertAccountSettingInput,
	): Promise<void> {
		const now = Date.now();
		await insertWhere(
			this.db,
			accountSettingTable,
			[
				{
					accountSettingId: deriveId(accountConfigId, name),
					accountConfigId,
					name,
					value: value as never,
					createdAt: now,
					updatedAt: now,
				},
			],
			accountExists(this.db, account),
		).onConflictDoUpdate({
			target: accountSettingTable.accountSettingId,
			set: { value: value as never, updatedAt: now },
		});
	}

	async delete(accountConfigId: string, name: string): Promise<void> {
		const accountSettingId = deriveId(accountConfigId, name);
		await this.db
			.delete(accountSettingTable)
			.where(eq(accountSettingTable.accountSettingId, accountSettingId));
	}

	async deleteOfAccount(
		account: AccountAsRead,
		accountConfigId: string,
		name: string,
	): Promise<void> {
		await this.db
			.delete(accountSettingTable)
			.where(
				and(
					eq(
						accountSettingTable.accountSettingId,
						deriveId(accountConfigId, name),
					),
					accountExists(this.db, account),
				),
			);
	}

	async claimDailyCount(input: ClaimDailyCountInput): Promise<DailyCountClaim> {
		const now = Date.now();
		const fresh: AccountSettingValue = {
			kind: "DailyCount",
			value: { date: input.date, calls: 1 },
		};
		const value = accountSettingTable.value;
		const storedDate = sql`json_extract(${value}, '$.value.date')`;
		const storedCalls = sql`json_extract(${value}, '$.value.calls')`;
		const rows = await insertWhere(
			this.db,
			accountSettingTable,
			[
				{
					accountSettingId: deriveId(input.accountConfigId, input.name),
					accountConfigId: input.accountConfigId,
					name: input.name,
					value: fresh as never,
					createdAt: now,
					updatedAt: now,
				},
			],
			keptConfigExists(this.db, input.accountConfigId),
		)
			.onConflictDoUpdate({
				target: accountSettingTable.accountSettingId,
				set: {
					value: sql`case when ${storedDate} = ${input.date} then json_set(${value}, '$.value.calls', ${storedCalls} + 1) else ${JSON.stringify(fresh)} end`,
					updatedAt: now,
				},
				setWhere: sql`${storedDate} is not ${input.date} or ${storedCalls} < ${input.limit}`,
			})
			.returning();
		const [row] = rows;
		if (!row) return { state: "AtLimit" };
		const claimed = rowToAccountSetting(row).value;
		if (claimed.kind !== "DailyCount") {
			throw new Error(`Setting ${input.name} does not hold a daily count`);
		}
		return { state: "Claimed", calls: claimed.value.calls };
	}
}
