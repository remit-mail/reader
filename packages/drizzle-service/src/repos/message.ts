import {
	type CreateMessageInput,
	type IdentityCandidate,
	type IMessageRepository,
	type MailPlace,
	type MessageDescription,
	type MessageItem,
	type MoveReason,
	NOT_CHECKED,
	type PlacementPredicate,
	type RemovedMail,
	type RowPlacement,
	readClassifierLabelCounts,
	readSpamDayCounts,
	readSpamScoreBands,
	readStoredClassifierScores,
	readStoredSpamVerdict,
	type ServerFlagsWrite,
	type SightedMailWrite,
	SPAM_SCORE_BAND_WIDTH,
} from "@remit/data-ports";
import { decodeToken, encodeToken } from "@remit/data-ports/continuation-token";
import {
	CalendarSuggestionState,
	MailboxSyncStatus,
	SyncWarningStage,
} from "@remit/domain-enums";
import {
	and,
	asc,
	type Column,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	ne,
	not,
	notExists,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias, union, unionAll } from "drizzle-orm/sqlite-core";
import type { SqliteBatchItem, WriteBatch } from "../batch.js";
import { chunk, chunkRows } from "../bound-parameters.js";
import type { RepositoryDb, SqliteStore } from "../db.js";
import {
	CreateFailedConflictError,
	isUniqueViolation,
	NotFoundError,
} from "../error.js";
import {
	bodyPartId as deriveBodyPartId,
	bodyPartParameterId as deriveBodyPartParameterId,
	envelopeAddressId as deriveEnvelopeAddressId,
	envelopeId as deriveEnvelopeId,
	messageFlagId as deriveMessageFlagId,
	messageReferenceId as deriveMessageReferenceId,
	rootBodyPartId as deriveRootBodyPartId,
} from "../id.js";
import { resultList } from "../pagination.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { messageFlagPushTable } from "../schema/i4-message-flag-push.js";
import { messagePlacementMoveTable } from "../schema/i4-message-placement-move.js";
import {
	bodyPartParameterTable,
	bodyPartTable,
	bodyStructureRefetchTable,
	envelopeAddressTable,
	envelopeTable,
	messageFlagTable,
	messageReferenceTable,
	messageSearchTextTable,
	messageTable,
	rawMessageStorageTable,
} from "../schema/message-data.js";
import { quarantineTable } from "../schema/quarantine.js";
import { syncWarningTable } from "../schema/sync-warning.js";
import { threadMessageTable } from "../schema/thread-message.js";
import { calendarSuggestionTable, messageLabelTable } from "../schema.js";
import type { SearchIndex } from "../search/thread-message-search.js";
import { inList, pairInList } from "./in-list.js";
import { hasNoFolder, readMailWithoutFolder } from "./mail-without-folder.js";
import {
	toBodyPartItems,
	toBodyPartParameterItem,
	toEnvelopeAddressItem,
	toEnvelopeItem,
	toMessageReferenceItem,
	toRawMessageStorageItem,
} from "./mappers.js";
import { MessageLabelRepo } from "./message-label.js";
import type { MessageObjects } from "./message-objects.js";
import { insertWhere, sightedMailStatements } from "./sighted-mail.js";
import { isFolderHere } from "./still-there.js";

type DB = RepositoryDb;

function toMessageItem(row: typeof messageTable.$inferSelect): MessageItem {
	return {
		messageId: row.messageId,
		mailboxId: row.mailboxId,
		uid: row.uid,
		sequenceNumber: row.sequenceNumber,
		rfc822Size: row.rfc822Size,
		internalDate: row.internalDate,
		envelopeId: row.envelopeId,
		rootBodyPartId: row.rootBodyPartId,
		status: row.status,
		abandonedMutation: row.abandonedMutation,
		syncStatus: row.syncStatus,
		category: row.category,
		classificationState: row.classificationState,
		hasListUnsubscribe: row.hasListUnsubscribe,
		movedByRemit: row.movedByRemit,
		classifierScores: readStoredClassifierScores(row.classifierScores),
		spamVerdict: readStoredSpamVerdict(row.spamVerdict),
		spamCleared: row.spamCleared,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(row.bodyStorageKey !== null
			? { bodyStorageKey: row.bodyStorageKey }
			: {}),
		...(row.contentHash !== null ? { contentHash: row.contentHash } : {}),
		...(row.originalMailboxId !== null
			? { originalMailboxId: row.originalMailboxId }
			: {}),
		...(row.originalUid !== null ? { originalUid: row.originalUid } : {}),
		...(row.authenticity !== null
			? { authenticity: row.authenticity as MessageItem["authenticity"] }
			: {}),
		...(row.authResult !== null
			? { authResult: row.authResult as MessageItem["authResult"] }
			: {}),
		...(row.providerSpam !== null
			? { providerSpam: row.providerSpam as MessageItem["providerSpam"] }
			: {}),
		...(row.placementVerdict !== null
			? {
					placementVerdict:
						row.placementVerdict as MessageItem["placementVerdict"],
				}
			: {}),
		...(row.filterMove !== null
			? { filterMove: row.filterMove as MessageItem["filterMove"] }
			: {}),
		...(row.placementDecidedAt !== null
			? { placementDecidedAt: row.placementDecidedAt }
			: {}),
		...(row.spamReport !== null
			? { spamReport: row.spamReport as MessageItem["spamReport"] }
			: {}),
	};
}

export type SubtreeDb = Pick<RepositoryDb, "delete" | "select">;

export type SubtreeGuard = (messageId: Column) => SQL;

export const MAIL_DELETE_BATCH_SIZE = 100;

/**
 * The statements that delete a message and its whole per-message subtree by
 * message id: the child tables, then the message row. The caller runs them as
 * one batch so the subtree goes atomically. `removed` and `removedParts` read
 * the message and body-part rows the batch deletes; they go first, so they see
 * them under the same guard. `guard` rides every statement on that
 * statement's own `messageId` column, so a guard that reads the message row
 * holds until the last statement removes it.
 */
export function deleteMessageSubtree(
	db: SubtreeDb,
	messageIds: readonly string[],
	guard?: SubtreeGuard,
) {
	const removed = db
		.select({
			messageId: messageTable.messageId,
			bodyStorageKey: messageTable.bodyStorageKey,
			accountConfigId: threadMessageTable.accountConfigId,
			accountId: mailboxTable.accountId,
		})
		.from(messageTable)
		.leftJoin(
			threadMessageTable,
			eq(threadMessageTable.messageId, messageTable.messageId),
		)
		.leftJoin(mailboxTable, eq(mailboxTable.mailboxId, messageTable.mailboxId))
		.where(
			and(
				inList(messageTable.messageId, messageIds),
				guard?.(messageTable.messageId),
			),
		);
	const removedParts = db
		.select({
			messageId: bodyPartTable.messageId,
			partPath: bodyPartTable.partPath,
		})
		.from(bodyPartTable)
		.where(
			and(
				inList(bodyPartTable.messageId, messageIds),
				guard?.(bodyPartTable.messageId),
			),
		);
	if (messageIds.length === 0) {
		return { removed, removedParts, statements: [] };
	}
	const statements: SqliteBatchItem[] = [
		db
			.delete(messageFlagTable)
			.where(
				and(
					inList(messageFlagTable.messageId, messageIds),
					guard?.(messageFlagTable.messageId),
				),
			),
		db
			.delete(messageReferenceTable)
			.where(
				and(
					inList(messageReferenceTable.messageId, messageIds),
					guard?.(messageReferenceTable.messageId),
				),
			),
		db
			.delete(envelopeAddressTable)
			.where(
				and(
					inList(envelopeAddressTable.messageId, messageIds),
					guard?.(envelopeAddressTable.messageId),
				),
			),
		db
			.delete(bodyPartParameterTable)
			.where(
				and(
					inList(bodyPartParameterTable.messageId, messageIds),
					guard?.(bodyPartParameterTable.messageId),
				),
			),
		db
			.delete(rawMessageStorageTable)
			.where(
				and(
					inList(rawMessageStorageTable.messageId, messageIds),
					guard?.(rawMessageStorageTable.messageId),
				),
			),
		db
			.delete(bodyPartTable)
			.where(
				and(
					inList(bodyPartTable.messageId, messageIds),
					guard?.(bodyPartTable.messageId),
				),
			),
		db
			.delete(bodyStructureRefetchTable)
			.where(
				and(
					inList(bodyStructureRefetchTable.messageId, messageIds),
					guard?.(bodyStructureRefetchTable.messageId),
				),
			),
		db
			.delete(messageSearchTextTable)
			.where(
				and(
					inList(messageSearchTextTable.messageId, messageIds),
					guard?.(messageSearchTextTable.messageId),
				),
			),
		db
			.delete(messagePlacementMoveTable)
			.where(
				and(
					inList(messagePlacementMoveTable.messageId, messageIds),
					guard?.(messagePlacementMoveTable.messageId),
				),
			),
		db
			.delete(messageFlagPushTable)
			.where(
				and(
					inList(messageFlagPushTable.messageId, messageIds),
					guard?.(messageFlagPushTable.messageId),
				),
			),
		db
			.delete(envelopeTable)
			.where(
				and(
					inList(envelopeTable.messageId, messageIds),
					guard?.(envelopeTable.messageId),
				),
			),
		db
			.delete(messageTable)
			.where(
				and(
					inList(messageTable.messageId, messageIds),
					guard?.(messageTable.messageId),
				),
			),
	];
	return { removed, removedParts, statements };
}

