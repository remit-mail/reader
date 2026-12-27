import {
	buildMessageBodyKey,
	createMockStorageService,
	messageObjectKeysOf,
	type StorageService,
} from "@remit/storage-service";
import { asc, gt } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { messageTable } from "../schema/message-data.js";
import { inList } from "./in-list.js";

const MESSAGE_KEY = /accounts\/[^/]+\/(?:[^/]+\/)?messages\/.*$/;

export interface MessageObjectStore {
	storage: Pick<StorageService, "deleteKeys">;
}

export const messageObjectsInMemory = (): MessageObjectStore => ({
	storage: createMockStorageService(),
});

export interface RemovedMessageRow {
	messageId: string;
	bodyStorageKey: string | null;
	accountConfigId: string | null;
	accountId: string | null;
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

	/**
	 * Deletes the files of the rows that just went, and of no other. The raw file is
	 * stored before the mail is read, so mail that can't be read, as in the
	 * quarantine, has one that its row doesn't name. Without a listing or a folder
	 * nothing says whose it is, and it stays.
	 */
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
		const shared = new Map<string, string[]>();
		for (const row of removed) {
			const { messageId, bodyStorageKey, accountConfigId, accountId } = row;
			if (bodyStorageKey !== null) {
				const keys = messageObjectKeysOf(
					bodyStorageKey,
					messageId,
					partPathsOf.get(messageId) ?? [],
				);
				own.push(...keys.own);
				for (const key of keys.shared) {
					shared.set(key, [...(shared.get(key) ?? []), bodyStorageKey]);
				}
			} else if (accountConfigId !== null && accountId !== null) {
				const key = buildMessageBodyKey(accountConfigId, accountId, messageId);
				shared.set(key, shared.get(key) ?? []);
			}
		}
		if (shared.size === 0) return;
		await this.store.storage.deleteKeys([
			...own,
			...(await this.unusedOf(shared)),
		]);
	}

	/**
	 * The keys that no row leads to: not by a URI that a removed row had, and not by
	 * the key under any root. A copy names the file of its source, also when the
	 * source left and came back under its own id. The storage reads by the key
	 * alone, so a row from before the storage moved counts too.
	 */
	private async unusedOf(
		shared: ReadonlyMap<string, readonly string[]>,
	): Promise<string[]> {
		const roots = await this.storageRoots();
		const files = [...shared].map(([key, uris]) => ({
			key,
			uris: [...uris, ...roots.map((root) => `${root}${key}`)],
		}));
		const referenced = await this.db
			.select({ bodyStorageKey: messageTable.bodyStorageKey })
			.from(messageTable)
			.where(
				inList(
					messageTable.bodyStorageKey,
					files.flatMap(({ uris }) => uris),
				),
			);
		const inUse = new Set(referenced.map((row) => row.bodyStorageKey));
		return files
			.filter(({ uris }) => !uris.some((uri) => inUse.has(uri)))
			.map(({ key }) => key);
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
			const root = next.uri.replace(MESSAGE_KEY, "");
			roots.push(root);
			// "0" follows "/", so this is past every key under the root.
			after = `${root}accounts0`;
		}
	}
}
