import type { IMessageRepository } from "@remit/data-ports";
import { buildBodyPartKey, type StorageService } from "@remit/storage-service";
import type { BodySyncLogger } from "./body-sync.js";
import { isMessageGoneFromOpenMailbox } from "./message-presence.js";
import {
	isGivenBack,
	isPlacementUnsettled,
	uidMailboxIdOf,
} from "./placement-settled.js";
import type { IImapConnection } from "./types.js";

/**
 * Body-part sentinel path a permanently-broken message's failure context is
 * written under, mirroring the `.materialized` deferred-parts sentinel in
 * `body-sync.ts`. Using the existing per-message body-part storage (instead
 * of a new Message-row column) means no schema change: the read path checks
 * for it with the same `bodyPartExists` HEAD it already issues.
 */
const BODY_SYNC_FAILED_MARKER_PATH = ".sync-failed";

export interface ResolveExhaustedBodySyncDeps {
	messageService: Pick<IMessageRepository, "get" | "deleteIfPlacement">;
	storageService: Pick<StorageService, "storeBodyPart" | "bodyPartExists">;
	log: BodySyncLogger;
}

export interface ResolveExhaustedBodySyncInput {
	accountId: string;
	accountConfigId: string;
	mailboxId: string;
	mailboxPath: string;
	failedMessageIds: string[];
	getConnection: () => Promise<IImapConnection>;
}

export interface ResolveExhaustedBodySyncResult {
	/** Outcome 1 (EXPECTED): message gone upstream, row deleted. */
	reconciledMessageIds: string[];
	/** Outcome 2 (BROKEN): message exists but is unfetchable/unparseable. */
	brokenMessageIds: string[];
}

/**
 * Whether a message's body-sync has already been marked permanently failed
 * (outcome 2 of {@link resolveExhaustedBodySyncFailures}). A person who opens
 * such a message has it fetched once more, and the read path calls this when
 * that fails, to give the explicit unrecoverable error. For a stored mail that
 * went missing it asks before it re-arms the job, so a client does not loop
 * through another 202.
 */
export const isMessageBodySyncBroken = (
	storageService: Pick<StorageService, "bodyPartExists">,
	accountConfigId: string,
	accountId: string,
	messageId: string,
): Promise<boolean> =>
	storageService.bodyPartExists(
		accountConfigId,
		accountId,
		messageId,
		BODY_SYNC_FAILED_MARKER_PATH,
	);

/** Forget that these mails were given up on, now that they have their text. */
export const clearMessageBodySyncBroken = async (
	storageService: Pick<StorageService, "deleteKeys">,
	accountConfigId: string,
	accountId: string,
	messageIds: readonly string[],
): Promise<void> => {
	if (messageIds.length === 0) return;
	await storageService.deleteKeys(
		messageIds.map((messageId) =>
			buildBodyPartKey(
				accountConfigId,
				accountId,
				messageId,
				BODY_SYNC_FAILED_MARKER_PATH,
			),
		),
	);
};

const markMessageBodySyncFailed = async (
	storageService: Pick<StorageService, "storeBodyPart">,
	accountConfigId: string,
	accountId: string,
	messageId: string,
	context: Record<string, unknown>,
): Promise<void> => {
	await storageService.storeBodyPart({
		accountConfigId,
		accountId,
		messageId,
		partPath: BODY_SYNC_FAILED_MARKER_PATH,
		content: Buffer.from(JSON.stringify({ ...context, failedAt: Date.now() })),
		contentType: "application/json",
	});
};

