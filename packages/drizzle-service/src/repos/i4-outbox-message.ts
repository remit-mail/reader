import type {
	CreateOutboxMessageInput,
	IOutboxMessageRepository,
	OutboxMessageItem,
	OutboxMessageMove,
	ResultList,
	ScheduledOutboxMessageInput,
	UpdateOutboxMessageInput,
} from "@remit/data-ports";
import { decodeToken } from "@remit/data-ports/continuation-token";
import { base36uuid, deriveKeyedDraftId } from "@remit/data-ports/id";
import { OutboxMessageStatus } from "@remit/domain-enums";
import {
	and,
	desc,
	eq,
	exists,
	inArray,
	isNull,
	lt,
	ne,
	not,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { WriteBatch } from "../batch.js";
import { chunkRows } from "../bound-parameters.js";
import type { RepositoryDb } from "../db.js";
import { ForbiddenError, NotFoundError } from "../error.js";
import { resultList } from "../pagination.js";
import { outboxAttachmentTable } from "../schema/i4-outbox-attachment.js";
import { outboxMessageTable } from "../schema/i4-outbox-message.js";
import { outboxDraftKeyTable, outboxSchedulingPartTable } from "../schema.js";
import { inList } from "./in-list.js";
import { takeBackWhenRemoved } from "./removed-account.js";
import { insertWhere } from "./sighted-mail.js";

type DB = RepositoryDb;

function rowToOutboxMessage(
	row: typeof outboxMessageTable.$inferSelect,
): OutboxMessageItem {
	return {
		outboxMessageId: row.outboxMessageId,
		accountId: row.accountId,
		accountConfigId: row.accountConfigId,
		fromAddress: row.fromAddress,
		fromName: row.fromName ?? undefined,
		toAddresses: (row.toAddresses as string[]) ?? [],
		ccAddresses: (row.ccAddresses as string[]) ?? [],
		bccAddresses: (row.bccAddresses as string[]) ?? [],
		replyToAddress: row.replyToAddress ?? undefined,
		subject: row.subject ?? undefined,
		messageIdValue: row.messageIdValue,
		inReplyTo: row.inReplyTo ?? undefined,
		references: (row.references as string[]) ?? [],
		textBody: row.textBody ?? undefined,
		htmlBody: row.htmlBody ?? undefined,
		missingOriginalId: row.missingOriginalId ?? undefined,
		status: row.status as OutboxMessageItem["status"],
		lastError: row.lastError ?? undefined,
		lastSmtpCode: row.lastSmtpCode ?? undefined,
		sentAt: row.sentAt ?? undefined,
		smtpMessageId: row.smtpMessageId ?? undefined,
		appendedUid: row.appendedUid,
		claimedAt: row.claimedAt ?? undefined,
		mayHaveArrivedAt: row.mayHaveArrivedAt ?? undefined,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

/** What a new status does to the claim, as `IOutboxMessageRepository` says. */
const claimAfter = (
	status: UpdateOutboxMessageInput["status"],
	updatedAt: SQL,
): Partial<typeof outboxMessageTable.$inferInsert> | { claimedAt: SQL } => {
	switch (status) {
		case OutboxMessageStatus.sending:
			return { claimedAt: updatedAt, sentAt: null };
		case OutboxMessageStatus.draft:
		case OutboxMessageStatus.queued:
		case OutboxMessageStatus.failed:
		case OutboxMessageStatus.blocked:
			return { claimedAt: null };
		default:
			return {};
	}
};

/** What a new status does to `mayHaveArrivedAt`, as `IOutboxMessageRepository` says. */
const arrivalAfter = (
	status: UpdateOutboxMessageInput["status"],
	updatedAt: SQL,
	refusedClaim: number | undefined,
): { mayHaveArrivedAt?: SQL } => {
	const { mayHaveArrivedAt, createdAt } = outboxMessageTable;
	if (refusedClaim !== undefined)
		return {
			mayHaveArrivedAt: sql`nullif(${mayHaveArrivedAt}, ${refusedClaim})`,
		};
	if (status === undefined) return {};
	const since =
		status === OutboxMessageStatus.sending
			? updatedAt
			: sql`case when ${outboxMessageTable.status} = ${OutboxMessageStatus.unfiled} then ${createdAt} end`;
	return { mayHaveArrivedAt: sql`coalesce(${mayHaveArrivedAt}, ${since})` };
};

const newRow = (
	input: CreateOutboxMessageInput,
	now: number,
	outboxMessageId = base36uuid(),
) => ({
	outboxMessageId,
	accountId: input.accountId,
	accountConfigId: input.accountConfigId,
	fromAddress: input.fromAddress,
	fromName: input.fromName,
	toAddresses: input.toAddresses ?? [],
	ccAddresses: input.ccAddresses ?? [],
	bccAddresses: input.bccAddresses ?? [],
	replyToAddress: input.replyToAddress,
	subject: input.subject,
	messageIdValue: input.messageIdValue,
	inReplyTo: input.inReplyTo,
	references: input.references ?? [],
	textBody: input.textBody,
	htmlBody: input.htmlBody,
	missingOriginalId: input.missingOriginalId,
	status: input.status,
	lastError: input.lastError,
	lastSmtpCode: input.lastSmtpCode,
	sentAt: input.sentAt,
	smtpMessageId: input.smtpMessageId,
	createdAt: now,
	updatedAt: now,
});

export class OutboxMessageRepo implements IOutboxMessageRepository {
	constructor(
		private db: DB,
		private batch: WriteBatch,
		private maxBoundParameters: number,
		private app: DB,
	) {}

	async create(input: CreateOutboxMessageInput): Promise<OutboxMessageItem> {
		const [row] = await this.db
			.insert(outboxMessageTable)
			.values(newRow(input, Date.now()))
			.returning();
		await this.takeBackWhenRemoved(row, [row.outboxMessageId]);
		return rowToOutboxMessage(row);
	}

	/** Messages of a removed account go with everything that was written for them. */
	private takeBackWhenRemoved(
		{
			accountId,
			accountConfigId,
		}: Pick<OutboxMessageItem, "accountId" | "accountConfigId">,
		outboxMessageIds: string[],
	): Promise<void> {
		return takeBackWhenRemoved(this.app, accountId, () =>
			this.batch(
				[
					outboxDraftKeyTable,
					outboxSchedulingPartTable,
					outboxAttachmentTable,
					outboxMessageTable,
				].map((table) =>
					this.db
						.delete(table)
						.where(
							and(
								eq(table.accountConfigId, accountConfigId),
								inList(table.outboxMessageId, outboxMessageIds),
							),
						),
				),
			),
		);
	}

	async createScheduled(
		messages: readonly ScheduledOutboxMessageInput[],
	): Promise<OutboxMessageItem[]> {
		const now = Date.now();
		const rows = messages.map(({ message }) => newRow(message, now));
		const parts = messages.map(({ part }, index) => ({
			...part,
			outboxMessageId: rows[index].outboxMessageId,
			accountConfigId: rows[index].accountConfigId,
			createdAt: now,
			updatedAt: now,
		}));
		const inserts = chunkRows(
			outboxMessageTable,
			rows,
			this.maxBoundParameters,
		).map((chunk) =>
			this.db.insert(outboxMessageTable).values(chunk).returning(),
		);
		const written = await this.batch([
			...inserts,
			...chunkRows(
				outboxSchedulingPartTable,
				parts,
				this.maxBoundParameters,
			).map((chunk) => this.db.insert(outboxSchedulingPartTable).values(chunk)),
		]);
		const stored = new Map(
			(
				written.slice(
					0,
					inserts.length,
				) as (typeof outboxMessageTable.$inferSelect)[][]
			)
				.flat()
				.map((row) => [row.outboxMessageId, rowToOutboxMessage(row)]),
		);
		for (const row of new Map(rows.map((row) => [row.accountId, row])).values())
			await this.takeBackWhenRemoved(row, [...stored.keys()]);
		return rows.map(
			({ outboxMessageId }) => stored.get(outboxMessageId) as OutboxMessageItem,
		);
	}

	/**
	 * The key goes first, so a repeat fails on it and the batch writes nothing.
	 * What a failure looks like differs per database, so the key itself says
	 * whether it was a repeat.
	 */
	async createOnce(
		input: CreateOutboxMessageInput,
		draftKey: string,
	): Promise<OutboxMessageItem | null> {
		const { accountConfigId } = input;
		const now = Date.now();
		const outboxMessageId = deriveKeyedDraftId(accountConfigId, draftKey);
		const [row] = await this.batch([
			this.db
				.insert(outboxDraftKeyTable)
				.values({ outboxMessageId, accountConfigId, createdAt: now }),
			this.db
				.insert(outboxMessageTable)
				.values(newRow(input, now, outboxMessageId))
				.returning(),
		] as const).then(
			([, made]) => made,
			async (error: unknown) => {
				const used = await this.db
					.select()
					.from(outboxDraftKeyTable)
					.where(eq(outboxDraftKeyTable.outboxMessageId, outboxMessageId));
				if (used.length === 0) throw error;
				return this.db
					.select()
					.from(outboxMessageTable)
					.where(eq(outboxMessageTable.outboxMessageId, outboxMessageId));
			},
		);
		if (!row) return null;
		await this.takeBackWhenRemoved(row, [outboxMessageId]);
		return rowToOutboxMessage(row);
	}

	async get(
		accountConfigId: string,
		outboxMessageId: string,
		mode?: "read" | "act",
	): Promise<OutboxMessageItem>;
	async get(
		accountConfigId: string,
		outboxMessageIds: string[],
	): Promise<OutboxMessageItem[]>;
	async get(
		accountConfigId: string,
		outboxMessageId: string | string[],
		mode: "read" | "act" = "read",
	): Promise<OutboxMessageItem | OutboxMessageItem[]> {
		if (Array.isArray(outboxMessageId)) {
			if (outboxMessageId.length === 0) return [];
			const rows = await this.db
				.select()
				.from(outboxMessageTable)
				.where(
					and(
						eq(outboxMessageTable.accountConfigId, accountConfigId),
						inList(outboxMessageTable.outboxMessageId, outboxMessageId),
					),
				);
			return rows.map(rowToOutboxMessage);
		}
		// Fetch unscoped by id so a foreign row can be distinguished from an
		// absent one — mode="act" reports the former as 403, not 404.
		const [row] = await this.db
			.select()
			.from(outboxMessageTable)
			.where(eq(outboxMessageTable.outboxMessageId, outboxMessageId));
		if (!row) {
			throw new NotFoundError(`OutboxMessage not found: ${outboxMessageId}`);
		}
		if (row.accountConfigId !== accountConfigId) {
			if (mode === "act") {
				throw new ForbiddenError(
					`OutboxMessage ${outboxMessageId} not in account config`,
				);
			}
			throw new NotFoundError(`OutboxMessage not found: ${outboxMessageId}`);
		}
		return rowToOutboxMessage(row);
	}

	async update(
		accountConfigId: string,
		outboxMessageId: string,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem> {
		const [row] = await this.applyUpdate(
			accountConfigId,
			outboxMessageId,
			input,
		);
		if (!row)
			throw new NotFoundError(`OutboxMessage not found: ${outboxMessageId}`);
		return rowToOutboxMessage(row);
	}

	async updateIfStatus(
		accountConfigId: string,
		outboxMessageId: string,
		expected: OutboxMessageItem["status"],
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null> {
		const [row] = await this.applyUpdate(
			accountConfigId,
			outboxMessageId,
			input,
			eq(outboxMessageTable.status, expected),
		);
		// No row means the status moved or the row went away — both say another
		// writer got there first, which is the caller's answer rather than an
		// error here.
		return row ? rowToOutboxMessage(row) : null;
	}

	async updateIfUnchanged(
		accountConfigId: string,
		read: Pick<OutboxMessageItem, "outboxMessageId" | "status" | "updatedAt">,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null> {
		const [row] = await this.applyUpdate(
			accountConfigId,
			read.outboxMessageId,
			input,
			and(
				eq(outboxMessageTable.status, read.status),
				eq(outboxMessageTable.updatedAt, read.updatedAt),
			),
		);
		return row ? rowToOutboxMessage(row) : null;
	}

	async updateIfClaimed(
		accountConfigId: string,
		outboxMessageId: string,
		claimedAt: number,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null> {
		const { status, updatedAt } = outboxMessageTable;
		const isGivenBack = input.status === OutboxMessageStatus.queued;
		const isRefused =
			isGivenBack ||
			input.status === OutboxMessageStatus.failed ||
			input.status === OutboxMessageStatus.blocked;
		const [row] = await this.applyUpdate(
			accountConfigId,
			outboxMessageId,
			input,
			and(
				eq(outboxMessageTable.claimedAt, claimedAt),
				isNull(outboxMessageTable.sentAt),
				or(
					isGivenBack ? undefined : eq(status, OutboxMessageStatus.unfiled),
					// A version from before `claimedAt` claims without writing it, and then
					// the row still has the one of an earlier send.
					and(
						eq(status, OutboxMessageStatus.sending),
						eq(updatedAt, claimedAt),
					),
				),
			),
			isRefused ? claimedAt : undefined,
		);
		return row ? rowToOutboxMessage(row) : null;
	}

	private async applyUpdate(
		accountConfigId: string,
		outboxMessageId: string,
		input: UpdateOutboxMessageInput,
		expected?: SQL,
		refusedClaim?: number,
	): Promise<(typeof outboxMessageTable.$inferSelect)[]> {
		const updates: Partial<typeof outboxMessageTable.$inferInsert> = {};
		if (input.status !== undefined) updates.status = input.status;
		if (input.lastError !== undefined) updates.lastError = input.lastError;
		if (input.lastSmtpCode !== undefined)
			updates.lastSmtpCode = input.lastSmtpCode;
		if (input.sentAt !== undefined) updates.sentAt = input.sentAt;
		if (input.smtpMessageId !== undefined)
			updates.smtpMessageId = input.smtpMessageId;
		if (input.appendedUid !== undefined)
			updates.appendedUid = input.appendedUid;
		if (input.toAddresses !== undefined)
			updates.toAddresses = input.toAddresses;
		if (input.ccAddresses !== undefined)
			updates.ccAddresses = input.ccAddresses;
		if (input.bccAddresses !== undefined)
			updates.bccAddresses = input.bccAddresses;
		if (input.subject !== undefined) updates.subject = input.subject;
		if (input.textBody !== undefined) updates.textBody = input.textBody;
		if (input.htmlBody !== undefined) updates.htmlBody = input.htmlBody;
		if (input.missingOriginalId !== undefined)
			updates.missingOriginalId = input.missingOriginalId;
		if (input.inReplyTo !== undefined) updates.inReplyTo = input.inReplyTo;
		if (input.references !== undefined) updates.references = input.references;

		const updatedAt = sql`max(${outboxMessageTable.updatedAt} + 1, ${Date.now()})`;
		const rows = await this.db
			.update(outboxMessageTable)
			.set({
				...updates,
				...claimAfter(input.status, updatedAt),
				...arrivalAfter(input.status, updatedAt, refusedClaim),
				updatedAt,
			})
			.where(
				and(
					eq(outboxMessageTable.accountConfigId, accountConfigId),
					eq(outboxMessageTable.outboxMessageId, outboxMessageId),
					expected,
				),
			)
			.returning();
		return rows;
	}

	/** The row and its scheduling part go together, or neither does. */
	async delete(
		accountConfigId: string,
		outboxMessageId: string,
	): Promise<void> {
		await this.deleteMany(accountConfigId, [outboxMessageId]);
	}

	async deleteMany(
		accountConfigId: string,
		outboxMessageIds: string[],
		status?: OutboxMessageItem["status"],
	): Promise<void> {
		if (outboxMessageIds.length === 0) return;
		await this.batch([
			this.db
				.delete(outboxMessageTable)
				.where(
					and(
						eq(outboxMessageTable.accountConfigId, accountConfigId),
						inList(outboxMessageTable.outboxMessageId, outboxMessageIds),
						status &&
							and(
								eq(outboxMessageTable.status, status),
								isNull(outboxMessageTable.mayHaveArrivedAt),
							),
					),
				),
			this.db
				.delete(outboxSchedulingPartTable)
				.where(
					and(
						eq(outboxSchedulingPartTable.accountConfigId, accountConfigId),
						inList(outboxSchedulingPartTable.outboxMessageId, outboxMessageIds),
						notExists(
							this.db
								.select()
								.from(outboxMessageTable)
								.where(
									eq(
										outboxMessageTable.outboxMessageId,
										outboxSchedulingPartTable.outboxMessageId,
									),
								),
						),
					),
				),
		]);
	}

	async listByAccount(
		accountId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<OutboxMessageItem>> {
		return this.listByAccounts([accountId], options);
	}

	async listByAccounts(
		accountIds: string[],
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<OutboxMessageItem>> {
		const limit = options?.limit ?? 100;
		if (accountIds.length === 0) return resultList([], limit);

		const cursor = options?.continuationToken
			? decodeToken(options.continuationToken)
			: undefined;
		const after = cursor
			? {
					createdAt: cursor.createdAt as number,
					outboxMessageId: cursor.outboxMessageId as string,
				}
			: undefined;

		const rows = await this.db
			.select()
			.from(outboxMessageTable)
			.where(
				and(
					inList(outboxMessageTable.accountId, accountIds),
					after
						? or(
								lt(outboxMessageTable.createdAt, after.createdAt),
								and(
									eq(outboxMessageTable.createdAt, after.createdAt),
									lt(outboxMessageTable.outboxMessageId, after.outboxMessageId),
								),
							)
						: undefined,
				),
			)
			.orderBy(
				desc(outboxMessageTable.createdAt),
				desc(outboxMessageTable.outboxMessageId),
			)
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const items = rows.slice(0, limit).map(rowToOutboxMessage);
		const lastItem = items[items.length - 1];
		return resultList(
			items,
			limit,
			hasMore && lastItem
				? {
						createdAt: lastItem.createdAt,
						outboxMessageId: lastItem.outboxMessageId,
					}
				: undefined,
		);
	}

	async listByStatus(
		accountId: string,
		status: OutboxMessageItem["status"],
	): Promise<OutboxMessageItem[]> {
		const rows = await this.db
			.select()
			.from(outboxMessageTable)
			.where(
				and(
					eq(outboxMessageTable.accountId, accountId),
					eq(outboxMessageTable.status, status),
				),
			);
		return rows.map(rowToOutboxMessage);
	}

	/**
	 * A message that moved to an account that was removed meanwhile goes back, because
	 * the account that it came from can stay. The clean-up of that account can have
	 * taken it along by then, so it is written again and not moved.
	 */
	async moveToAccount(
		accountConfigId: string,
		draft: OutboxMessageItem,
		move: OutboxMessageMove,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null> {
		const { outboxMessageId, accountId, fromAddress, messageIdValue } = draft;
		const held = await this.db
			.select()
			.from(outboxAttachmentTable)
			.where(eq(outboxAttachmentTable.outboxMessageId, outboxMessageId));
		const moved = await this.move(accountConfigId, draft, move, input);
		if (!moved) return null;
		await takeBackWhenRemoved(this.app, moved.accountId, async () => {
			const isMoved = eq(
				outboxMessageTable.outboxMessageId,
				moved.outboxMessageId,
			);
			const isNotSent = notExists(
				this.db
					.select()
					.from(outboxMessageTable)
					.where(and(isMoved, ne(outboxMessageTable.status, moved.status))),
			);
			const kept = held.filter((file) =>
				move.files.some(
					({ outboxAttachmentId, storageKey }) =>
						outboxAttachmentId === file.outboxAttachmentId && storageKey,
				),
			);
			await this.batch([
				this.db
					.delete(outboxAttachmentTable)
					.where(
						eq(outboxAttachmentTable.outboxMessageId, moved.outboxMessageId),
					),
				insertWhere(this.db, outboxAttachmentTable, kept, isNotSent),
				insertWhere(
					this.db,
					outboxMessageTable,
					[
						{
							...moved,
							outboxMessageId,
							accountId,
							fromAddress,
							messageIdValue,
						},
					],
					isNotSent,
				),
				this.db.delete(outboxMessageTable).where(isMoved),
			]);
			await this.takeBackWhenRemoved(draft, [outboxMessageId]);
		});
		return moved;
	}

	private async move(
		accountConfigId: string,
		{
			outboxMessageId,
			updatedAt,
		}: Pick<OutboxMessageItem, "outboxMessageId" | "updatedAt">,
		{ files, ...identity }: OutboxMessageMove,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null> {
		const now = Date.now();
		const underOldId = and(
			eq(outboxAttachmentTable.accountConfigId, accountConfigId),
			eq(outboxAttachmentTable.outboxMessageId, outboxMessageId),
		);
		const isSeen = inList(
			outboxAttachmentTable.outboxAttachmentId,
			files.map((file) => file.outboxAttachmentId),
		);
		// The id is new, so its row is there only when the first statement matched.
		const messageMoved = exists(
			this.db
				.select()
				.from(outboxMessageTable)
				.where(
					eq(outboxMessageTable.outboxMessageId, identity.outboxMessageId),
				),
		);
		const [rows] = await this.batch([
			this.db
				.update(outboxMessageTable)
				.set({
					...input,
					...identity,
					updatedAt: sql`max(${outboxMessageTable.updatedAt} + 1, ${now})`,
				})
				.where(
					and(
						eq(outboxMessageTable.accountConfigId, accountConfigId),
						eq(outboxMessageTable.outboxMessageId, outboxMessageId),
						eq(outboxMessageTable.updatedAt, updatedAt),
						inArray(outboxMessageTable.status, [
							OutboxMessageStatus.draft,
							OutboxMessageStatus.failed,
							OutboxMessageStatus.blocked,
						]),
						isNull(outboxMessageTable.mayHaveArrivedAt),
						notExists(
							this.db
								.select()
								.from(outboxAttachmentTable)
								.where(and(underOldId, not(isSeen))),
						),
					),
				)
				.returning(),
			...files.flatMap(({ outboxAttachmentId, storageKey }) =>
				storageKey === undefined
					? []
					: this.db
							.update(outboxAttachmentTable)
							.set({
								outboxMessageId: identity.outboxMessageId,
								accountId: identity.accountId,
								storageKey,
								updatedAt: now,
							})
							.where(
								and(
									underOldId,
									eq(
										outboxAttachmentTable.outboxAttachmentId,
										outboxAttachmentId,
									),
									messageMoved,
								),
							),
			),
			this.db
				.delete(outboxAttachmentTable)
				.where(and(underOldId, messageMoved)),
		] as const);
		const [row] = rows;
		return row ? rowToOutboxMessage(row) : null;
	}
}