/**
 * The WHERE terms of a placement transition (imap-mutations R3). A field the
 * caller left out is a field it did not read, so it constrains nothing; a field
 * given as a list matches any of the states that share one column value.
 */
const isList = <T>(value: T | readonly T[]): value is readonly T[] =>
	Array.isArray(value);

const oneOf = <T>(value: T | readonly T[]): T[] =>
	isList(value) ? [...value] : [value];

const placementTerms = (expected: PlacementPredicate): SQL[] => {
	const terms: SQL[] = [];
	if (expected.status !== undefined) {
		terms.push(inArray(messageTable.status, oneOf(expected.status)));
	}
	if (expected.syncStatus !== undefined) {
		terms.push(inArray(messageTable.syncStatus, oneOf(expected.syncStatus)));
	}
	if (expected.abandonedMutation !== undefined) {
		terms.push(eq(messageTable.abandonedMutation, expected.abandonedMutation));
	}
	if (expected.mailboxId !== undefined) {
		terms.push(eq(messageTable.mailboxId, expected.mailboxId));
	}
	if (expected.uid !== undefined) {
		terms.push(eq(messageTable.uid, expected.uid));
	}
	if (expected.originalMailboxId !== undefined) {
		terms.push(
			expected.originalMailboxId === null
				? isNull(messageTable.originalMailboxId)
				: eq(messageTable.originalMailboxId, expected.originalMailboxId),
		);
	}
	if (expected.stayingMailboxIds) {
		terms.push(
			sql`NOT EXISTS (SELECT 1 FROM ${mailboxTable} WHERE ${inArray(mailboxTable.mailboxId, [...expected.stayingMailboxIds])} AND ${mailboxTable.syncStatus} = ${MailboxSyncStatus.deleting})`,
		);
	}
	return terms;
};

/** A copy that was not made is not about where the mail is, so no move ends it. */
const noneButCopy = sql`case when ${messageTable.abandonedMutation} = 'copy' then 'copy' else 'none' end`;

/** `lacksSource` of the mailbox service: a move that does not say which folder it left. */
const lacksSource = and(
	eq(messageTable.status, "moving"),
	isNull(messageTable.originalMailboxId),
) as SQL;

/**
 * The row's UID is one of its own folder, not of the folder it is moving out of,
 * and not one of a folder nobody knows.
 */
export const ownsItsUid = and(
	not(lacksSource),
	or(
		isNull(messageTable.originalUid),
		ne(messageTable.originalUid, messageTable.uid),
		isNull(messageTable.originalMailboxId),
		eq(messageTable.originalMailboxId, messageTable.mailboxId),
	),
) as SQL;

export const standsIn = (mailboxId: string) =>
	and(eq(messageTable.mailboxId, mailboxId), ownsItsUid);

/**
 * A move or delete of our own is taking the row out of this folder, and its UID
 * is still one of this folder. The states are literals so that SQLite can read
 * the partial index on pending placements.
 */
export const isLeaving = (mailboxId: string) =>
	and(
		sql`${messageTable.status} IN ('moving', 'deleting')`,
		eq(messageTable.originalMailboxId, mailboxId),
		eq(messageTable.originalUid, messageTable.uid),
		ne(messageTable.mailboxId, mailboxId),
	);

/**
 * What identifies a stored mail. A row that a save left half-way, or that a
 * permanent delete of an earlier release took off the list, has its envelope and
 * no listing.
 */
const mailFacts = {
	messageIdHeader: sql<
		string | null
	>`coalesce(${threadMessageTable.messageIdHeader}, ${envelopeTable.messageIdValue})`,
	sentDate: sql<
		number | null
	>`coalesce(${threadMessageTable.sentDate}, ${envelopeTable.dateValue})`,
	fromEmail: sql<
		string | null
	>`coalesce(${threadMessageTable.fromEmail}, (select ${envelopeAddressTable.normalizedEmail} from ${envelopeAddressTable} where ${envelopeAddressTable.messageId} = ${messageTable.messageId} and ${envelopeAddressTable.addressRole} = 'from' and ${envelopeAddressTable.addressOrder} = 0))`,
	subject: sql<
		string | null
	>`coalesce(${threadMessageTable.subject}, ${envelopeTable.subject})`,
	dateRaw: sql<string | null>`${envelopeTable.dateRaw}`,
};

const toMailFacts = (
	row: {
		[Fact in keyof typeof mailFacts]: string | number | null;
	},
) => ({
	messageIdHeader: (row.messageIdHeader as string | null) ?? undefined,
	sentDate: (row.sentDate as number | null) ?? undefined,
	fromEmail: (row.fromEmail as string | null) ?? undefined,
	subject: (row.subject as string | null) ?? undefined,
	dateRaw: (row.dateRaw as string | null) ?? undefined,
});

const RENUMBER_BATCH_SIZE = 500;
const REBUILD_PAGE_SIZE = 1000;
const MAIL_ERASE_BATCH_SIZE = 500;

/**
 * A change of the mail waits for the server's answer. Written as the partial index
 * `message_by_pending_placement` has it, with literals, or SQLite doesn't read that.
 */
const isWaiting = sql`${messageTable.status} IN ('moving', 'deleting')`;

const waitsUnlessIn = (mailboxId: string): SQL =>
	sql`case when ${messageTable.mailboxId} = ${mailboxId} then 'active' else 'moving' end`;

const unplacedJunkTerms = (junkMailboxId: string): SQL[] => [
	eq(messageTable.mailboxId, junkMailboxId),
	eq(messageTable.status, "active"),
	isNull(messageTable.spamReport),
	isNull(messageTable.originalMailboxId),
	eq(messageTable.movedByRemit, false),
];

/**
 * The rows `listStrandedPlacements` returns: `moving` or `deleting`, unwritten since `untouchedSince`.
 * SQLite reads the partial index `message_by_pending_placement` only when the
 * query repeats the index's own predicate as literals, never as bound values.
 */
export const strandedPlacementCondition = (
	mailboxIds: readonly string[],
	untouchedSince: number,
): SQL =>
	and(
		sql`${messageTable.status} IN ('moving', 'deleting')`,
		lt(messageTable.updatedAt, untouchedSince),
		or(
			and(
				eq(messageTable.status, "moving"),
				or(
					inList(messageTable.originalMailboxId, mailboxIds),
					// Without its source folder, only the destination says whose move it is.
					and(
						inList(messageTable.mailboxId, mailboxIds),
						sql`not exists (select 1 from ${mailboxTable} where ${mailboxTable.mailboxId} = ${messageTable.originalMailboxId} and ${isFolderHere})`,
					),
				),
				isNotNull(messageTable.originalUid),
			),
			and(
				eq(messageTable.status, "deleting"),
				inList(messageTable.mailboxId, mailboxIds),
			),
			and(lacksSource, inList(messageTable.mailboxId, mailboxIds)),
		),
	) ?? sql`0`;

export class DrizzleMessageRepository implements IMessageRepository {
	private readonly db: DB;
	private readonly batch: WriteBatch;
	private readonly maxBoundParameters: number;

	constructor(
		store: SqliteStore<Record<string, unknown>>,
		private search: SearchIndex,
		private messageObjects: MessageObjects,
	) {
		this.db = store.db;
		this.batch = store.batch;
		this.maxBoundParameters = store.maxBoundParameters;
	}

	private rowOf(input: CreateMessageInput) {
		const now = Date.now();
		return {
			messageId: input.messageId,
			mailboxId: input.mailboxId,
			uid: input.uid,
			sequenceNumber: input.sequenceNumber,
			rfc822Size: input.rfc822Size,
			internalDate: input.internalDate,
			envelopeId: deriveEnvelopeId(input.messageId),
			rootBodyPartId: deriveRootBodyPartId(input.messageId),
			status: input.status ?? ("active" as const),
			syncStatus: input.syncStatus ?? ("pending" as const),
			category: input.category ?? ("uncategorized" as const),
			classificationState:
				input.classificationState ?? ("NotExamined" as const),
			hasListUnsubscribe: input.hasListUnsubscribe ?? false,
			movedByRemit: input.movedByRemit ?? false,
			classifierScores: input.classifierScores ?? [],
			spamVerdict: input.spamVerdict ?? NOT_CHECKED,
			spamCleared: input.spamCleared ?? false,
			bodyStorageKey: input.bodyStorageKey ?? null,
			contentHash: input.contentHash ?? null,
			originalMailboxId: input.originalMailboxId ?? null,
			originalUid: input.originalUid ?? null,
			authenticity: input.authenticity ?? null,
			authResult: input.authResult ?? null,
			providerSpam: input.providerSpam ?? null,
			placementVerdict: input.placementVerdict ?? null,
			filterMove: input.filterMove ?? null,
			placementDecidedAt: input.placementDecidedAt ?? null,
			spamReport: input.spamReport ?? null,
			createdAt: now,
			updatedAt: now,
		};
	}

	async create(input: CreateMessageInput): Promise<MessageItem> {
		const row = this.rowOf(input);

		// Faithful to ElectroDB message.create: a duplicate messageId raises a
		// unique-constraint violation, surfaced as the domain conflict error.
		try {
			await this.db.insert(messageTable).values(row);
		} catch (error) {
			if (isUniqueViolation(error)) {
				throw new CreateFailedConflictError("Message", input);
			}
			throw error;
		}

		return this.get(input.messageId);
	}

	upsert(input: CreateMessageInput): Promise<MessageItem> {
		return this.upsertWithStatus(input).then((result) => result.item);
	}

