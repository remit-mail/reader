import {
	buildMessageBodyKey,
	createMockStorageService,
	messageObjectKeysOf,
	type StorageService,
} from "@remit/storage-service";
import { and, asc, eq, gt, type SQL, sql } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { messageTable } from "../schema/message-data.js";
import { threadMessageTable } from "../schema/thread-message.js";
import { inList } from "./in-list.js";

export interface MessageObjectStore {
	storage: Pick<StorageService, "deleteKeys">;
}

export const messageObjectsInMemory = (): MessageObjectStore => ({
	storage: createMockStorageService(),
});

export interface RemovedMessageRow {
	messageId: string;
	bodyStorageKey: string | null;
}

export interface RemovedBodyPartRow {
	messageId: string;
	partPath: string;
}

export class MessageObjects {
	constructor(
		private readonly db: Pick<RepositoryDb, "select">,
		private readonly store: MessageObjectStore,
	) {}

	async reclaim(
		removed: readonly RemovedMessageRow[],
		removedParts: readonly RemovedBodyPartRow[],
	): Promise<void> {
		const partPathsOf = new Map<string, string[]>();
		for (const { messageId, partPath } of removedParts) {
			partPathsOf.set(messageId, [
				...(partPathsOf.get(messageId) ?? []),
				partPath,
			]);
		}
		const own: string[] = [];
		const sharedBy = new Map<string, string[]>();
		for (const { messageId, bodyStorageKey } of removed) {
			if (bodyStorageKey === null) continue;
			const keys = messageObjectKeysOf(
				bodyStorageKey,
				messageId,
				partPathsOf.get(messageId) ?? [],
			);
			own.push(...keys.own);
			sharedBy.set(bodyStorageKey, keys.shared);
		}
		if (sharedBy.size === 0) return;
		const referenced = await this.db
			.select({ bodyStorageKey: messageTable.bodyStorageKey })
			.from(messageTable)
			.where(inList(messageTable.bodyStorageKey, [...sharedBy.keys()]));
		for (const { bodyStorageKey } of referenced) {
			if (bodyStorageKey !== null) sharedBy.delete(bodyStorageKey);
		}
		await this.store.storage.deleteKeys([
			...own,
			...[...sharedBy.values()].flat(),
		]);
	}

	/**
	 * Deletes the raw file of mail whose row names none. The file is stored before
	 * the mail is read, so mail that can't be read, as in the quarantine, has one.
	 * Runs before the rows go: only they lead to the file, so a job that stopped
	 * finds them again. Mail without a listing or a folder doesn't say whose it is,
	 * and its file stays.
	 */
	async reclaimUnnamed(
		messageIds: readonly string[],
		guard?: SQL,
	): Promise<void> {
		const unnamed = await this.db
			.select({
				messageId: messageTable.messageId,
				accountId: mailboxTable.accountId,
				accountConfigId: threadMessageTable.accountConfigId,
			})
			.from(messageTable)
			.innerJoin(
				mailboxTable,
				eq(mailboxTable.mailboxId, messageTable.mailboxId),
			)
			.innerJoin(
				threadMessageTable,
				eq(threadMessageTable.messageId, messageTable.messageId),
			)
			.where(
				and(
					inList(messageTable.messageId, messageIds),
					// The `+` keeps SQLite on these mails: by the key, it would read all
					// mail that has none.
					sql`+${messageTable.bodyStorageKey} is null`,
					guard,
				),
			);
		if (unnamed.length === 0) return;
		const keys = unnamed.map(({ accountConfigId, accountId, messageId }) =>
			buildMessageBodyKey(accountConfigId, accountId, messageId),
		);
		// A copy keeps the file of its source, also when the source left and came
		// back under its own id without a key.
		const roots = await this.storageRoots();
		const referenced = await this.db
			.select({ bodyStorageKey: messageTable.bodyStorageKey })
			.from(messageTable)
			.where(
				inList(
					messageTable.bodyStorageKey,
					roots.flatMap((root) => keys.map((key) => `${root}${key}`)),
				),
			);
		const inUse = new Set(referenced.map((row) => row.bodyStorageKey));
		const unused = keys.filter(
			(key) => !roots.some((root) => inUse.has(`${root}${key}`)),
		);
		if (unused.length > 0) await this.store.storage.deleteKeys(unused);
	}

	/**
	 * What stands before the key in the stored URIs, one step in the index for
	 * each. A host has one, and more once its storage moved.
	 */
	private async storageRoots(): Promise<string[]> {
		const roots: string[] = [];
		let after = "";
		for (;;) {
			const [next] = await this.db
				.select({ uri: messageTable.bodyStorageKey })
				.from(messageTable)
				.where(gt(messageTable.bodyStorageKey, after))
				.orderBy(asc(messageTable.bodyStorageKey))
				.limit(1);
			if (!next?.uri) return roots;
			const end = next.uri.lastIndexOf("accounts/");
			if (end < 0) {
				after = next.uri;
				continue;
			}
			const root = next.uri.slice(0, end);
			roots.push(root);
			// "0" follows "/", so this is past every key under the root.
			after = `${root}accounts0`;
		}
	}
}
