import type {
	BodyPartItem,
	CreateEnvelopeInput,
	EnvelopeItem,
	IEnvelopeRepository,
	MessageData,
	UpdateEnvelopeInput,
} from "@remit/data-ports";
import { eq } from "drizzle-orm";
import type { RepositoryDb, SqliteStore } from "../db.js";
import {
	CreateFailedConflictError,
	isUniqueViolation,
	NotFoundError,
} from "../error.js";
import { envelopeId as deriveEnvelopeId } from "../id.js";
import {
	bodyPartParameterTable,
	bodyPartTable,
	bodyStructureRefetchTable,
	envelopeAddressTable,
	envelopeTable,
	messageReferenceTable,
	messageTable,
	rawMessageStorageTable,
} from "../schema/message-data.js";
import { inList } from "./in-list.js";
import {
	toBodyPartItems,
	toBodyPartParameterItem,
	toEnvelopeAddressItem,
	toEnvelopeItem,
	toMessageReferenceItem,
	toRawMessageStorageItem,
} from "./mappers.js";
import { standsIn } from "./message.js";

type DB = RepositoryDb;

export class DrizzleEnvelopeRepository implements IEnvelopeRepository {
	private readonly db: DB;

	constructor(store: SqliteStore<Record<string, unknown>>) {
		this.db = store.db;
	}

	async getMessageData(messageId: string): Promise<MessageData> {
		const [
			envelopes,
			messageReferences,
			envelopeAddresses,
			bodyParts,
			bodyPartParameters,
			rawMessageStorages,
		] = await Promise.all([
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

		if (envelopes.length === 0) {
			throw new NotFoundError(`Message data not found: ${messageId}`);
		}

		return {
			envelope: envelopes.map(toEnvelopeItem),
			messageReference: messageReferences.map(toMessageReferenceItem),
			envelopeAddress: envelopeAddresses.map(toEnvelopeAddressItem),
			bodyPart: toBodyPartItems(bodyParts, bodyPartParameters),
			bodyPartParameter: bodyPartParameters.map(toBodyPartParameterItem),
			rawMessageStorage: rawMessageStorages.map(toRawMessageStorageItem),
		};
	}

	async deleteManyEnvelopes(envelopeIds: string[]): Promise<void> {
		if (envelopeIds.length === 0) return;

		await this.db
			.delete(envelopeTable)
			.where(inList(envelopeTable.envelopeId, envelopeIds));
	}

	async createEnvelope(input: CreateEnvelopeInput): Promise<EnvelopeItem> {
		const now = Date.now();
		const row = {
			...input,
			envelopeId: deriveEnvelopeId(input.messageId),
			subject: input.subject ?? null,
			messageIdValue: input.messageIdValue ?? null,
			createdAt: now,
			updatedAt: now,
		};
		try {
			await this.db.insert(envelopeTable).values(row);
		} catch (error) {
			if (isUniqueViolation(error)) {
				throw new CreateFailedConflictError("Envelope", input);
			}
			throw error;
		}
		return toEnvelopeItem(row as typeof envelopeTable.$inferSelect);
	}

	async getEnvelope(envelopeId: string): Promise<EnvelopeItem>;
	async getEnvelope(envelopeIds: string[]): Promise<EnvelopeItem[]>;
	async getEnvelope(
		envelopeId: string | string[],
	): Promise<EnvelopeItem | EnvelopeItem[]> {
		if (Array.isArray(envelopeId)) {
			if (envelopeId.length === 0) return [];
			const rows = await this.db
				.select()
				.from(envelopeTable)
				.where(inList(envelopeTable.envelopeId, envelopeId));
			return rows.map(toEnvelopeItem);
		}

		const rows = await this.db
			.select()
			.from(envelopeTable)
			.where(eq(envelopeTable.envelopeId, envelopeId));
		if (rows.length === 0) {
			throw new NotFoundError(`Envelope not found: ${envelopeId}`);
		}
		return toEnvelopeItem(rows[0]);
	}

	async updateEnvelope(
		envelopeId: string,
		input: UpdateEnvelopeInput,
	): Promise<EnvelopeItem> {
		const now = Date.now();
		await this.db
			.update(envelopeTable)
			.set({ ...input, updatedAt: now })
			.where(eq(envelopeTable.envelopeId, envelopeId));
		return this.getEnvelope(envelopeId);
	}

	async deleteEnvelope(envelopeId: string): Promise<void> {
		await this.db
			.delete(envelopeTable)
			.where(eq(envelopeTable.envelopeId, envelopeId));
	}

	async listBodyParts(messageId: string): Promise<BodyPartItem[]> {
		const [rows, parameters] = await Promise.all([
			this.db
				.select()
				.from(bodyPartTable)
				.where(eq(bodyPartTable.messageId, messageId)),
			this.db
				.select()
				.from(bodyPartParameterTable)
				.where(eq(bodyPartParameterTable.messageId, messageId)),
		]);
		return toBodyPartItems(rows, parameters);
	}

	async listQueuedStructureRefetches(
		mailboxId: string,
		limit: number,
	): Promise<Array<{ messageId: string; uid: number }>> {
		return this.db
			.select({ messageId: messageTable.messageId, uid: messageTable.uid })
			.from(bodyStructureRefetchTable)
			.innerJoin(
				messageTable,
				eq(messageTable.messageId, bodyStructureRefetchTable.messageId),
			)
			.where(standsIn(mailboxId))
			.orderBy(messageTable.uid)
			.limit(limit);
	}

	async listStructureRefetchMailboxIds(): Promise<string[]> {
		// SQLite never reorders a CROSS JOIN, and an inner join here scans every
		// message to look for the few that are queued.
		const rows = await this.db
			.select({ mailboxId: messageTable.mailboxId })
			.from(bodyStructureRefetchTable)
			.crossJoin(messageTable)
			.where(eq(messageTable.messageId, bodyStructureRefetchTable.messageId));
		return [...new Set(rows.map((row) => row.mailboxId))];
	}

	async clearStructureRefetches(messageIds: string[]): Promise<void> {
		if (messageIds.length === 0) return;
		await this.db
			.delete(bodyStructureRefetchTable)
			.where(inList(bodyStructureRefetchTable.messageId, messageIds));
	}
}