	async upsertWithStatus(
		input: CreateMessageInput,
	): Promise<{ item: MessageItem; created: boolean }> {
		const [inserted] = await this.db
			.insert(messageTable)
			.values(this.rowOf(input))
			.onConflictDoNothing({ target: messageTable.messageId })
			.returning();
		if (inserted) return { item: toMessageItem(inserted), created: true };
		return { item: await this.get(input.messageId), created: false };
	}

	async get(messageId: string): Promise<MessageItem>;
	async get(messageIds: string[]): Promise<MessageItem[]>;
	async get(
		messageId: string | string[],
	): Promise<MessageItem | MessageItem[]> {
		if (Array.isArray(messageId)) {
			if (messageId.length === 0) return [];
			const rows = await this.db
				.select()
				.from(messageTable)
				.where(inList(messageTable.messageId, messageId));
			return rows.map(toMessageItem);
		}

		const rows = await this.db
			.select()
			.from(messageTable)
			.where(eq(messageTable.messageId, messageId));
		if (rows.length === 0) {
			throw new NotFoundError(`Message not found: ${messageId}`);
		}
		return toMessageItem(rows[0]);
	}

	async countClassifiedSince(
		mailboxIds: string[],
		since: number,
		utcOffsetMinutes: number,
	): ReturnType<IMessageRepository["countClassifiedSince"]> {
		const mailboxes = inList(messageTable.mailboxId, mailboxIds);
		const examined = and(
			mailboxes,
			gte(messageTable.internalDate, since),
			eq(messageTable.classificationState, "Examined"),
		);

		const byCategory = await this.db
			.select({
				category: messageTable.category,
				count: sql<number>`cast(count(*) as int)`,
			})
			.from(messageTable)
			.where(examined)
			.groupBy(messageTable.category);

		const byLabel = readClassifierLabelCounts(
			await this.db.all(
				sql`select json_extract(score.value, '$.label') as label, count(*) as count from ${messageTable}, json_each(${messageTable.classifierScores}) as score where ${examined} and json_extract(score.value, '$.confident') = 1 group by label`,
			),
		);

		const [reported] = await this.db
			.select({ count: sql<number>`cast(count(*) as int)` })
			.from(messageTable)
			.where(
				and(
					examined,
					isNotNull(messageTable.spamReport),
					sql`json_array_length(${messageTable.classifierScores}) > 0`,
					sql`not exists (select 1 from json_each(${messageTable.classifierScores}) as score where json_extract(score.value, '$.label') in ('Spam', 'Phishing') and json_extract(score.value, '$.confident') = 1)`,
				),
			);
		const checked = sql`${examined} and json_extract(${messageTable.spamVerdict}, '$.state') = 'Checked'`;
		const spamByDay = readSpamDayCounts(
			await this.db.all(
				sql`select date(${messageTable.internalDate} / 1000 + ${utcOffsetMinutes * 60}, 'unixepoch') as date, json_extract(${messageTable.spamVerdict}, '$.action') as action, json_extract(${messageTable.spamVerdict}, '$.kind') as kind, count(*) as count from ${messageTable} where ${checked} and json_extract(${messageTable.spamVerdict}, '$.action') in ('Warn', 'Junk') group by date, action, kind order by date, action, kind`,
			),
		);
		const spamScoreBands = readSpamScoreBands(
			await this.db.all(
				sql`select min(cast(round(json_extract(${messageTable.spamVerdict}, '$.score') / ${SPAM_SCORE_BAND_WIDTH}, 9) as int), ${Math.round(1 / SPAM_SCORE_BAND_WIDTH) - 1}) as band, count(*) as count from ${messageTable} where ${checked} and json_extract(${messageTable.spamVerdict}, '$.decidedBy') = 'Inline' group by band order by band`,
			),
		);
		return {
			byCategory,
			byLabel,
			spamReportedNotJunk: reported.count,
			spamByDay,
			spamScoreBands,
		};
	}

	async describe(messageId: string): Promise<MessageDescription> {
		const [
			messages,
			messageFlags,
			envelopes,
			messageReferences,
			envelopeAddresses,
			bodyParts,
			bodyPartParameters,
			rawMessageStorages,
		] = await Promise.all([
			this.db
				.select()
				.from(messageTable)
				.where(eq(messageTable.messageId, messageId)),
			this.db
				.select()
				.from(messageFlagTable)
				.where(eq(messageFlagTable.messageId, messageId)),
			this.db
				.select()
				.from(envelopeTable)
				.where(eq(envelopeTable.messageId, messageId)),
			this.db
				.select()
				.from(messageReferenceTable)
				.where(eq(messageReferenceTable.messageId, messageId)),
			this.db
				.select()
				.from(envelopeAddressTable)
				.where(eq(envelopeAddressTable.messageId, messageId)),
			this.db
				.select()
				.from(bodyPartTable)
				.where(eq(bodyPartTable.messageId, messageId)),
			this.db
				.select()
				.from(bodyPartParameterTable)
				.where(eq(bodyPartParameterTable.messageId, messageId)),
			this.db
				.select()
				.from(rawMessageStorageTable)
				.where(eq(rawMessageStorageTable.messageId, messageId)),
		]);

		if (messages.length === 0) {
			throw new NotFoundError(`Message not found: ${messageId}`);
		}

		return {
			message: messages.map(toMessageItem),
			messageFlag: messageFlags.map((row) => ({
				messageFlagId: row.messageFlagId,
				messageId: row.messageId,
				flagName: row.flagName,
				setAt: row.setAt,
				createdAt: row.createdAt,
				updatedAt: row.updatedAt,
			})),
			envelope: envelopes.map(toEnvelopeItem),
			messageReference: messageReferences.map(toMessageReferenceItem),
			envelopeAddress: envelopeAddresses.map(toEnvelopeAddressItem),
			bodyPart: toBodyPartItems(bodyParts),
			bodyPartParameter: bodyPartParameters.map(toBodyPartParameterItem),
			rawMessageStorage: rawMessageStorages.map(toRawMessageStorageItem),
		};
	}

	async update(
		messageId: string,
		input: Parameters<IMessageRepository["update"]>[1],
	): ReturnType<IMessageRepository["update"]> {
		const now = Date.now();
		const setValues = {
			...(input.bodyStorageKey !== undefined
				? { bodyStorageKey: input.bodyStorageKey }
				: {}),
			...(input.contentHash !== undefined
				? { contentHash: input.contentHash }
				: {}),
			...(input.category !== undefined ? { category: input.category } : {}),
			...(input.classificationState !== undefined
				? { classificationState: input.classificationState }
				: {}),
			...(input.hasListUnsubscribe !== undefined
				? { hasListUnsubscribe: input.hasListUnsubscribe }
				: {}),
			...(input.movedByRemit !== undefined
				? { movedByRemit: input.movedByRemit }
				: {}),
			...(input.classifierScores !== undefined
				? { classifierScores: input.classifierScores }
				: {}),
			...(input.spamVerdict !== undefined
				? { spamVerdict: input.spamVerdict }
				: {}),
			...(input.spamCleared !== undefined
				? { spamCleared: input.spamCleared }
				: {}),
			...(input.authenticity !== undefined
				? { authenticity: input.authenticity }
				: {}),
			...(input.authResult !== undefined
				? { authResult: input.authResult }
				: {}),
			...(input.providerSpam !== undefined
				? { providerSpam: input.providerSpam }
				: {}),
			...(input.placementVerdict !== undefined
				? { placementVerdict: input.placementVerdict }
				: {}),
			...(input.filterMove !== undefined
				? { filterMove: input.filterMove }
				: {}),
			...(input.placementDecidedAt !== undefined
				? { placementDecidedAt: input.placementDecidedAt }
				: {}),
			...(input.spamReport !== undefined
				? { spamReport: input.spamReport }
				: {}),
			updatedAt: now,
		};

		await this.db
			.update(messageTable)
			.set(setValues)
			.where(eq(messageTable.messageId, messageId));
		return this.get(messageId);
	}

	async clearBodyStorageKey(
		messageId: string,
	): ReturnType<IMessageRepository["clearBodyStorageKey"]> {
		const now = Date.now();
		await this.db
			.update(messageTable)
			.set({ bodyStorageKey: null, updatedAt: now })
			.where(eq(messageTable.messageId, messageId));
		return this.get(messageId);
	}

	async clearSpamReport(
		messageId: string,
	): ReturnType<IMessageRepository["clearSpamReport"]> {
		const now = Date.now();
		await this.db
			.update(messageTable)
			.set({ spamReport: null, updatedAt: now })
			.where(eq(messageTable.messageId, messageId));
		return this.get(messageId);
	}

	async setSearchText(messageId: string, text: string): Promise<void> {
		const now = Date.now();
		// From the message's own row: a text without one is led to by nothing.
		await this.db
			.insert(messageSearchTextTable)
			.select(
				this.db
					.select({
						messageId: messageTable.messageId,
						text: sql<string>`${text}`.as("text"),
						createdAt: sql<number>`${now}`.as("created_at"),
						updatedAt: sql<number>`${now}`.as("updated_at"),
					})
					.from(messageTable)
					.where(eq(messageTable.messageId, messageId)),
			)
			.onConflictDoUpdate({
				target: messageSearchTextTable.messageId,
				set: { text, updatedAt: now },
			});
	}