/**
 * Settle the rows that still have their UID in this folder after a
 * SYNC_MESSAGE_BODY failure exhausted the body queue's redelivery budget (see
 * `BODY_SYNC_MAX_ATTEMPTS` in `sync-message-body.ts`). Each ends in one of the
 * two terminal outcomes issue #1270 / epic #1281 invariant 3 require.
 *
 * A move, an erase or a cursor rebuild can finish while the last fetch runs,
 * and this folder then says nothing about where the row is now. Such a row is
 * left as it is and lands in neither list. The same holds for a row whose own
 * move or delete still waits after its mail left this folder: that mutation
 * settles it.
 *
 * 1. EXPECTED — the message no longer exists on IMAP (expunged, or a
 *    UIDVALIDITY change moved it, #1272), confirmed by
 *    {@link isMessageGoneFromOpenMailbox}. This loop is the most exposed of
 *    the four sites that used to read an empty FETCH as absence: it issues
 *    back-to-back single-UID FETCHes on one connection, which is the
 *    condition imapflow #408 drops rows under. The stale row is deleted via
 *    `deleteIfPlacement` so the existing missing-row 404 path
 *    takes over. Callers should emit a metric only — this is routine, not an
 *    incident.
 * 2. BROKEN — the message still exists on IMAP but its body could not be
 *    fetched or parsed. The failure is persisted as a body-part sentinel
 *    (survives across invocations and warm/cold starts) and logged with an
 *    `alert`-shaped entry so an operator alarm can key off it. Callers
 *    should treat this as loud: the message is unrecoverable until an
 *    operator investigates.
 *
 * Neither outcome re-enqueues. The caller acks the SQS message only when no mail
 * in the batch had a fault; otherwise it dead-letters, and a replay tries again
 * what failed.
 */
export const resolveExhaustedBodySyncFailures = async (
	deps: ResolveExhaustedBodySyncDeps,
	input: ResolveExhaustedBodySyncInput,
): Promise<ResolveExhaustedBodySyncResult> => {
	const {
		accountId,
		accountConfigId,
		mailboxId,
		mailboxPath,
		failedMessageIds,
		getConnection,
	} = input;

	const reconciledMessageIds: string[] = [];
	const brokenMessageIds: string[] = [];

	const rows = await deps.messageService.get(failedMessageIds);
	const stillHere = rows.filter(
		(row) => row.uid > 0 && uidMailboxIdOf(row) === mailboxId,
	);
	if (stillHere.length === 0) {
		return { reconciledMessageIds, brokenMessageIds };
	}

	// Selected again, and after the rows were read: an open session can keep the
	// numbers of before a UIDVALIDITY change, and a row that a rebuild already
	// renumbered would look gone in it.
	const connection = await getConnection();
	await connection.openBox(mailboxPath, true, true);

	for (const message of stillHere) {
		const { messageId } = message;

		if (await isMessageGoneFromOpenMailbox(connection, message.uid)) {
			const removed =
				!isPlacementUnsettled(message) &&
				!isGivenBack(message) &&
				(await deps.messageService.deleteIfPlacement(
					messageId,
					{
						status: message.status,
						syncStatus: message.syncStatus,
						mailboxId: message.mailboxId,
						uid: message.uid,
					},
					"MayReturn",
				));
			if (!removed) {
				deps.log.info(
					{ accountId, mailboxId, messageId, uid: message.uid },
					"Message left this folder, but its row changed or waits for its own move, delete or search; nothing removed",
				);
				continue;
			}
			deps.log.info(
				{
					metric: "body_sync_stale_row_reconciled",
					accountId,
					accountConfigId,
					mailboxId,
					messageId,
					uid: message.uid,
				},
				"Message no longer exists on IMAP after retry exhaustion; stale row reconciled",
			);
			reconciledMessageIds.push(messageId);
			continue;
		}

		await markMessageBodySyncFailed(
			deps.storageService,
			accountConfigId,
			accountId,
			messageId,
			{ accountId, accountConfigId, mailboxId, messageId, uid: message.uid },
		);
		deps.log.error?.(
			{
				alert: "body_sync_message_broken",
				accountId,
				accountConfigId,
				mailboxId,
				messageId,
				uid: message.uid,
			},
			"Message body could not be fetched/parsed after retry exhaustion; message exists on IMAP but is unrecoverable",
		);
		brokenMessageIds.push(messageId);
	}

	return { reconciledMessageIds, brokenMessageIds };
};