	async copyMessage(
		sourceMessageId: string,
		input: CreateMessageInput,
	): Promise<{ item: MessageItem; created: boolean }> {
		const targetMessageId = input.messageId;
		const [searchTexts, envelopes, references, addresses, parts, parameters] =
			await Promise.all([
				this.db
					.select({ text: messageSearchTextTable.text })
					.from(messageSearchTextTable)
					.where(eq(messageSearchTextTable.messageId, sourceMessageId)),
				this.db
					.select()
					.from(envelopeTable)
					.where(eq(envelopeTable.messageId, sourceMessageId)),
				this.db
					.select()
					.from(messageReferenceTable)
					.where(eq(messageReferenceTable.messageId, sourceMessageId)),
				this.db
					.select()
					.from(envelopeAddressTable)
					.where(eq(envelopeAddressTable.messageId, sourceMessageId)),
				this.db
					.select()
					.from(bodyPartTable)
					.where(eq(bodyPartTable.messageId, sourceMessageId)),
				this.db
					.select()
					.from(bodyPartParameterTable)
					.where(eq(bodyPartParameterTable.messageId, sourceMessageId)),
			]);

		const now = Date.now();
		const envelopeId = deriveEnvelopeId(targetMessageId);
		const copiedPartIds = new Map(
			parts.map((part) => [
				part.bodyPartId,
				deriveBodyPartId(targetMessageId, part.partPath),
			]),
		);
		const partPaths = new Map(
			parts.map((part) => [part.bodyPartId, part.partPath]),
		);

		const searchTextRows = searchTexts.map((row) => ({
			messageId: targetMessageId,
			text: row.text,
			createdAt: now,
			updatedAt: now,
		}));
		const envelopeRows = envelopes.map((row) => ({
			...row,
			envelopeId,
			messageId: targetMessageId,
			createdAt: now,
			updatedAt: now,
		}));
		const referenceRows = references.map((row) => ({
			...row,
			messageReferenceId: deriveMessageReferenceId(
				targetMessageId,
				row.referenceType,
				row.referenceOrder,
			),
			messageId: targetMessageId,
			envelopeId,
			createdAt: now,
			updatedAt: now,
		}));
		const addressRows = addresses.map((row) => ({
			...row,
			envelopeAddressId: deriveEnvelopeAddressId(
				targetMessageId,
				row.addressRole,
				row.addressOrder,
			),
			messageId: targetMessageId,
			createdAt: now,
			updatedAt: now,
		}));
		const partRows = parts.map((row) => ({
			...row,
			bodyPartId: deriveBodyPartId(targetMessageId, row.partPath),
			messageId: targetMessageId,
			parentBodyPartId:
				row.parentBodyPartId === null
					? null
					: (copiedPartIds.get(row.parentBodyPartId) ?? null),
			createdAt: now,
			updatedAt: now,
		}));
		const parameterRows = parameters.flatMap((row) => {
			const partPath = partPaths.get(row.bodyPartId);
			if (partPath === undefined) return [];
			return [
				{
					...row,
					bodyPartParameterId: deriveBodyPartParameterId(
						targetMessageId,
						partPath,
						row.parameterName,
					),
					messageId: targetMessageId,
					bodyPartId: deriveBodyPartId(targetMessageId, partPath),
					createdAt: now,
					updatedAt: now,
				},
			];
		});

		const insertCopy = this.db
			.insert(messageTable)
			.values(this.rowOf(input))
			.onConflictDoNothing({ target: messageTable.messageId })
			.returning();
		const clones: SqliteBatchItem[] = [
			...searchTextRows.map((row) =>
				this.db
					.insert(messageSearchTextTable)
					.values(row)
					.onConflictDoNothing({ target: messageSearchTextTable.messageId }),
			),
			...chunkRows(envelopeTable, envelopeRows, this.maxBoundParameters).map(
				(slice) =>
					this.db.insert(envelopeTable).values(slice).onConflictDoNothing(),
			),
			...chunkRows(
				messageReferenceTable,
				referenceRows,
				this.maxBoundParameters,
			).map((slice) =>
				this.db
					.insert(messageReferenceTable)
					.values(slice)
					.onConflictDoNothing(),
			),
			...chunkRows(
				envelopeAddressTable,
				addressRows,
				this.maxBoundParameters,
			).map((slice) =>
				this.db
					.insert(envelopeAddressTable)
					.values(slice)
					.onConflictDoNothing(),
			),
			...chunkRows(bodyPartTable, partRows, this.maxBoundParameters).map(
				(slice) =>
					this.db.insert(bodyPartTable).values(slice).onConflictDoNothing(),
			),
			...chunkRows(
				bodyPartParameterTable,
				parameterRows,
				this.maxBoundParameters,
			).map((slice) =>
				this.db
					.insert(bodyPartParameterTable)
					.values(slice)
					.onConflictDoNothing(),
			),
		];
		const [inserted] = await this.batch([insertCopy, ...clones]);
		const [row] = inserted;
		if (row) return { item: toMessageItem(row), created: true };
		return { item: await this.get(targetMessageId), created: false };
	}

	async syncSearch(messageIds: string[]): Promise<void> {
		if (messageIds.length === 0) return;
		const listings = await this.db
			.select({ threadMessageId: threadMessageTable.threadMessageId })
			.from(threadMessageTable)
			.where(inList(threadMessageTable.messageId, messageIds));
		await this.search.sync(listings.map((row) => row.threadMessageId));
	}

	async listMissingSearchText(
		after: string,
		limit: number,
	): ReturnType<IMessageRepository["listMissingSearchText"]> {
		const rows = await this.db
			.select({
				messageId: messageTable.messageId,
				bodyStorageKey: messageTable.bodyStorageKey,
			})
			.from(messageTable)
			.leftJoin(
				messageSearchTextTable,
				eq(messageSearchTextTable.messageId, messageTable.messageId),
			)
			.where(
				and(
					gt(messageTable.messageId, after),
					isNotNull(messageTable.bodyStorageKey),
					isNull(messageSearchTextTable.messageId),
				),
			)
			.orderBy(asc(messageTable.messageId))
			.limit(limit);
		return rows.flatMap((row) =>
			row.bodyStorageKey
				? [{ messageId: row.messageId, bodyStorageKey: row.bodyStorageKey }]
				: [],
		);
	}

	async delete(messageId: string, mail: RemovedMail): Promise<void> {
		await this.deleteMany([messageId], mail);
	}

	private isPlaced(messageId: string, expected: PlacementPredicate): SQL {
		return exists(
			this.db
				.select({ messageId: messageTable.messageId })
				.from(messageTable)
				.where(
					and(
						eq(messageTable.messageId, messageId),
						...placementTerms(expected),
					),
				),
		);
	}

	async deleteIfPlacement(
		messageId: string,
		expected: PlacementPredicate,
		mail: RemovedMail,
	): Promise<boolean> {
		const placed = this.isPlaced(messageId, expected);
		return (await this.removeMessages([messageId], mail, () => placed)) > 0;
	}

	async deleteMany(messageIds: string[], mail: RemovedMail): Promise<void> {
		await this.removeMessages(messageIds, mail);
	}

	/**
	 * What people and filters put on a mail, or answered to it. The listing leads
	 * to the account of an invitation, so this goes before the listing does. The
	 * `+` keeps SQLite on the index by message: by state, it would read every
	 * waiting invitation of the account.
	 */
	private deleteTraces(
		messageIds: readonly string[],
		mail: RemovedMail,
		guard?: SubtreeGuard,
	): SqliteBatchItem[] {
		const invitations = this.db.delete(calendarSuggestionTable).where(
			and(
				sql`(${calendarSuggestionTable.accountConfigId}, ${calendarSuggestionTable.messageId}) in ${this.db
					.select({
						accountConfigId: threadMessageTable.accountConfigId,
						messageId: threadMessageTable.messageId,
					})
					.from(threadMessageTable)
					.where(inList(threadMessageTable.messageId, messageIds))}`,
				mail === "Gone"
					? undefined
					: sql`+${calendarSuggestionTable.state} = ${CalendarSuggestionState.Pending}`,
				guard?.(calendarSuggestionTable.messageId),
			),
		);
		if (mail === "MayReturn") return [invitations];
		return [
			invitations,
			this.db
				.delete(messageLabelTable)
				.where(
					and(
						inList(messageLabelTable.messageId, messageIds),
						guard?.(messageLabelTable.messageId),
					),
				),
		];
	}

	private async removeMessages(
		messageIds: readonly string[],
		mail: RemovedMail,
		guard?: SubtreeGuard,
	): Promise<number> {
		let removedCount = 0;
		for (const batch of chunk(messageIds, MAIL_DELETE_BATCH_SIZE)) {
			const listings = await this.db
				.select({ threadMessageId: threadMessageTable.threadMessageId })
				.from(threadMessageTable)
				.where(inList(threadMessageTable.messageId, batch));
			const subtree = deleteMessageSubtree(this.db, batch, guard);
			const [removed, removedParts] = await this.batch([
				subtree.removed,
				subtree.removedParts,
				...this.deleteTraces(batch, mail, guard),
				this.db
					.delete(threadMessageTable)
					.where(
						and(
							inList(threadMessageTable.messageId, batch),
							guard?.(threadMessageTable.messageId),
						),
					),
				...subtree.statements,
			]);
			await this.search.sync(listings.map((row) => row.threadMessageId));
			await this.messageObjects.reclaim(removed, removedParts);
			removedCount += removed.length;
		}
		return removedCount;
	}

	async listByMailbox(
		mailboxId: string,
		options?: Parameters<IMessageRepository["listByMailbox"]>[1],
	): ReturnType<IMessageRepository["listByMailbox"]> {
		const limit = options?.limit ?? 100;
		const cursor = options?.continuationToken
			? decodeToken(options.continuationToken)
			: undefined;
		const after = cursor
			? { uid: cursor.uid as number, messageId: cursor.messageId as string }
			: undefined;

		const rows = await this.db
			.select()
			.from(messageTable)
			.where(
				and(
					eq(messageTable.mailboxId, mailboxId),
					after
						? or(
								gt(messageTable.uid, after.uid),
								and(
									eq(messageTable.uid, after.uid),
									gt(messageTable.messageId, after.messageId),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(messageTable.uid), asc(messageTable.messageId))
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const items = rows.slice(0, limit).map(toMessageItem);
		const lastItem = items[items.length - 1];
		return resultList(
			items,
			limit,
			hasMore && lastItem
				? { uid: lastItem.uid, messageId: lastItem.messageId }
				: undefined,
		);
	}

	async listAllByMailbox(
		mailboxId: string,
	): ReturnType<IMessageRepository["listAllByMailbox"]> {
		const rows = await this.db
			.select()
			.from(messageTable)
			.where(eq(messageTable.mailboxId, mailboxId))
			.orderBy(asc(messageTable.uid), asc(messageTable.messageId));
		return rows.map(toMessageItem);
	}

	async listByAccounts(
		accountIds: readonly string[],
		options?: Parameters<IMessageRepository["listByAccounts"]>[1],
	): ReturnType<IMessageRepository["listByAccounts"]> {
		const after = options?.continuationToken
			? (decodeToken(options.continuationToken).row as number)
			: 0;
		const row = sql<number>`${messageTable}.rowid`;
		// The CROSS JOIN keeps SQLite walking the messages in this order. It would
		// start at the folders otherwise, and read and sort all mail for each page.
		const rows = await this.db
			.select({
				row,
				messageId: messageTable.messageId,
				threadMessageId: sql<
					string | null
				>`(select ${threadMessageTable.threadMessageId} from ${threadMessageTable} where ${threadMessageTable.messageId} = ${messageTable.messageId} limit 1)`,
				accountId: mailboxTable.accountId,
				mailboxId: messageTable.mailboxId,
				mailboxPath: mailboxTable.fullPath,
				uidValidity: mailboxTable.uidValidity,
				uid: messageTable.uid,
				status: messageTable.status,
				bodyStorageKey: messageTable.bodyStorageKey,
			})
			.from(messageTable)
			.crossJoin(mailboxTable)
			.where(
				and(
					gt(row, after),
					eq(mailboxTable.mailboxId, messageTable.mailboxId),
					inList(mailboxTable.accountId, accountIds),
					isFolderHere,
				),
			)
			.orderBy(row)
			.limit(options?.limit ?? 100);
		const last = rows.at(-1);
		return {
			items: rows.map(
				({ row: _, threadMessageId, bodyStorageKey, ...mail }) => ({
					...mail,
					threadMessageId: threadMessageId ?? undefined,
					bodyStorageKey: bodyStorageKey ?? undefined,
				}),
			),
			continuationToken: last && encodeToken({ row: last.row }),
		};
	}

	async listWithoutFolder(
		{
			accountConfigId,
			accountId,
		}: Parameters<IMessageRepository["listWithoutFolder"]>[0],
		options?: Parameters<IMessageRepository["listWithoutFolder"]>[1],
	): ReturnType<IMessageRepository["listWithoutFolder"]> {
		const { mails, last } = await readMailWithoutFolder(
			this.db,
			{ accountConfigId, accountIds: [accountId] },
			{
				after: options?.continuationToken
					? (decodeToken(options.continuationToken).messageId as string)
					: "",
				limit: options?.limit ?? 1_000,
			},
		);
		return {
			items: mails,
			continuationToken: last && encodeToken({ messageId: last }),
		};
	}

	/** The search documents go first, while the listings still lead to them. */
	async deleteWithoutFolder(messageIds: string[]): Promise<void> {
		const listings = await this.db
			.select({ threadMessageId: threadMessageTable.threadMessageId })
			.from(threadMessageTable)
			.where(inList(threadMessageTable.messageId, messageIds));
		await this.search.remove(listings.map((row) => row.threadMessageId));
		await this.removeMessages(messageIds, "Gone", (messageId) =>
			hasNoFolder(this.db, messageId),
		);
	}

	async listWithoutText(
		{
			accountConfigId,
			accountId,
		}: Parameters<IMessageRepository["listWithoutText"]>[0],
		{
			lateAfterMs,
			limit,
		}: Parameters<IMessageRepository["listWithoutText"]>[1],
	): ReturnType<IMessageRepository["listWithoutText"]> {
		const before = Date.now() - lateAfterMs;
		const uidOnServer = sql`(${messageTable.mailboxId}, ${mailboxTable.uidValidity}, ${messageTable.uid})`;
		const setAside = this.db
			.select({
				mailboxId: quarantineTable.mailboxId,
				uidValidity: quarantineTable.uidValidity,
				uid: quarantineTable.uid,
			})
			.from(quarantineTable)
			.where(eq(quarantineTable.accountConfigId, accountConfigId));
		const warned = alias(messageTable, "warned");
		const notAskedNow = this.db
			.select({
				mailboxId: syncWarningTable.mailboxId,
				uidValidity: syncWarningTable.uidValidity,
				uid: syncWarningTable.uid,
			})
			.from(syncWarningTable)
			.innerJoin(
				warned,
				and(
					eq(warned.mailboxId, syncWarningTable.mailboxId),
					eq(warned.uid, syncWarningTable.uid),
				),
			)
			.where(
				and(
					eq(syncWarningTable.accountConfigId, accountConfigId),
					eq(syncWarningTable.stage, SyncWarningStage.Body),
					or(
						gte(syncWarningTable.createdAt, before),
						and(
							gt(syncWarningTable.attempts, 0),
							gte(
								syncWarningTable.createdAt,
								sql`${warned.createdAt} + ${lateAfterMs}`,
							),
						),
					),
				),
			);
		// The CROSS JOIN keeps SQLite starting at the mail without a text. It would
		// start at the folders otherwise.
		return this.db
			.select({
				messageId: messageTable.messageId,
				mailboxId: messageTable.mailboxId,
				uidValidity: mailboxTable.uidValidity,
				uid: messageTable.uid,
			})
			.from(messageTable)
			.crossJoin(mailboxTable)
			.where(
				and(
					isNull(messageTable.bodyStorageKey),
					eq(messageTable.status, "active"),
					gt(messageTable.uid, 0),
					lt(messageTable.createdAt, before),
					eq(mailboxTable.mailboxId, messageTable.mailboxId),
					eq(mailboxTable.accountId, accountId),
					inArray(mailboxTable.syncStatus, ["synced", "failed"]),
					eq(mailboxTable.cursorState, "normal"),
					eq(mailboxTable.statusRefused, false),
					sql`${uidOnServer} not in ${setAside}`,
					sql`${uidOnServer} not in ${notAskedNow}`,
				),
			)
			.limit(limit);
	}

	async listAllInOrLeaving(
		mailboxId: string,
		uid?: number,
	): Promise<MessageItem[]> {
		const named = uid === undefined ? undefined : eq(messageTable.uid, uid);
		// One OR over both halves reads every message; each half has an index.
		const rows = await unionAll(
			this.db
				.select()
				.from(messageTable)
				.where(and(eq(messageTable.mailboxId, mailboxId), named)),
			this.db
				.select()
				.from(messageTable)
				.where(and(isLeaving(mailboxId), named)),
		);
		return rows.map(toMessageItem);
	}

	async listUids(
		mailboxId: string,
		after: number,
		limit: number,
	): Promise<number[]> {
		const rows = await this.db
			.selectDistinct({ uid: messageTable.uid })
			.from(messageTable)
			.where(
				and(
					standsIn(mailboxId),
					eq(messageTable.status, "active"),
					gt(messageTable.uid, after),
				),
			)
			.orderBy(messageTable.uid)
			.limit(limit);
		return rows.map(({ uid }) => uid);
	}

	async hasPlacementOnTheWay(mailboxId: string): Promise<boolean> {
		const old = await this.db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(
				and(
					sql`${messageTable.status} IN ('moving', 'deleting')`,
					or(
						isLeaving(mailboxId),
						and(eq(messageTable.mailboxId, mailboxId), not(ownsItsUid)),
					),
				),
			)
			.limit(1);
		if (old.length > 0) return true;
		// Not a join: SQLite would begin with the listings of all mail.
		const rows = await this.db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(
				and(
					isWaiting,
					exists(
						this.db
							.select({ one: sql`1` })
							.from(threadMessageTable)
							.where(
								and(
									eq(threadMessageTable.messageId, messageTable.messageId),
									ne(threadMessageTable.mailboxId, messageTable.mailboxId),
									or(
										eq(messageTable.mailboxId, mailboxId),
										eq(threadMessageTable.mailboxId, mailboxId),
									),
								),
							),
					),
				),
			)
			.limit(1);
		return rows.length > 0;
	}

	async listWaitingCopies(accountId: string): Promise<MessageItem[]> {
		const rows = await this.db
			.select()
			.from(messageTable)
			.where(
				and(
					lacksSource,
					eq(messageTable.uid, 0),
					inArray(
						messageTable.mailboxId,
						this.db
							.select({ mailboxId: mailboxTable.mailboxId })
							.from(mailboxTable)
							.where(eq(mailboxTable.accountId, accountId)),
					),
				),
			);
		return rows.map(toMessageItem);
	}

	async claimForErase(
		mailboxId: string,
		rows: Parameters<IMessageRepository["claimForErase"]>[1],
	): Promise<MessageItem[]> {
		const rowsByUid = new Map<number, (typeof rows)[number][]>();
		for (const row of rows) {
			rowsByUid.set(row.uid, [...(rowsByUid.get(row.uid) ?? []), row]);
		}
		const claimed: MessageItem[] = [];
		// By UID, so that all rows of one mail are in one statement.
		for (const batch of chunk([...rowsByUid.keys()], MAIL_ERASE_BATCH_SIZE)) {
			const isAsRead = and(
				eq(messageTable.status, "deleting"),
				pairInList(
					messageTable.messageId,
					messageTable.updatedAt,
					batch
						.flatMap((uid) => rowsByUid.get(uid) ?? [])
						.map((row) => [row.messageId, row.updatedAt] as const),
				),
			) as SQL;
			const uidsOfOthers = (stands: SQL | undefined) =>
				this.db
					.select({ uid: messageTable.uid })
					.from(messageTable)
					.where(
						and(
							stands,
							inList(messageTable.uid, batch),
							ne(messageTable.status, "deleted"),
							not(isAsRead),
						),
					);
			const won = await this.db
				.update(messageTable)
				.set({
					syncStatus: "synced",
					abandonedMutation: "delete",
					updatedAt: Date.now(),
				})
				.where(
					and(
						eq(messageTable.mailboxId, mailboxId),
						inList(messageTable.uid, batch),
						ownsItsUid,
						isAsRead,
						notInArray(messageTable.uid, uidsOfOthers(standsIn(mailboxId))),
						notInArray(messageTable.uid, uidsOfOthers(isLeaving(mailboxId))),
					),
				)
				.returning();
			claimed.push(...won.map(toMessageItem));
		}
		return claimed;
	}

	async deleteErased(
		mailboxId: string,
		rows: Parameters<IMessageRepository["deleteErased"]>[1],
		mail: RemovedMail,
	): Promise<void> {
		for (const batch of chunk(rows, MAIL_DELETE_BATCH_SIZE)) {
			const standing = this.db
				.select({ messageId: messageTable.messageId })
				.from(messageTable)
				.where(
					and(
						standsIn(mailboxId),
						pairInList(
							messageTable.messageId,
							messageTable.uid,
							batch.map(({ messageId, uid }) => [messageId, uid] as const),
						),
					),
				);
			await this.removeMessages(
				batch.map(({ messageId }) => messageId),
				mail,
				(column) => inArray(column, standing),
			);
		}
	}

	async listByUids(mailboxId: string, uids: number[]): Promise<MessageItem[]> {
		const rows = await this.db
			.select()
			.from(messageTable)
			.where(
				and(
					eq(messageTable.mailboxId, mailboxId),
					inList(messageTable.uid, uids),
					ne(messageTable.status, "deleted"),
					ownsItsUid,
				),
			);
		return rows.map(toMessageItem);
	}

	async listActivePlacements(
		mailboxId: string,
		uids: readonly number[],
		limit: number,
	): Promise<RowPlacement[]> {
		return this.db
			.select({
				messageId: messageTable.messageId,
				mailboxId: messageTable.mailboxId,
				uid: messageTable.uid,
				status: messageTable.status,
				syncStatus: messageTable.syncStatus,
				abandonedMutation: messageTable.abandonedMutation,
				listedIn: threadMessageTable.mailboxId,
			})
			.from(messageTable)
			.leftJoin(
				threadMessageTable,
				eq(threadMessageTable.messageId, messageTable.messageId),
			)
			.where(
				and(
					standsIn(mailboxId),
					inList(messageTable.uid, uids),
					eq(messageTable.status, "active"),
				),
			)
			.orderBy(desc(messageTable.uid), desc(sql`${messageTable}.rowid`))
			.limit(limit);
	}

	async listIdentityCandidates(
		accountConfigId: string,
		accountId: string,
		sentDates: number[],
		messageIds: string[],
	): Promise<IdentityCandidate[]> {
		// The wanted values come first in a CROSS JOIN: SQLite keeps that order, and
		// with an IN list it walks every row of the config instead.
		const wanted = (values: readonly (string | number)[]) =>
			sql`json_each(${JSON.stringify(values)}) wanted`;
		const found = union(
			this.db
				.select({ messageId: threadMessageTable.messageId })
				.from(wanted(sentDates))
				.crossJoin(threadMessageTable)
				.where(
					and(
						eq(threadMessageTable.accountConfigId, accountConfigId),
						sql`${threadMessageTable.sentDate} = wanted.value`,
					),
				),
			this.db
				.select({ messageId: messageTable.messageId })
				.from(wanted(messageIds))
				.crossJoin(messageTable)
				.where(sql`${messageTable.messageId} = wanted.value`),
		).as("found");
		const rows = await this.db
			.select({
				message: messageTable,
				facts: mailFacts,
				folder: mailboxTable.syncStatus,
				listedIn: threadMessageTable.mailboxId,
			})
			.from(found)
			.crossJoin(messageTable)
			.leftJoin(
				mailboxTable,
				eq(mailboxTable.mailboxId, messageTable.mailboxId),
			)
			.leftJoin(
				threadMessageTable,
				eq(threadMessageTable.messageId, messageTable.messageId),
			)
			.leftJoin(
				envelopeTable,
				eq(envelopeTable.messageId, messageTable.messageId),
			)
			.where(
				and(
					eq(messageTable.messageId, found.messageId),
					or(
						and(
							eq(mailboxTable.accountId, accountId),
							// A copy that was on its way into a folder that is gone may never
							// settle, and no sighting can wait for it.
							or(
								isFolderHere,
								ne(messageTable.status, "moving"),
								inList(messageTable.messageId, messageIds),
							),
						),
						// Without the row of its folder only the id says whose mail it is.
						and(
							isNull(mailboxTable.mailboxId),
							inList(messageTable.messageId, messageIds),
						),
					),
				),
			);
		const byId = new Map(
			rows.map(({ message, facts, folder, listedIn }) => [
				message.messageId,
				{
					...toMessageItem(message),
					...toMailFacts(facts),
					listedIn: listedIn ?? undefined,
					folderIsGone: folder === null || folder === MailboxSyncStatus.gone,
				},
			]),
		);
		return [...byId.values()];
	}

	async listRowsToRebuild(
		mailboxId: string,
		options?: Parameters<IMessageRepository["listRowsToRebuild"]>[1],
	): ReturnType<IMessageRepository["listRowsToRebuild"]> {
		const limit = options?.limit ?? REBUILD_PAGE_SIZE;
		const after = (
			options?.continuationToken
				? decodeToken(options.continuationToken)
				: { uid: -1, row: 0 }
		) as { uid: number; row: number };
		const row = sql<number>`${messageTable}.rowid`;
		// One OR over these reads every message, and a row value over the UID and the
		// rowid reads all rows without a UID again for each page. Each of the three has
		// an index with its rows in this order.
		const sameUid = and(eq(messageTable.uid, after.uid), gt(row, after.row));
		const pageOf = (half: SQL | undefined, name: string) =>
			this.db
				.select({ uid: messageTable.uid, row: row.as("row") })
				.from(messageTable)
				.where(and(half, ne(messageTable.status, "deleted")))
				.orderBy(asc(messageTable.uid), sql`${row}`)
				.limit(limit)
				.as(name);
		const page = unionAll(
			this.db
				.select()
				.from(pageOf(and(standsIn(mailboxId), sameUid), "same_uid")),
			this.db
				.select()
				.from(
					pageOf(
						and(standsIn(mailboxId), gt(messageTable.uid, after.uid)),
						"standing",
					),
				),
			this.db
				.select()
				.from(
					pageOf(
						and(
							isLeaving(mailboxId),
							or(sameUid, gt(messageTable.uid, after.uid)),
						),
						"leaving",
					),
				),
		)
			.orderBy(sql`1`, sql`2`)
			.limit(limit)
			.as("page");
		const rows = await this.db
			.select({
				row: page.row,
				messageId: messageTable.messageId,
				uid: messageTable.uid,
				internalDate: messageTable.internalDate,
				rfc822Size: messageTable.rfc822Size,
				listing: threadMessageTable.threadMessageId,
				facts: mailFacts,
			})
			.from(page)
			.crossJoin(messageTable)
			.leftJoin(
				threadMessageTable,
				eq(threadMessageTable.messageId, messageTable.messageId),
			)
			.leftJoin(
				envelopeTable,
				eq(envelopeTable.messageId, messageTable.messageId),
			)
			.where(sql`${row} = ${page.row}`)
			.orderBy(asc(page.uid), asc(page.row));
		const byId = new Map(
			rows.map(({ facts, listing, row: _, ...stored }) => [
				stored.messageId,
				{ ...stored, ...toMailFacts(facts), isListed: listing !== null },
			]),
		);
		const last = rows.at(-1);
		return {
			items: [...byId.values()],
			continuationToken:
				last && byId.size === limit
					? encodeToken({ uid: last.uid, row: last.row })
					: undefined,
		};
	}

	async renumberUids(
		mailboxId: string,
		rows: ReadonlyArray<{ messageId: string; uid: number; newUid: number }>,
	): Promise<void> {
		const now = Date.now();
		for (const batch of chunk(rows, RENUMBER_BATCH_SIZE)) {
			const renumbered = sql`(select value->>0 as message_id, value->>1 as uid, value->>2 as new_uid from json_each(${JSON.stringify(
				batch.map(({ messageId, uid, newUid }) => [messageId, uid, newUid]),
			)})) as renumbered`;
			const newUid = sql`renumbered.new_uid`;
			const stillCarriesUid = and(
				sql`${messageTable.messageId} = renumbered.message_id`,
				sql`${messageTable.uid} = renumbered.uid`,
				or(standsIn(mailboxId), isLeaving(mailboxId)),
			);
			await this.batch([
				this.db
					.update(threadMessageTable)
					.set({ uid: newUid, updatedAt: now })
					.from(renumbered)
					.where(
						and(
							sql`${threadMessageTable.messageId} = renumbered.message_id`,
							exists(
								this.db
									.select({ one: sql`1` })
									.from(messageTable)
									.where(stillCarriesUid),
							),
						),
					),
				this.db
					.update(messageTable)
					.set({
						uid: newUid,
						originalUid: sql`case when ${messageTable.originalUid} = renumbered.uid then renumbered.new_uid else ${messageTable.originalUid} end`,
						updatedAt: now,
					})
					.from(renumbered)
					.where(stillCarriesUid),
			]);
		}
	}

	async listStrandedPlacements(
		mailboxIds: readonly string[],
		untouchedSince: number,
	): ReturnType<IMessageRepository["listStrandedPlacements"]> {
		if (mailboxIds.length === 0) return [];
		const rows = await this.db
			.select()
			.from(messageTable)
			.where(strandedPlacementCondition(mailboxIds, untouchedSince))
			.orderBy(asc(messageTable.updatedAt), asc(messageTable.messageId));
		return rows.map(toMessageItem);
	}

	async listSenderJunk(
		junkMailboxId: string,
		fromEmail: string,
		limit: number,
	): ReturnType<IMessageRepository["listSenderJunk"]> {
		const rows = await this.db
			.select()
			.from(messageTable)
			.where(
				and(
					...unplacedJunkTerms(junkMailboxId),
					exists(
						this.db
							.select({ one: sql`1` })
							.from(envelopeAddressTable)
							.where(
								and(
									eq(envelopeAddressTable.messageId, messageTable.messageId),
									eq(envelopeAddressTable.addressRole, "from"),
									eq(envelopeAddressTable.normalizedEmail, fromEmail),
								),
							),
					),
				),
			)
			.orderBy(desc(messageTable.uid))
			.limit(limit);
		return rows.map(toMessageItem);
	}

	async recordPlacementIf(
		messageId: string,
		expected: PlacementPredicate,
		decided: Parameters<IMessageRepository["recordPlacementIf"]>[2],
	): Promise<boolean> {
		const rows = await this.db
			.update(messageTable)
			.set({
				...(decided.placementDecidedAt !== undefined
					? { placementDecidedAt: decided.placementDecidedAt }
					: {}),
				...(decided.placementVerdict !== undefined
					? { placementVerdict: decided.placementVerdict }
					: {}),
				updatedAt: Date.now(),
			})
			.where(
				and(eq(messageTable.messageId, messageId), ...placementTerms(expected)),
			)
			.returning({ messageId: messageTable.messageId });
		return rows.length > 0;
	}

	async transitionPlacement(
		messageId: string,
		expected: PlacementPredicate,
		next: Parameters<IMessageRepository["transitionPlacement"]>[2],
	): ReturnType<IMessageRepository["transitionPlacement"]> {
		const setValues = {
			...(next.mailboxId !== undefined ? { mailboxId: next.mailboxId } : {}),
			...(next.uid !== undefined ? { uid: next.uid } : {}),
			...(next.status !== undefined ? { status: next.status } : {}),
			...(next.syncStatus !== undefined ? { syncStatus: next.syncStatus } : {}),
			...(next.abandonedMutation !== undefined
				? {
						abandonedMutation:
							next.abandonedMutation === "NoneButCopy"
								? noneButCopy
								: next.abandonedMutation,
					}
				: {}),
			...(next.originalMailboxId !== undefined
				? { originalMailboxId: next.originalMailboxId }
				: {}),
			...(next.originalUid !== undefined
				? { originalUid: next.originalUid }
				: {}),
			...(next.movedByRemit !== undefined
				? { movedByRemit: next.movedByRemit }
				: {}),
			...(next.placementVerdict !== undefined
				? { placementVerdict: next.placementVerdict }
				: {}),
			...(next.placementDecidedAt !== undefined
				? { placementDecidedAt: next.placementDecidedAt }
				: {}),
			updatedAt: Date.now(),
		};

		const transition = this.db
			.update(messageTable)
			.set(setValues)
			.where(
				and(eq(messageTable.messageId, messageId), ...placementTerms(expected)),
			)
			.returning();
		const [row] = next.listedAt
			? await this.listWith(transition, messageId, expected, next.listedAt)
			: await transition;
		return row && toMessageItem(row);
	}

	/** The listing goes first, while the row still answers to the predicate. */
	private async listWith<T extends SqliteBatchItem>(
		transition: T,
		messageId: string,
		expected: PlacementPredicate,
		listedAt: { mailboxId: string; uid: number },
	) {
		const listings = await this.db
			.select({ threadMessageId: threadMessageTable.threadMessageId })
			.from(threadMessageTable)
			.where(eq(threadMessageTable.messageId, messageId));
		const [, rows] = await this.batch([
			this.db
				.update(threadMessageTable)
				.set({ ...listedAt, isDeleted: false, updatedAt: Date.now() })
				.where(
					and(
						eq(threadMessageTable.messageId, messageId),
						this.isPlaced(messageId, expected),
					),
				),
			transition,
		] as const);
		await this.search.sync(listings.map((row) => row.threadMessageId));
		return rows;
	}

	async saveSighted(write: SightedMailWrite): Promise<MessageItem | undefined> {
		const { message, claim } = write;
		const { messageId, mailboxId, uid, rfc822Size } = message;
		const now = Date.now();
		const row = this.db
			.select()
			.from(messageTable)
			.where(
				and(
					eq(messageTable.messageId, messageId),
					eq(messageTable.mailboxId, mailboxId),
					eq(messageTable.uid, uid),
				),
			);
		const standsHere = exists(row);
		// A folder goes with its mail when a person removes it or its account, and
		// nothing would find a mail that a running sync put in it after that.
		const folderIsHere = exists(
			this.db
				.select({ mailboxId: mailboxTable.mailboxId })
				.from(mailboxTable)
				.where(and(eq(mailboxTable.mailboxId, mailboxId), isFolderHere)),
		);
		const listings =
			claim.kind === "Move"
				? await this.db
						.select({ threadMessageId: threadMessageTable.threadMessageId })
						.from(threadMessageTable)
						.where(eq(threadMessageTable.messageId, messageId))
				: [];

		const claims: SqliteBatchItem[] = [];
		if (claim.kind === "Create") {
			claims.push(
				insertWhere(
					this.db,
					messageTable,
					[this.rowOf(message)],
					folderIsHere,
				).onConflictDoNothing({ target: messageTable.messageId }),
			);
		}
		if (claim.kind === "Move") {
			// Another program moved it, so its labels go. A move or filing of ours that
			// gave up can still have arrived, and then this is where it put the mail.
			const movedElsewhere = exists(
				this.db
					.select({ messageId: messageTable.messageId })
					.from(messageTable)
					.innerJoin(
						threadMessageTable,
						and(
							eq(threadMessageTable.messageId, messageTable.messageId),
							eq(threadMessageTable.mailboxId, messageTable.mailboxId),
						),
					)
					.where(
						and(
							notInArray(messageTable.abandonedMutation, ["move", "delete"]),
							eq(messageTable.messageId, messageId),
							...placementTerms(claim.from),
							eq(messageTable.status, "active"),
							notInArray(messageTable.syncStatus, ["failed", "abandoned"]),
							ne(messageTable.mailboxId, mailboxId),
							folderIsHere,
						),
					),
			);
			claims.push(
				this.db
					.delete(messageLabelTable)
					.where(
						and(eq(messageLabelTable.messageId, messageId), movedElsewhere),
					),
				this.db
					.update(messageTable)
					.set({
						uid,
						mailboxId,
						rfc822Size,
						originalUid: null,
						status: "active",
						syncStatus: "synced",
						abandonedMutation: noneButCopy,
						updatedAt: now,
					})
					.where(
						and(
							eq(messageTable.messageId, messageId),
							...placementTerms(claim.from),
							folderIsHere,
						),
					),
				this.db
					.update(threadMessageTable)
					.set({ mailboxId, uid, isDeleted: false, updatedAt: now })
					.where(and(eq(threadMessageTable.messageId, messageId), standsHere)),
			);
		}
		const [stored] = await this.batch([
			...claims,
			...sightedMailStatements(this.db, write, standsHere, now),
			row,
		]).then(
			(results) => results.at(-1) as (typeof messageTable.$inferSelect)[],
		);
		await this.search.sync(listings.map((listing) => listing.threadMessageId));
		return stored && toMessageItem(stored);
	}

	async saveServerFlags({
		messageId,
		at,
		added,
		removed,
		listing,
	}: ServerFlagsWrite): Promise<boolean> {
		const now = Date.now();
		const row = this.db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(and(eq(messageTable.messageId, messageId), ...placementTerms(at)));
		const standsThere = exists(row);
		const holds = (flagNames: string[]) =>
			and(
				eq(messageFlagTable.messageId, messageId),
				inArray(messageFlagTable.flagName, flagNames),
			);
		const writes: SqliteBatchItem[] = added.map((flagName) =>
			insertWhere(
				this.db,
				messageFlagTable,
				[
					{
						messageFlagId: deriveMessageFlagId(messageId, flagName),
						messageId,
						flagName,
						setAt: now,
						createdAt: now,
						updatedAt: now,
					},
				],
				and(
					standsThere,
					notExists(
						this.db
							.select({ flagName: messageFlagTable.flagName })
							.from(messageFlagTable)
							.where(holds([flagName])),
					),
				) as SQL,
			),
		);
		if (removed.length > 0) {
			writes.push(
				this.db
					.delete(messageFlagTable)
					.where(and(holds(removed), standsThere)),
			);
		}
		if (listing) {
			const { threadMessageId, ...shown } = listing;
			writes.push(
				this.db
					.update(threadMessageTable)
					.set({ ...shown, updatedAt: now })
					.where(
						and(
							eq(threadMessageTable.threadMessageId, threadMessageId),
							standsThere,
						),
					),
			);
		}
		const [placed] = await this.batch([row, ...writes]);
		return placed.length > 0;
	}

	private places() {
		return this.db
			.select({
				messageId: messageTable.messageId,
				mailboxId: messageTable.mailboxId,
				uid: messageTable.uid,
				listedIn: threadMessageTable.mailboxId,
				isHidden: threadMessageTable.isDeleted,
			})
			.from(messageTable)
			.innerJoin(
				threadMessageTable,
				eq(threadMessageTable.messageId, messageTable.messageId),
			)
			.$dynamic();
	}

	async placesOf(messageIds: readonly string[]): Promise<MailPlace[]> {
		return this.places().where(inList(messageTable.messageId, messageIds));
	}

	async takeWaiting(
		mailboxIds: readonly string[],
		since: number,
	): Promise<MailPlace[]> {
		const taken = await this.db
			.update(messageTable)
			.set({ updatedAt: Date.now() })
			.where(
				and(
					isWaiting,
					lte(messageTable.updatedAt, since),
					inList(messageTable.mailboxId, mailboxIds),
				),
			)
			.returning({ messageId: messageTable.messageId });
		return this.placesOf(taken.map(({ messageId }) => messageId));
	}

	async listIn(
		messageId: string,
		from: string,
		to: string,
		reason: MoveReason = {},
	): Promise<boolean> {
		const isListedThere = and(
			eq(threadMessageTable.messageId, messageId),
			eq(threadMessageTable.mailboxId, from),
			eq(threadMessageTable.isDeleted, false),
			sql`NOT EXISTS (SELECT 1 FROM ${mailboxTable} WHERE ${inArray(mailboxTable.mailboxId, [from, to])} AND ${mailboxTable.syncStatus} = ${MailboxSyncStatus.deleting})`,
		) as SQL;
		return this.relist(
			messageId,
			{
				movedByRemit: false,
				...reason,
				status: waitsUnlessIn(to),
				abandonedMutation: "none",
				originalMailboxId: from,
			},
			{ mailboxId: to },
			isListedThere,
		);
	}

	async listBack(
		messageId: string,
		listedIn: string,
		notMade: "none" | "move" | "delete",
	): Promise<boolean> {
		return this.relist(
			messageId,
			{ movedByRemit: false, status: "active", abandonedMutation: notMade },
			{
				mailboxId: sql`(select ${messageTable.mailboxId} from ${messageTable} where ${messageTable.messageId} = ${messageId})`,
				isDeleted: false,
			},
			and(
				eq(threadMessageTable.messageId, messageId),
				eq(threadMessageTable.mailboxId, listedIn),
			) as SQL,
		);
	}

	async leaveToRounds({ messageId, listedIn }: MailPlace): Promise<void> {
		await this.relist(
			messageId,
			{ status: "active" },
			{ mailboxId: listedIn },
			and(
				eq(threadMessageTable.messageId, messageId),
				eq(threadMessageTable.mailboxId, listedIn),
			) as SQL,
		);
	}

	/** Writes a mail and its listing in one commit, only while the listing is `as` read. */
	private async relist(
		messageId: string,
		mail: MoveReason & {
			status: "active" | SQL;
			abandonedMutation?: "none" | "move" | "delete";
			originalMailboxId?: string;
		},
		listing: { mailboxId: string | SQL; isDeleted?: boolean },
		as: SQL,
	): Promise<boolean> {
		const updatedAt = Date.now();
		const [, listed] = await this.batch([
			this.db
				.update(messageTable)
				.set({ ...mail, updatedAt })
				.where(
					and(
						eq(messageTable.messageId, messageId),
						exists(
							this.db
								.select({ one: sql`1` })
								.from(threadMessageTable)
								.where(as),
						),
					),
				),
			this.db
				.update(threadMessageTable)
				.set({ ...listing, updatedAt })
				.where(as)
				.returning({ threadMessageId: threadMessageTable.threadMessageId }),
		] as const);
		await this.search.sync(listed.map((row) => row.threadMessageId));
		return listed.length > 0;
	}

	async saveMoved(
		messageId: string,
		from: Pick<MailPlace, "mailboxId" | "uid">,
		to: Pick<MailPlace, "mailboxId" | "uid">,
	): Promise<boolean> {
		const moved = await this.db
			.update(messageTable)
			.set({
				mailboxId: to.mailboxId,
				uid: to.uid,
				status: sql`(select case when ${threadMessageTable.mailboxId} = ${to.mailboxId} then 'active' else 'moving' end from ${threadMessageTable} where ${threadMessageTable.messageId} = ${messageId})`,
				updatedAt: Date.now(),
			})
			.where(
				and(
					eq(messageTable.messageId, messageId),
					eq(messageTable.mailboxId, from.mailboxId),
					eq(messageTable.uid, from.uid),
				),
			)
			.returning({ messageId: messageTable.messageId });
		return moved.length > 0;
	}

	async hide(
		mailboxId: string,
		messageIds: readonly string[],
	): Promise<string[]> {
		const hidden: { messageId: string; threadMessageId: string }[] = [];
		for (const batch of chunk(messageIds, MAIL_ERASE_BATCH_SIZE)) {
			const updatedAt = Date.now();
			const standsHere = and(
				inList(messageTable.messageId, batch),
				eq(messageTable.mailboxId, mailboxId),
			);
			const [rows] = await this.batch([
				this.db
					.update(threadMessageTable)
					.set({ isDeleted: true, updatedAt })
					.where(
						and(
							inList(threadMessageTable.messageId, batch),
							eq(threadMessageTable.mailboxId, mailboxId),
							inArray(
								threadMessageTable.messageId,
								this.db
									.select({ messageId: messageTable.messageId })
									.from(messageTable)
									.where(standsHere),
							),
						),
					)
					.returning({
						messageId: threadMessageTable.messageId,
						threadMessageId: threadMessageTable.threadMessageId,
					}),
				this.db
					.update(messageTable)
					.set({ status: "deleting", updatedAt })
					.where(
						and(
							standsHere,
							inArray(
								messageTable.messageId,
								this.db
									.select({ messageId: threadMessageTable.messageId })
									.from(threadMessageTable)
									.where(
										and(
											inList(threadMessageTable.messageId, batch),
											eq(threadMessageTable.mailboxId, mailboxId),
											eq(threadMessageTable.isDeleted, true),
										),
									),
							),
						),
					),
			] as const);
			hidden.push(...rows);
		}
		await this.search.sync(hidden.map((row) => row.threadMessageId));
		return hidden.map(({ messageId }) => messageId);
	}

	/** A number that another row has too, and that the person sees or wants, is left out. */
	async listHidden(mailboxId: string): Promise<MailPlace[]> {
		const other = alias(messageTable, "other");
		const otherListing = alias(threadMessageTable, "other_listing");
		return this.places().where(
			and(
				inArray(
					messageTable.messageId,
					this.db
						.select({ messageId: messageTable.messageId })
						.from(messageTable)
						.where(
							// The plus keeps SQLite off the index that has all mail of the folder.
							and(isWaiting, sql`+${messageTable.mailboxId} = ${mailboxId}`),
						),
				),
				gt(messageTable.uid, 0),
				eq(threadMessageTable.mailboxId, mailboxId),
				eq(threadMessageTable.isDeleted, true),
				notExists(
					this.db
						.select({ one: sql`1` })
						.from(other)
						.innerJoin(
							otherListing,
							eq(otherListing.messageId, other.messageId),
						)
						.where(
							and(
								eq(other.mailboxId, mailboxId),
								eq(other.uid, messageTable.uid),
								or(
									eq(otherListing.isDeleted, false),
									ne(otherListing.mailboxId, mailboxId),
								),
							),
						),
				),
			),
		);
	}

	async updateUid(
		messageId: string,
		newUid: number,
		newMailboxId: string,
	): ReturnType<IMessageRepository["updateUid"]> {
		// updateUid settles a move against confirmed IMAP state (the destination
		// mailbox and its COPYUID).
		//
		// `originalUid` goes with the settle. It exists to say the row's `uid`
		// was recorded under `originalMailboxId`, and that stops being true here;
		// left behind it makes the settled row indistinguishable from an
		// in-flight one whenever the destination's counter happens to hand back
		// the source's number, which on a young account is most of them (#1217).
		// `originalMailboxId` stays: Undo restores the message to it.
		const rows = await this.db
			.update(messageTable)
			.set({
				uid: newUid,
				mailboxId: newMailboxId,
				originalUid: null,
				status: "active",
				syncStatus: "synced",
				// The settle clears the epitaph as well as the pair. `syncStatus`
				// alone already gates every reader of it, so this is tidiness
				// rather than correctness — but a row that has just settled has
				// nothing it gave up on, and leaving a value there invites a
				// reader that forgets the gate. A copy that was not made is not
				// about this settle, so the row goes on saying it.
				abandonedMutation: noneButCopy,
				updatedAt: Date.now(),
			})
			.where(eq(messageTable.messageId, messageId))
			.returning();
		if (rows.length === 0) {
			throw new NotFoundError(`Message not found: ${messageId}`);
		}
		return toMessageItem(rows[0]);
	}
}
