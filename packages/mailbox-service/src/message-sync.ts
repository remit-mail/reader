import type {
	BodyPartUpsertInput,
	IAddressRepository,
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	IMessageFlagPushRepository,
	IMessageFlagRepository,
	IMessageRepository,
	IThreadMessageRepository,
	MailboxItem,
	ServerFlagsWrite,
	ServerPlace,
	ShownMarks,
	SightedMailWrite,
	ThreadMessageItem,
} from "@remit/data-ports";
import { storedDisplayName } from "@remit/data-ports/display-name";
import type { JunkRoleMailboxes } from "@remit/data-ports/folder-role";
import {
	deriveAddressId,
	deriveMessageId,
	deriveThreadId,
	isValidMessageId,
	wireMessageId,
} from "@remit/data-ports/id";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import {
	AddressRole,
	FilterState,
	FromPlacement,
	MailboxCursorState,
	MessageKeywordFlag,
	MessageSystemFlag,
	StarColor,
	SyncWarningStage,
} from "@remit/domain-enums";
import type { StorageService } from "@remit/storage-service";
import pMap from "p-map";
import { addressBytesOf, ROUND_ADDRESS_BYTES } from "./address-list-bound.js";
import {
	type FilterConfig,
	FilterPipeline,
	filterMoveReason,
	filtersForArrival,
} from "./filters/pipeline.js";
import type { FilterMessage } from "./filters/rule.js";
import { ENVELOPES_PER_FETCH } from "./find-mail.js";
import { resolveFolderPlacement } from "./folder-placement.js";
import {
	identifySightings,
	type MovedRow,
	type SightingIdentity,
} from "./identify-sightings.js";
import {
	isParseableEmailAddress,
	parseHeaderDate,
	senderOf,
	sightedMailOf,
} from "./mail-identity.js";
import { guardMailboxCursor, isCursorRebuildNeeded } from "./mailbox-cursor.js";
import { matchCursorRebuild, RebuildSide } from "./mailbox-cursor-rebuild.js";
import { walkMimeStructure } from "./mime-walker.js";
import { findOtherMarks } from "./other-marks.js";
import { isReadAgain, listSince, type SyncChoice } from "./sync-limit.js";
import type { SyncWarningRound, SyncWarningService } from "./sync-warning.js";
import {
	advanceChangeCursor,
	advanceUidWatermarks,
	type ChangeCursor,
	dropAppliedPrefix,
	formatChangeCursor,
	hasChangeCursor,
	orderByModseq,
	parseChangeCursor,
	parseModseq,
} from "./sync-watermarks.js";
import { messageReferencesOf, parentOf, threadRootOf } from "./thread-root.js";
import type {
	IImapConnection,
	ImapAddress,
	ImapBodyStructure,
	ImapChange,
	ImapEnvelope,
	ImapMailboxStatus,
	ImapMessage,
} from "./types.js";

const MESSAGE_SAVE_CONCURRENCY = 10;
/** Few enough that this many messages at their bound fit in memory beside a full round. */
const MESSAGES_PER_FETCH = 50;
/** Few enough for one round, and enough that a folder marked as read takes few of them. */
const MARKS_PER_ROUND = 500;

const MIRRORED_FLAGS = [
	MessageSystemFlag.Seen,
	MessageSystemFlag.Flagged,
	MessageKeywordFlag.Junk,
	MessageKeywordFlag.NotJunk,
];

export type AddressSighting = "junk" | "discarded" | "correspondent";

/** The account's Junk and Trash mailboxes, resolved once per batch. */
export interface AccountFolderRoles {
	readonly junkMailboxId: string | null;
	readonly trashMailboxId: string | null;
	/**
	 * The same two roles across every account under the config, for the
	 * reconcile that follows a save into Junk. The address book is keyed by
	 * config, so a predicate over an address weighs sightings from all of them —
	 * resolving only this account withholds a sender on one and restores it on
	 * the next.
	 */
	readonly configJunkRoles: JunkRoleMailboxes;
	/**
	 * The account files mail by label (Gmail): it has a folder that holds a
	 * copy of every message, and each label is a folder of its own.
	 */
	readonly foldersAreLabels: boolean;
}

/**
 * What a sighting of an address in this mailbox is worth. Junk withholds the
 * sender from autocomplete (#822), Trash decides nothing either way, and
 * anywhere else is a correspondent.
 *
 * Decided by mailbox IDENTITY against the account's resolved roles, not by the
 * folder's flag and name: a role belongs to exactly one folder (RFC 032), and
 * the folder it belongs to is whichever one the user appointed. Reading the
 * name here meant a second folder called `Spam` also withheld its senders,
 * while the folder the user actually appointed harvested every spammer in it as
 * a correspondent (#837).
 */
export const addressSightingIn = (
	mailboxId: string,
	roles: AccountFolderRoles,
): AddressSighting => {
	if (roles.junkMailboxId !== null && mailboxId === roles.junkMailboxId) {
		return "junk";
	}
	if (roles.trashMailboxId !== null && mailboxId === roles.trashMailboxId) {
		return "discarded";
	}
	return "correspondent";
};

/**
 * The name an envelope carries for an address, as it should be stored: any
 * claim to be some other address removed (issue #826), the rest of the name
 * kept. Refused wherever a name lands — the address book, the envelope the
 * message header renders, and the sender label on the thread row.
 */
export const harvestedDisplayName = (
	address: ImapAddress | undefined,
): string => {
	if (!address?.name) return "";
	return storedDisplayName(address.name, `${address.mailbox}@${address.host}`);
};

/**
 * @deprecated Pass the IImapConnection to MessageSyncService instead
 */
export type ImapConnectionFactory = () => {
	connect(): Promise<void>;
	disconnect(): Promise<void>;
};

export interface SyncLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	warn(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: SyncLogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
};

export interface SyncedMessage {
	messageId: string;
	uid: number;
	/** When the mail server got it. */
	internalDate: number;
}

/**
 * Wrapper outcome for a single message in the batch. A `failed` outcome means
 * the save threw (and was caught) — its UID must NOT advance the watermark, so
 * the message is re-fetched and retried on the next cycle. A `saved` outcome
 * names the rows the mail was written to, and in `bodyless` the rows that need a
 * body job. `isUnqueued` says that no finished round has queued that job: a row was
 * written after the last one, or its save broke off before it was listed. One
 * without rows is a UID this round finished with but has no body to sync for: a
 * mail whose row stands in another folder, a change applied to an existing row, or
 * a mail that left the folder since it was fetched.
 *
 * A `waiting` outcome left this folder without a row for a mail it holds: the
 * identity of the mail was not decided, or the row changed between that
 * decision and the save (#1146). Its UID holds the watermark so the next round
 * serves the sighting again — nothing else ever will, and a message the server
 * holds that no row lists is invisible.
 */
type BatchOutcome =
	| {
			kind: "saved";
			uid: number;
			rows: SyncedMessage[];
			bodyless: SyncedMessage[];
			isUnqueued: boolean;
	  }
	| { kind: "waiting"; uid: number }
	| { kind: "failed"; uid: number };

/** One folder in one round, on the UIDVALIDITY axis the server serves it on. */
interface SyncRound {
	mailbox: MailboxItem;
	accountId: string;
	accountConfigId: string;
	roles: AccountFolderRoles;
	choice: SyncChoice;
}

type EnvelopedMessage = ImapMessage & { envelope: ImapEnvelope };

/** Queues the job that fetches the bodies of these rows. */
export type QueueBodies = (messages: SyncedMessage[]) => Promise<void>;

export interface SyncMessagesResult {
	syncedCount: number;
	syncedMessageIds: string[];
	hasMore: boolean;
	remainingCount: number;
	/**
	 * The round had work to do and moved no cursor. Nothing throws on this
	 * path — a message that cannot be applied is caught and held back — so
	 * without this flag a mailbox that stops syncing looks exactly like one
	 * with nothing to sync. Callers must surface it.
	 */
	cursorStalled: boolean;
}

/**
 * The UIDs of this batch's undecided sightings (#1146). They join `failedUids`
 * for the same reason a save that threw does: the watermark is the only thing
 * that brings a UID back, and a sighting the round could not settle has to come
 * back. A round that keeps failing to settle one trips the stalled-cursor alert,
 * which is the surface for a source folder that has become unaskable.
 */
const unresolvedSightingUids = (outcomes: BatchOutcome[]): number[] =>
	outcomes.flatMap((outcome) =>
		outcome.kind === "waiting" ? [outcome.uid] : [],
	);

const syncedUidsOf = (outcomes: BatchOutcome[]): number[] =>
	outcomes.flatMap((outcome) =>
		outcome.kind === "saved" ? [outcome.uid] : [],
	);

/** The rows this round saved into this folder. */
const syncedMessagesOf = (outcomes: BatchOutcome[]): SyncedMessage[] =>
	outcomes.flatMap((outcome) => (outcome.kind === "saved" ? outcome.rows : []));

/**
 * The rows to queue a body job for now. A mail that no finished round queued gets
 * its job at once, also when the round that saved it was cut off. Any other gets
 * it only when the cursor moves past it: a held cursor serves the same mails every
 * round, and each round would queue them again although nothing changed.
 */
const bodiesToQueue = (
	outcomes: BatchOutcome[],
	isPassed: (uid: number) => boolean,
): SyncedMessage[] =>
	outcomes.flatMap((outcome) =>
		outcome.kind === "saved" && (outcome.isUnqueued || isPassed(outcome.uid))
			? outcome.bodyless
			: [],
	);

const saveFailedUidsOf = (outcomes: BatchOutcome[]): number[] =>
	outcomes.flatMap((outcome) =>
		outcome.kind === "failed" ? [outcome.uid] : [],
	);

const envelopeLessUidsOf = (messages: ImapMessage[]): number[] =>
	messages.flatMap((msg) => (hasEnvelope(msg) ? [] : [msg.uid]));

const emptySyncResult = (): SyncMessagesResult => ({
	syncedCount: 0,
	syncedMessageIds: [],
	hasMore: false,
	remainingCount: 0,
	cursorStalled: false,
});

/**
 * Pick the UIDs a full-enumeration round should sync, in the order it takes them.
 *
 * 1. New messages: UIDs above the forward watermark, oldest first. The watermark
 *    moves to the highest UID of a batch, so a batch of the newest ones would
 *    step over the rest for good (#1738).
 * 2. Backfill: UIDs below the lowest one synced so far, newest first.
 * 3. A mailbox with no watermarks at all syncs everything, newest first.
 *
 * With `wanted` the backfill takes only the mail that is in it. New messages come in
 * all the same: they can be older mail that Remit already has, moved into the folder.
 */
export const selectUidsToSync = (
	allUids: number[],
	lastSyncUid: number,
	highWaterMarkUid: number,
	wanted?: ReadonlySet<number>,
): number[] => {
	const newestFirst = [...allUids].sort((a, b) => b - a);
	if (highWaterMarkUid === 0 && lastSyncUid === 0) return newestFirst;

	const newUids = newestFirst.filter((uid) => uid > highWaterMarkUid).reverse();
	const backfillUids =
		lastSyncUid > 1
			? newestFirst.filter(
					(uid) => uid < lastSyncUid && wanted?.has(uid) !== false,
				)
			: [];
	// A first round that settled nothing leaves a UID both above the one
	// watermark and below the other.
	return [...new Set([...newUids, ...backfillUids])];
};

/** A folder can hold more UIDs than one call takes arguments, so no `Math.max(...uids)`. */
const highestOf = (uids: number[]): number =>
	uids.reduce((highest, uid) => Math.max(highest, uid), 0);

/**
 * Where a full read of this folder begins. A folder that was never read has no
 * watermarks. With a date it begins at its highest UID, or its older mail would
 * count as new.
 */
const startOf = (
	{ lastSyncUid, highWaterMarkUid }: MailboxItem,
	allUids: number[],
	wanted: ReadonlySet<number> | undefined,
): Pick<MailboxItem, "lastSyncUid" | "highWaterMarkUid"> => {
	const highest = highestOf(allUids);
	const wasRead = highWaterMarkUid > 0 || lastSyncUid > 0;
	return !wanted || wasRead || highest === 0
		? { lastSyncUid, highWaterMarkUid }
		: { lastSyncUid: highest + 1, highWaterMarkUid: highest };
};

/** A FETCH row that names a message: everything downstream needs the envelope. */
const hasEnvelope = <T extends { envelope?: ImapEnvelope }>(
	msg: T,
): msg is T & { envelope: ImapEnvelope } => msg.envelope !== undefined;

/**
 * What filters read of a mail before its text is there. Nothing when the text can say
 * another sender: the server could not read it, or gives its domain encoded.
 */
const filterHeadersOf = ({
	envelope,
	listId = "",
}: EnvelopedMessage): FilterMessage | undefined => {
	const from = senderOf(envelope);
	if (!from || from.includes("xn--")) return undefined;
	return {
		from,
		fromName: envelope.from?.[0]?.name ?? "",
		subject: envelope.subject ?? "",
		listId,
	};
};

export class MessageSyncService {
	private log: SyncLogger;

	constructor(
		private connection: IImapConnection,
		private mailboxService: IMailboxRepository,
		/**
		 * The account’s folder-role map. Required, not optional: which folder
		 * holds the Junk role decides whether a sighting withholds its sender
		 * from autocomplete, and a construction without it would quietly harvest
		 * spammers as correspondents.
		 */
		private mailboxSpecialUseService: IMailboxSpecialUseRepository,
		private messageService: IMessageRepository,
		private addressService: IAddressRepository,
		private threadMessageService: IThreadMessageRepository,
		private syncWarningService: SyncWarningService,
		/**
		 * The stored bodies: a row from before the content hash existed is told
		 * apart from a mail in doubt by hashing its body, once.
		 */
		private storageService: Pick<StorageService, "retrieve">,
		/**
		 * Throws once the person has removed the account. Asked before each batch is
		 * stored: reading one takes long, and what is stored after the clean-up of a
		 * removed account is never found again.
		 */
		private stopWhenRemoved: () => Promise<void>,
		logger?: SyncLogger,
		/**
		 * Pending outbound flag-push markers (#1273). Supplied, an inbound
		 * metadata change never overwrites a local flip that IMAP has not been
		 * told about yet; omitted, the server always wins.
		 */
		private flagPushMarkerService?: IMessageFlagPushRepository,
		/**
		 * The flags the API returns and the spam check reads. Supplied, they
		 * follow what the server says.
		 */
		private messageFlagService?: IMessageFlagRepository,
		/**
		 * From when on the account reads its mail. Asked once a round has read its
		 * folder. Without a date, or when omitted, it reads all mail.
		 */
		private readChoice: () => Promise<SyncChoice> = () => Promise.resolve({}),
		/**
		 * Supplied, new mail that a filter can place without the text is filed in the
		 * round that first lists it. Omitted, every filter waits for the text.
		 */
		private filterConfig?: FilterConfig,
	) {
		this.log = logger ?? noopLogger;
	}

	/**
	 * The mail of the open folder to read, for an account that doesn't read all of it.
	 * See {@link listSince}: it can hold some mail from just before `from`.
	 */
	private async wantedUids(
		from: number | undefined,
	): Promise<ReadonlySet<number> | undefined> {
		if (from === undefined) return undefined;
		return new Set(await this.connection.search([["SINCE", listSince(from)]]));
	}

	/** With a date the server also counts mail that Remit doesn't show. */
	private unreadIn(
		mailboxId: string,
		status: ImapMailboxStatus,
		from: number | undefined,
	): Promise<number> {
		return from === undefined
			? Promise.resolve(status.unseen)
			: this.messageService.countUnread(mailboxId);
	}

	/**
	 * Sync ONE batch of messages for a mailbox using newest-first strategy.
	 *
	 * Uses dual-watermark tracking:
	 * - highWaterMarkUid: highest UID ever seen (detects new messages)
	 * - lastSyncUid: lowest UID processed (tracks backfill progress)
	 *
	 * Returns hasMore=true if there are more messages to sync. The caller
	 * should re-enqueue another sync event to continue processing.
	 *
	 * @param mailboxId - The database mailbox ID
	 * @param accountId - The account ID (scopes message/thread identity)
	 * @param accountConfigId - The account config ID (used for address linking)
	 * @param queueBodies - Called before the cursor moves. A round that stops
	 *   earlier is repeated from the same cursor, so no saved mail misses its job.
	 * @param batchSize - Number of messages to process per batch
	 */
	async syncMessages(
		mailboxId: string,
		accountId: string,
		accountConfigId: string,
		queueBodies: QueueBodies,
		batchSize = 50,
	): Promise<SyncMessagesResult> {
		const mailbox = await this.mailboxService.get(accountId, mailboxId);
		const choice = await this.readChoice();
		const { from } = choice;
		const mailboxPath = mailbox.fullPath;

		// A mailbox whose cursor is already invalid (or a rebuild that crashed
		// mid-way, #1272) never falls through to the normal watermark-based sync
		// below — stored UIDs on that axis are not trustworthy. The rebuild is a
		// variant of sync, not a special wipe path, so it runs here under the
		// same mailbox lock the caller already holds.
		if (isCursorRebuildNeeded(mailbox.cursorState)) {
			return this.rebuildCursor(mailbox, accountId, from);
		}

		const connection = this.connection;
		const box = await connection.openBox(mailboxPath);
		const status = await connection.getMailboxStatus(mailboxPath);

		// Detection: the served UIDVALIDITY may have changed since it was last
		// stored, even though this mailbox was `normal` a moment ago. Trip the
		// cursor and pause — every stored watermark, the mod-sequence included,
		// is meaningless on the new axis, so nothing below may be acted on this
		// round (epic #1281 invariants 3 and 5). The rebuild that follows is
		// where the mod-sequence is reseeded from the new axis.
		const cursorCheck = await guardMailboxCursor(
			{ mailboxService: this.mailboxService },
			accountId,
			mailbox,
			box.uidvalidity,
		);
		if (!cursorCheck.ok) {
			this.log.warn(
				{ mailboxId, mailboxPath, cursorState: cursorCheck.state },
				"UIDVALIDITY changed; mailbox cursor tripped, pausing outbound sync this round",
			);
			return emptySyncResult();
		}

		const cursor = parseChangeCursor(mailbox.highestModseq);
		if (hasChangeCursor(cursor) && connection.supportsCondstore()) {
			return this.syncChangedSince({
				mailbox,
				accountId,
				accountConfigId,
				cursor,
				box,
				status,
				queueBodies,
				batchSize,
				choice,
			});
		}

		const allUids = await connection.search(["ALL"]);
		const wanted = await this.wantedUids(from);
		const { lastSyncUid, highWaterMarkUid } = startOf(mailbox, allUids, wanted);
		const uids = selectUidsToSync(
			allUids,
			lastSyncUid,
			highWaterMarkUid,
			wanted,
		);
		const deletedCount = status.deletedCount;

		if (uids.length === 0) {
			await this.settleHeaderWarnings(
				accountConfigId,
				mailbox,
				box.uidvalidity,
				{
					failedUids: [],
					syncedUids: [],
					serverUids: { kind: "Listed", uids: allUids },
				},
			);

			const hasMoreMarks = await this.takeOtherMarks(
				accountConfigId,
				{ ...mailbox, uidValidity: box.uidvalidity },
				choice,
			);

			// Nothing left to enumerate: the folder is fully covered on this
			// UIDVALIDITY axis, which is the one moment a mod-sequence watermark
			// can be seeded without hiding unsynced history behind it. From the
			// next round on, this mailbox takes the CHANGEDSINCE path above.
			const unseenCount = await this.unreadIn(mailboxId, status, from);
			const saved = await this.mailboxService.savePosition(mailbox, {
				lastSyncUid,
				highWaterMarkUid,
				lastMessageSyncAt: Date.now(),
				uidValidity: box.uidvalidity,
				messageCount: status.messages,
				highestModseq: status.highestModseq,
				uidNext: status.uidNext,
				unseenCount,
				deletedCount,
			});

			if (!saved) return this.readAgainResult(mailbox);

			this.log.info(
				{
					mailboxId,
					mailboxPath,
					total: 0,
					messageCount: status.messages,
					unseenCount,
					highestModseq: status.highestModseq,
				},
				"No new messages to sync",
			);
			return { ...emptySyncResult(), hasMore: hasMoreMarks };
		}

		const totalBatches = Math.ceil(uids.length / batchSize);
		this.log.info(
			{ mailboxId, mailboxPath, total: uids.length, batches: totalBatches },
			"Starting message sync batch (newest first)",
		);

		// Process only the first batch.
		const { batch, messages } = await this.fetchRound(
			mailboxId,
			uids.slice(0, batchSize).map((uid) => ({ uid })),
		);
		const batchUids = batch.map(({ uid }) => uid);

		// Saved oldest first: the newest mail decides the name of an address.
		const applicable = messages
			.filter(hasEnvelope)
			.sort((a, b) => a.uid - b.uid);

		// A UID the round could not act on. Two shapes reach here and neither is
		// the message's fault: the FETCH returned no row at all (the connection
		// layer drops rows imapflow yields without a usable UID or INTERNALDATE,
		// #408, and a message can be expunged between the SEARCH and the FETCH),
		// or it returned a row carrying no ENVELOPE, which names no message and
		// is the same client-side glitch one field further in.
		//
		// They join `failedUids` rather than merely being left out of the batch.
		// Absence alone does not hold a watermark: `advanceUidWatermarks` takes
		// the MAX of what was applied, so a gap in the middle of a batch is
		// stepped straight over — [23, 22, 21] with 22 missing still advances to
		// 23 and loses 22 for good. A failure is the one thing a watermark is
		// built to stop below.
		const unusableUids = batchUids.filter(
			(uid) => !applicable.some((msg) => msg.uid === uid),
		);
		if (unusableUids.length > 0) {
			this.log.warn(
				{ mailboxId, mailboxPath, unusableUids },
				"FETCH returned no usable row for some requested UIDs; holding the watermark below them",
			);
		}

		const { outcomes, bodiesDownloaded } = await this.applyBatch(
			{ ...mailbox, uidValidity: box.uidvalidity },
			accountId,
			accountConfigId,
			applicable,
			"Rewrite",
			choice,
		);

		const syncedMessageIds = syncedMessagesOf(outcomes).map((m) => m.messageId);

		// UIDs whose save threw. They must stay inside the next cycle's fetch
		// window, so the watermark may not advance past them (no silent loss).
		const saveFailedUids = saveFailedUidsOf(outcomes);
		if (saveFailedUids.length > 0) {
			this.log.warn(
				{ mailboxId, mailboxPath, failedUids: saveFailedUids },
				"Some messages failed to save; holding watermark below them for retry",
			);
		}
		const unresolvedUids = unresolvedSightingUids(outcomes);
		if (unresolvedUids.length > 0) {
			this.log.warn(
				{ mailboxId, mailboxPath, unresolvedUids },
				"Some sightings reached no verdict about the folder their row points at; holding the watermark below them",
			);
		}
		const failedUids = new Set([
			...saveFailedUids,
			...unusableUids,
			...unresolvedUids,
		]);

		// Watermarks advance over every SUCCESSFULLY-consumed UID in the batch,
		// independent of ownership. `selectUidsToSync` reselects work purely by UID
		// vs watermark (there is no per-UID processed set), so a foreign-owned UID
		// that did not advance the watermark would be re-fetched every cycle
		// forever. The same Message-ID legitimately appears in several of one
		// account's mailboxes (Gmail All Mail + INBOX/labels), so cross-mailbox
		// conflicts are routine; excluding them from body-sync is correct, stalling
		// forward sync is not. Failures are what a watermark may never pass —
		// see `advanceUidWatermarks`.
		const { highWaterMarkUid: newHighWaterMark, lastSyncUid: newLastSyncUid } =
			advanceUidWatermarks({
				batchUids,
				failedUids,
				lastSyncUid,
				highWaterMarkUid,
			});

		const remainingCount = uids.length - batchUids.length;
		const hasMore = remainingCount > 0;

		// The mod-sequence watermark is seeded only by a round that leaves no
		// enumeration work behind and lost no message to a failed save. Seeding
		// it earlier would switch the mailbox to CHANGEDSINCE while UIDs it has
		// never fetched still sit below the watermark, and those messages would
		// never be discovered. A UID the FETCH returned nothing usable for is in
		// `failedUids` too: the round did not finish with it either.
		const enumerationComplete = !hasMore && failedUids.size === 0;

		await this.settleHeaderWarnings(accountConfigId, mailbox, box.uidvalidity, {
			failedUids: [...saveFailedUids, ...unusableUids],
			syncedUids: syncedUidsOf(outcomes),
			serverUids: { kind: "Listed", uids: allUids },
		});

		await queueBodies(
			bodiesToQueue(
				outcomes,
				(uid) => uid <= newHighWaterMark && uid >= newLastSyncUid,
			),
		);
		const hasMoreMarks =
			!hasMore &&
			(await this.takeOtherMarks(
				accountConfigId,
				{ ...mailbox, uidValidity: box.uidvalidity },
				choice,
			));
		const unseenCount = await this.unreadIn(mailboxId, status, from);
		const saved = await this.mailboxService.savePosition(mailbox, {
			lastSyncUid: newLastSyncUid,
			highWaterMarkUid: newHighWaterMark,
			lastMessageSyncAt: Date.now(),
			uidValidity: box.uidvalidity,
			messageCount: status.messages,
			...(enumerationComplete
				? { highestModseq: status.highestModseq, uidNext: status.uidNext }
				: {}),
			unseenCount,
			deletedCount,
		});
		if (!saved) return this.readAgainResult(mailbox);

		// Same stall condition as the CHANGEDSINCE round, on the UID axis: work
		// selected, nothing moved, and the next round will select exactly the
		// same work. No error surfaces on its own — every failure here is caught
		// and held back — so this is the only signal that the mailbox is stuck.
		const stalled =
			newHighWaterMark === highWaterMarkUid && newLastSyncUid === lastSyncUid;
		if (stalled) {
			this.log.error(
				{
					alert: "message_sync_cursor_stalled",
					mailboxId,
					mailboxPath,
					accountId,
					pendingUids: uids.length,
					failedUids: [...failedUids],
				},
				"Message sync watermarks did not advance while UIDs were pending; this mailbox stops syncing until they do",
			);
		}

		this.log.info(
			{
				batch: 1,
				totalBatches,
				batchSize: messages.length,
				synced: syncedMessageIds.length,
				total: uids.length,
				remaining: remainingCount,
				hasMore,
				highWaterMarkUid: newHighWaterMark,
				lastSyncUid: newLastSyncUid,
				bodiesDownloaded,
			},
			"Batch complete",
		);

		return {
			syncedCount: syncedMessageIds.length,
			syncedMessageIds,
			hasMore: hasMore || hasMoreMarks,
			remainingCount,
			cursorStalled: stalled,
		};
	}

	/**
	 * Takes over the read and star marks that another mail app set in the folder that is
	 * open, where the server has no change counter to ask what changed.
	 *
	 * Nothing here holds a lock on the marks, so the order counts: first what the list
	 * shows, then which changes of the person still wait, then the flags of the mails. A
	 * mark that the person sets later makes the list another one, and then nothing is
	 * written. The next round compares again.
	 *
	 * @returns Whether marks changed and there can be more. A round that changed none would
	 *   only be repeated.
	 */
	private async takeOtherMarks(
		accountConfigId: string,
		mailbox: MailboxItem,
		{ from }: SyncChoice,
	): Promise<boolean> {
		if (this.connection.supportsCondstore()) return false;
		const { accountId, mailboxId } = mailbox;
		const starred = await this.messageService.listStarredPlaces(
			accountConfigId,
			mailboxId,
		);
		const others = await findOtherMarks(
			this.connection,
			this.messageService,
			accountConfigId,
			mailbox,
			new Set(starred.map(({ uid }) => uid)),
			from,
			MARKS_PER_ROUND,
		);
		if (others.length === 0) return false;

		const waiting = new Set(
			(await this.flagPushMarkerService?.listByAccountId(accountId))?.map(
				({ messageId }) => messageId,
			),
		);
		const settled = others.filter(({ messageId }) => !waiting.has(messageId));
		const served = new Map(
			(
				await this.connection.fetchFlags([
					...new Set(settled.map(({ uid }) => uid)),
				])
			).map(({ uid, flags }) => [uid, flags]),
		);
		await this.stopWhenRemoved();
		const taken = await pMap(
			settled,
			async (shown) => {
				const { uid } = shown;
				const flags = served.get(uid);
				// Older mail that is still to go is in no answer, and has the same marks.
				const isSame =
					flags?.includes(MessageSystemFlag.Seen) === shown.isRead &&
					flags.includes(MessageSystemFlag.Flagged) === shown.hasStars;
				if (!flags || isSame) return false;
				return this.applyServerFlags(shown, { mailboxId, uid }, flags, shown);
			},
			{ concurrency: MESSAGE_SAVE_CONCURRENCY },
		);
		return others.length === MARKS_PER_ROUND && taken.includes(true);
	}

	/**
	 * The folder was moved on while this round read it, for example because a person
	 * chose another day. The mail that was saved stays, and the next batch
	 * begins where the folder is now.
	 */
	private readAgainResult({
		mailboxId,
		fullPath,
	}: MailboxItem): SyncMessagesResult {
		this.log.info(
			{ mailboxId, mailboxPath: fullPath },
			"Folder was moved on during this round; its position was not saved",
		);
		return { ...emptySyncResult(), hasMore: true };
	}

	/**
	 * Re-key a mailbox's stored UIDs against a new UIDVALIDITY axis (#1272).
	 *
	 * One envelope-level pass (UID, envelope, size and INTERNALDATE, no body
	 * fetches — {@link matchCursorRebuild}) matched against the rows of this
	 * mailbox, also those whose move or erase waits:
	 * - Match → rewrite the row's UID in place, and nothing else: a change that
	 *   waits goes to the server with the new UID. A row
	 *   that lost its listing is synced as well, which lists it again.
	 * - Server message with no row → left below `lastSyncUid`, where the regular
	 *   enumeration saves it and queues its body, one batch per round. A rebuild
	 *   that saved it itself would, when cut off and started again, find the row
	 *   and take the mail for one it already knew.
	 * - Row that a server message could be, without proof → left without a UID.
	 *   The sync of that message settles it by content.
	 * - Row with no counterpart → left without a UID too. One folder never says
	 *   that a mail is gone, so the rounds that have read all else settle it.
	 *
	 * Every write is conditional on the UID the rebuild read, so a mutation that
	 * starts in between is neither undone nor left with a UID of the old axis.
	 *
	 * Idempotent by construction: re-entering mid-rebuild (crash recovery —
	 * the mailbox was left `rebuilding`) simply redoes the same match/rewrite
	 * pass, which converges on the same result. A row that lost its UID before the
	 * stop is read again too, or a row that looks the same would seem to be the only
	 * one. `cursorState` is stamped `rebuilding` before any write and only cleared to `normal` after the
	 * watermarks are rebuilt, so a crash anywhere in between leaves the
	 * mailbox paused rather than falling back to the stale axis.
	 *
	 * With a date (`from`) it reads back to the oldest row that is there, so older mail that
	 * Remit still has gets its new UID. Only mail from the date on is left for sync.
	 */
	private async rebuildCursor(
		mailbox: MailboxItem,
		accountId: string,
		from: number | undefined,
	): Promise<SyncMessagesResult> {
		const { mailboxId, fullPath: mailboxPath } = mailbox;

		await this.mailboxService.update(accountId, mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		const connection = this.connection;
		const box = await connection.openBox(mailboxPath);
		// Read before the pass, never after: a message arriving while the
		// rebuild runs is absent from the snapshot below, and a HIGHESTMODSEQ
		// read afterwards would already sit above that arrival's mod-sequence —
		// seeding it would close the mailbox over a message it never stored.
		const status = await connection.getMailboxStatus(mailboxPath);
		const allUids = await connection.search(["ALL"]);
		const rows = new RebuildSide();
		const rowIds: string[] = [];
		const isListed: boolean[] = [];
		let oldestRow = Number.POSITIVE_INFINITY;
		let continuationToken: string | undefined;
		do {
			const page = await this.messageService.listRowsToRebuild(mailboxId, {
				continuationToken,
			});
			rows.add(page.items);
			for (const row of page.items) {
				rowIds.push(row.messageId);
				isListed.push(row.isListed);
				oldestRow = Math.min(oldestRow, row.internalDate);
			}
			continuationToken = page.continuationToken;
		} while (continuationToken);

		const wanted = await this.wantedUids(from);
		const readUids =
			from === undefined
				? allUids
				: await connection.search([
						["SINCE", listSince(Math.min(from, oldestRow))],
					]);

		const mails = new RebuildSide();
		// The snapshot FETCH can drop a mail, and a UID nobody accounts for would be
		// lost once the mod-sequence is seeded. So that one is left for sync as well.
		const unknownUids: number[] = [];
		for (let start = 0; start < readUids.length; start += ENVELOPES_PER_FETCH) {
			const asked = readUids.slice(start, start + ENVELOPES_PER_FETCH);
			const snapshots = await connection.fetchEnvelopeSnapshots(asked);
			mails.add(
				snapshots.map((snapshot) => ({
					...sightedMailOf(snapshot),
					internalDate: snapshot.internalDate.getTime(),
				})),
			);
			const served = new Set(snapshots.map(({ uid }) => uid));
			unknownUids.push(...asked.filter((uid) => !served.has(uid)));
		}

		// The listing can leave a mail out, and a folder can show only its newest
		// mail. So a row without a mail stays, without a UID that could name another
		// mail, until the folder is read to the end.
		const mailOf = matchCursorRebuild(mails, rows);
		const isKnown = new Uint8Array(mails.uids.length);
		const renumbered: { messageId: string; uid: number; newUid: number }[] = [];
		for (const [at, messageId] of rowIds.entries()) {
			const uid = rows.uids[at] ?? 0;
			// Sync binds a row without a UID to its mail. Here it only counts as one that
			// looks the same.
			if (uid === 0) continue;
			const mail = mailOf[at] ?? -1;
			if (mail >= 0 && isListed[at]) isKnown[mail] = 1;
			const newUid = mails.uids[mail] ?? 0;
			if (uid !== newUid) renumbered.push({ messageId, uid, newUid });
		}
		await this.messageService.renumberUids(mailboxId, renumbered);
		for (const [at, uid] of mails.uids.entries()) {
			if (!isKnown[at]) unknownUids.push(uid);
		}
		const leftUids = wanted
			? unknownUids.filter((uid) => wanted.has(uid))
			: unknownUids;

		const isListedWhole =
			allUids.length >= Math.max(box.messages.total, status.messages);
		const complete = leftUids.length === 0 && isListedWhole;
		const highestUid = highestOf(allUids);
		const lowestUid = allUids.reduce(
			(lowest, uid) => Math.min(lowest, uid),
			highestUid,
		);

		const saved = await this.mailboxService.savePosition(mailbox, {
			cursorState: MailboxCursorState.normal,
			uidValidity: box.uidvalidity,
			highWaterMarkUid: highestUid,
			lastSyncUid: complete
				? lowestUid
				: highestOf(isListedWhole ? leftUids : allUids) + 1,
			highestModseq: complete ? status.highestModseq : "0",
			uidNext: complete ? status.uidNext : 1,
			lastMessageSyncAt: Date.now(),
			messageCount: status.messages,
			unseenCount: await this.unreadIn(mailboxId, status, from),
			deletedCount: status.deletedCount,
		});
		if (!saved) return this.readAgainResult(mailbox);

		this.log.info(
			{
				mailboxId,
				mailboxPath,
				rows: rowIds.length,
				matched: mailOf.filter((mail, at) => mail >= 0 && rows.uids[at]).length,
				left: leftUids.length,
			},
			"Mailbox cursor rebuild complete; returned to normal",
		);

		return {
			...emptySyncResult(),
			hasMore: !complete,
			remainingCount: leftUids.length,
		};
	}

	/**
	 * One CHANGEDSINCE round (issue #20).
	 *
	 * A single `FETCH ... (CHANGEDSINCE <modseq>)` over the whole UID space
	 * lists both the messages that arrived and the messages whose metadata
	 * changed since the stored watermark, so a flag flipped on another client
	 * is picked up without enumerating the folder. The round then fetches the
	 * oldest of those changes. Rows already present in this folder take the
	 * metadata path — the envelope, body structure and addresses are immutable,
	 * so re-writing them for a read-state change would be pure waste; everything
	 * else, a row another client moved here from a folder it points at included,
	 * takes the normal save pipeline (#1386).
	 *
	 * Expunges are invisible here (CONDSTORE without QRESYNC never reports
	 * them, RFC 7162 Section 3.1.2.1): the caller compares the folder with its
	 * rows once all changes are read.
	 */
	private async syncChangedSince(params: {
		mailbox: MailboxItem;
		accountId: string;
		accountConfigId: string;
		cursor: ChangeCursor;
		box: { uidvalidity: number };
		status: ImapMailboxStatus;
		queueBodies: QueueBodies;
		batchSize: number;
		choice: SyncChoice;
	}): Promise<SyncMessagesResult> {
		const {
			mailbox,
			accountId,
			accountConfigId,
			cursor,
			box,
			status,
			queueBodies,
			batchSize,
			choice,
		} = params;
		const { from } = choice;
		const mailboxId = mailbox.mailboxId;
		const mailboxPath = mailbox.fullPath;

		const connection = this.connection;
		// Ask from the last COMPLETE mod-sequence, so a group left part-applied
		// by an earlier round is served again in full; its applied members are
		// then dropped by position, without a lookup.
		const changed = await connection.fetchChangedSince(cursor.modseq);

		const wanted = await this.wantedUids(from);
		const ordered = await this.withoutUnread(
			mailbox,
			dropAppliedPrefix(orderByModseq(changed.changes), cursor),
			wanted,
		);

		const { batch, messages } = await this.fetchRound(
			mailboxId,
			ordered.slice(0, batchSize),
		);
		const applicable = messages.filter(hasEnvelope);

		// A mail can leave the folder between the list of changes and its fetch.
		// Its change is over; one still in the folder is not (see
		// `isMessageGoneFromOpenMailbox`).
		const servedUids = new Set(messages.map((msg) => msg.uid));
		const unservedUids = batch
			.map(({ uid }) => uid)
			.filter((uid) => !servedUids.has(uid));
		const droppedUids =
			unservedUids.length > 0
				? await connection.search([["UID", unservedUids.join(",")]])
				: [];

		// A dropped row, or a row carrying no ENVELOPE, holds the cursor and is
		// retried; it is never set aside. On this path the message is usually one
		// already stored — it demonstrably had a sender, a date and a Message-ID
		// when it was first saved — so an envelope-less row is the FETCH glitching
		// (#408), not the message being defective. Quarantining it would tell the
		// user a message they can open and read "arrived without a sender". A
		// transient glitch heals on the retry; a persistent one trips the
		// stalled-cursor alert, which is what that alert is for.
		const unusableUids = [...droppedUids, ...envelopeLessUidsOf(messages)];
		if (unusableUids.length > 0) {
			this.log.warn(
				{ mailboxId, mailboxPath, unusableUids },
				"FETCH returned no usable row for some changes; holding the sync cursor below them",
			);
		}

		const { outcomes, bodiesDownloaded } = await this.applyBatch(
			{ ...mailbox, uidValidity: box.uidvalidity },
			accountId,
			accountConfigId,
			applicable,
			"FlagsOnly",
			choice,
		);

		const saveFailedUids = saveFailedUidsOf(outcomes);
		if (saveFailedUids.length > 0) {
			this.log.warn(
				{ mailboxId, mailboxPath, failedUids: saveFailedUids },
				"Some changes failed to apply; holding the sync cursor below them for retry",
			);
		}
		const unresolvedUids = unresolvedSightingUids(outcomes);
		if (unresolvedUids.length > 0) {
			this.log.warn(
				{ mailboxId, mailboxPath, unresolvedUids },
				"Some sightings reached no verdict about the folder their row points at; holding the sync cursor below them",
			);
		}
		const failedUids = new Set([
			...saveFailedUids,
			...unusableUids,
			...unresolvedUids,
		]);

		const syncedMessageIds = syncedMessagesOf(outcomes).map((m) => m.messageId);

		// A dropped row carries no mod-sequence to stop below, so an incomplete
		// fetch moves neither watermark and the next round asks for it all again.
		const {
			cursor: nextCursor,
			passed,
			hasMore,
		} = changed.complete
			? advanceChangeCursor({
					cursor,
					serverModseq: parseModseq(status.highestModseq),
					ordered,
					batch,
					failedUids,
				})
			: { cursor, passed: [], hasMore: false };
		const highestModseq = formatChangeCursor(nextCursor);
		const caughtUp = changed.complete && !hasMore && failedUids.size === 0;

		await this.settleHeaderWarnings(accountConfigId, mailbox, box.uidvalidity, {
			failedUids: [...saveFailedUids, ...unusableUids],
			syncedUids: syncedUidsOf(outcomes),
			serverUids: {
				kind: "OnRequest",
				list: () => connection.search(["ALL"]),
			},
		});

		// The UID watermark obeys the same clamp as the enumeration path even
		// though the cursor governs retries here: a mailbox that later falls
		// back to enumeration must not find a failed UID already behind its
		// forward watermark.
		const { highWaterMarkUid: newHighWaterMark } = advanceUidWatermarks({
			batchUids: changed.complete ? batch.map((msg) => msg.uid) : [],
			failedUids,
			lastSyncUid: mailbox.lastSyncUid || 0,
			highWaterMarkUid: mailbox.highWaterMarkUid || 0,
		});

		const passedUids = new Set(passed.map((msg) => msg.uid));
		await queueBodies(bodiesToQueue(outcomes, (uid) => passedUids.has(uid)));
		const saved = await this.mailboxService.savePosition(mailbox, {
			highestModseq,
			...(caughtUp ? { uidNext: status.uidNext } : {}),
			highWaterMarkUid: newHighWaterMark,
			lastMessageSyncAt: Date.now(),
			uidValidity: box.uidvalidity,
			messageCount: status.messages,
			unseenCount: await this.unreadIn(mailboxId, status, from),
			deletedCount: status.deletedCount,
		});
		if (!saved) return this.readAgainResult(mailbox);

		// A round that had work to do and moved nothing is stalled: the same
		// fetch will return the same set forever, and the set only grows as the
		// mailbox keeps changing. Nothing above this call fails, so nothing else
		// would ever notice — the queue message is acked either way.
		const stalled =
			(ordered.length > 0 || !changed.complete) &&
			highestModseq === mailbox.highestModseq;
		if (stalled) {
			this.log.error(
				{
					alert: "message_sync_cursor_stalled",
					mailboxId,
					mailboxPath,
					accountId,
					cursor: highestModseq,
					pendingChanges: ordered.length,
					failedUids: [...failedUids],
				},
				"Message sync cursor did not advance while changes were pending; this mailbox stops seeing changes until it does",
			);
		}

		this.log.info(
			{
				mailboxId,
				mailboxPath,
				changed: ordered.length,
				applied: batch.length,
				created: syncedMessageIds.length,
				bodiesDownloaded,
				fromCursor: formatChangeCursor(cursor),
				cursor: highestModseq,
				hasMore,
			},
			"CHANGEDSINCE round complete",
		);

		return {
			syncedCount: syncedMessageIds.length,
			syncedMessageIds,
			hasMore,
			remainingCount: ordered.length - batch.length,
			cursorStalled: stalled,
		};
	}

	/**
	 * Drops the changes of older mail that the account doesn't read, before they are
	 * fetched. Mail that came in since the last round stays: it can be an older mail
	 * that Remit has in another folder.
	 */
	private async withoutUnread(
		{ mailboxId, highWaterMarkUid }: MailboxItem,
		changes: ImapChange[],
		wanted: ReadonlySet<number> | undefined,
	): Promise<ImapChange[]> {
		if (!wanted) return changes;
		const older = changes.filter(
			({ uid }) => uid <= highWaterMarkUid && !wanted.has(uid),
		);
		const rows = await this.messageService.listByUids(
			mailboxId,
			older.map(({ uid }) => uid),
		);
		const kept = new Set(rows.map(({ uid }) => uid));
		const dropped = new Set(older.filter(({ uid }) => !kept.has(uid)));
		return changes.filter((change) => !dropped.has(change));
	}

	private async settleHeaderWarnings(
		accountConfigId: string,
		mailbox: MailboxItem,
		uidValidity: number,
		round: SyncWarningRound,
	): Promise<void> {
		await this.syncWarningService.settle(
			{
				accountConfigId,
				accountId: mailbox.accountId,
				mailboxId: mailbox.mailboxId,
				uidValidity,
			},
			SyncWarningStage.Header,
			{
				...round,
				uidsWithRow: async (uids) =>
					(await this.messageService.listByUids(mailbox.mailboxId, uids)).map(
						({ uid }) => uid,
					),
			},
		);
	}

	/**
	 * Identify a batch as a whole, then save each mail on its own. No mail can
	 * abort the batch: an error is caught and reported as a `failed` outcome, so
	 * its UID is held back from the watermark and retried next cycle. This is the
	 * guardrail that stops a single unsaveable message from permanently freezing
	 * the mailbox (#817).
	 *
	 * A CHANGEDSINCE round passes `FlagsOnly`: the envelope, structure and
	 * addresses of a mail this folder already lists are immutable, so writing
	 * them again for a read-state change would be pure waste. A listed mail
	 * without a stored body still needs a body job, because the round that wrote
	 * its row may have stopped before it queued one.
	 */
	private async applyBatch(
		mailbox: MailboxItem,
		accountId: string,
		accountConfigId: string,
		messages: EnvelopedMessage[],
		known: "Rewrite" | "FlagsOnly",
		choice: SyncChoice,
	): Promise<{ outcomes: BatchOutcome[]; bodiesDownloaded: number }> {
		const roles = await this.folderRolesFor(accountId, accountConfigId);
		const { identities, bodiesDownloaded } = await identifySightings(
			{
				connection: this.connection,
				mailboxService: this.mailboxService,
				messageService: this.messageService,
				storageService: this.storageService,
				log: this.log,
			},
			{
				accountId,
				accountConfigId,
				mailbox,
				foldersAreLabels: roles.foldersAreLabels,
			},
			messages.map(sightedMailOf),
		);
		if (messages.length > 0) await this.stopWhenRemoved();
		const round = { mailbox, accountId, accountConfigId, roles, choice };
		const outcomes = await pMap(
			messages,
			(msg) =>
				this.applySighting(
					round,
					msg,
					identities.get(msg.uid) ?? { kind: "NotYet" },
					known,
				).catch((error): BatchOutcome => {
					this.log.warn(
						{
							mailboxId: mailbox.mailboxId,
							uid: msg.uid,
							error: error instanceof Error ? error.message : String(error),
						},
						"Failed to save message; will retry on next sync",
					);
					return { kind: "failed", uid: msg.uid };
				}),
			{ concurrency: MESSAGE_SAVE_CONCURRENCY },
		);
		await this.fileNewMail(
			round,
			messages.flatMap((msg, at) => {
				const outcome = outcomes[at];
				if (identities.get(msg.uid)?.kind !== "NewMail") return [];
				if (outcome?.kind !== "saved") return [];
				return outcome.rows.map(({ messageId }) => ({ messageId, msg }));
			}),
		);
		return { outcomes, bodiesDownloaded };
	}

	/**
	 * Moves the new mail that a filter can place without its text, before the cursor
	 * moves. The rest waits for its text.
	 *
	 * An error fails the round. The next one knows the mail already, and leaves it to
	 * the text.
	 */
	private async fileNewMail(
		{ mailbox, accountId, accountConfigId, choice }: SyncRound,
		stored: { messageId: string; msg: EnvelopedMessage }[],
	): Promise<void> {
		const { filterConfig } = this;
		if (!filterConfig) return;
		const { mailboxId, createdAt, highWaterMarkUid } = mailbox;
		const folder = {
			createdAt,
			readAgainFrom: choice.chosenAt,
			newFromUid: highWaterMarkUid > 0 ? highWaterMarkUid + 1 : undefined,
		};
		const arrived = stored.flatMap(({ messageId, msg }) => {
			const { uid } = msg;
			const internalDate = msg.internalDate.getTime();
			const headers = filterHeadersOf(msg);
			return headers && !isReadAgain({ internalDate, uid }, folder)
				? [{ messageId, internalDate, headers }]
				: [];
		});
		if (arrived.length === 0) return;
		const placement = await resolveFolderPlacement(
			this.mailboxSpecialUseService,
			accountId,
			mailboxId,
		);
		if (placement === FromPlacement.Other) return;

		const pipeline = new FilterPipeline(filterConfig, this.log);
		const filters = await pipeline.prepare(
			accountConfigId,
			accountId,
			await filterConfig.filterService.listByAccountAndState(
				accountConfigId,
				FilterState.Active,
			),
		);
		const placed = arrived.flatMap(({ messageId, internalDate, headers }) => {
			const { move } = pipeline.decide(
				filtersForArrival(filters, { placement, internalDate }),
				headers,
			);
			return move ? [{ messageId, ...move }] : [];
		});
		for (const [filterId, mails] of Map.groupBy(placed, (m) => m.filterId)) {
			const [{ destinationMailboxId }] = mails;
			await filterConfig.moveMails(
				accountId,
				mails.map(({ messageId }) => messageId),
				{
					to: destinationMailboxId,
					from: mailboxId,
					reason: filterMoveReason(filterId, mailboxId, destinationMailboxId),
				},
			);
		}
	}

	/**
	 * Point a row at the mail a search proved to be its own, at `uid` of the open
	 * `mailbox`, as a round that sees a mail moved does. The row has to stand where
	 * `row` says. Resolves `false` when it changed since, with nothing written.
	 */
	async followMove(
		account: { accountId: string; accountConfigId: string },
		mailbox: MailboxItem,
		row: MovedRow,
		uid: number,
	): Promise<boolean> {
		const msg = (await this.connection.fetchMessages([uid])).find(hasEnvelope);
		if (!msg) {
			throw new Error(
				`FETCH returned no envelope for UID ${uid} in ${mailbox.fullPath}`,
			);
		}
		const { accountId, accountConfigId } = account;
		const roles = await this.folderRolesFor(accountId, accountConfigId);
		await this.stopWhenRemoved();
		const outcome = await this.applySighting(
			{ mailbox, accountId, accountConfigId, roles, choice: {} },
			msg,
			{ kind: "Moved", row },
			"Rewrite",
		);
		return outcome.kind === "saved";
	}

	private async applySighting(
		round: SyncRound,
		msg: EnvelopedMessage,
		identity: SightingIdentity,
		known: "Rewrite" | "FlagsOnly",
	): Promise<BatchOutcome> {
		const { uid } = msg;
		const internalDate = msg.internalDate.getTime();
		const here = { mailboxId: round.mailbox.mailboxId, uid };
		const landed = (messageId: string, saved: boolean): BatchOutcome => {
			if (!saved) return { kind: "waiting", uid };
			const rows = [{ messageId, uid, internalDate }];
			return { kind: "saved", uid, rows, bodyless: rows, isUnqueued: true };
		};
		const done: BatchOutcome = {
			kind: "saved",
			uid,
			rows: [],
			bodyless: [],
			isUnqueued: false,
		};

		switch (identity.kind) {
			case "NotYet":
				return { kind: "waiting", uid };
			case "Left":
				return done;
			case "ListedElsewhere": {
				const { messageId, mailboxId, uid: from } = identity.row;
				const at = { mailboxId, uid: from };
				const applied = await this.applyFlagsTo(
					round,
					messageId,
					at,
					msg.flags,
				);
				return applied === "Elsewhere" ? { kind: "waiting", uid } : done;
			}
			case "Known": {
				const written: SyncedMessage[] = [];
				const bodyless: SyncedMessage[] = [];
				let waiting = false;
				let isUnqueued = false;
				for (const row of identity.rows) {
					const { messageId } = row;
					const applied = await this.applyFlagsTo(
						round,
						messageId,
						here,
						msg.flags,
					);
					if (applied === "Elsewhere") {
						waiting = true;
						continue;
					}
					const listed = applied === "Applied";
					if (!listed || known === "Rewrite") {
						const claim = { kind: "Keep" } as const;
						if (!(await this.saveMessage(round, msg, messageId, claim))) {
							waiting = true;
							continue;
						}
						written.push({ messageId, uid, internalDate });
					}
					if (row.bodyStorageKey) continue;
					bodyless.push({ messageId, uid, internalDate });
					if (!listed || row.updatedAt > round.mailbox.lastMessageSyncAt) {
						isUnqueued = true;
					}
				}
				return waiting
					? { kind: "waiting", uid }
					: { kind: "saved", uid, rows: written, bodyless, isUnqueued };
			}
			case "Moved": {
				const { messageId, mailboxId, uid: from } = identity.row;
				const saved = await this.saveMessage(round, msg, messageId, {
					kind: "Move",
					from: { mailboxId, uid: from },
				});
				if (!saved) return landed(messageId, false);
				const applied = await this.applyFlagsTo(
					round,
					messageId,
					here,
					msg.flags,
				);
				return landed(messageId, applied !== "Elsewhere");
			}
			case "NewMail":
				// Older mail that Remit doesn't have: moved into this folder, or from just
				// before the date.
				if (internalDate < (round.choice.from ?? 0)) return done;
				return landed(
					identity.messageId,
					await this.saveMessage(round, msg, identity.messageId, {
						kind: "Create",
					}),
				);
		}
	}

	/**
	 * Give a stored row the server's flags, while it stands `at` the place they
	 * were read for. The mail of a row that is `Elsewhere` waits for the next
	 * round: when its move fails, the row is back and still has to get them.
	 */
	private async applyFlagsTo(
		round: SyncRound,
		messageId: string,
		at: ServerPlace,
		flags: string[],
	): Promise<"Applied" | "Unlisted" | "Elsewhere"> {
		const listing = await this.threadMessageService.findByMessageId(
			round.accountConfigId,
			messageId,
		);
		if (!listing) return "Unlisted";
		return (await this.applyServerFlags(listing, at, flags))
			? "Applied"
			: "Elsewhere";
	}

	/**
	 * Bring a stored row's read and star state, and its MessageFlag
	 * records, in line with the server's flags.
	 *
	 * A field with a pending outbound push is left alone: the user flipped it
	 * locally, IMAP has not been told yet, and the server's answer is
	 * therefore known-stale for that field. Writing it back would revert the
	 * flip in front of the user and then push the reverted value.
	 */
	private async applyServerFlags(
		existing: Omit<ShownMarks, "uid">,
		at: ServerPlace,
		flags: string[],
		shown?: ServerFlagsWrite["shown"],
	): Promise<boolean> {
		const isRead = flags.includes(MessageSystemFlag.Seen);
		const hasStars = flags.includes(MessageSystemFlag.Flagged);

		const updates: {
			isRead?: boolean;
			hasStars?: boolean;
			star?: (typeof StarColor)[keyof typeof StarColor];
		} = {};
		if (
			existing.isRead !== isRead &&
			!(await this.hasPendingPush(existing.messageId, MessageSystemFlag.Seen))
		) {
			updates.isRead = isRead;
		}
		if (
			existing.hasStars !== hasStars &&
			!(await this.hasPendingPush(
				existing.messageId,
				MessageSystemFlag.Flagged,
			))
		) {
			updates.hasStars = hasStars;
			// `hasStars` is the boolean of record and `star` its presentation
			// colour; the two may never disagree (#58). A star cleared upstream
			// loses its colour; one set upstream takes the standard colour unless
			// the row already carries a real one the user chose.
			if (!hasStars) {
				updates.star = StarColor.None;
			} else if (
				existing.star === undefined ||
				existing.star === StarColor.None
			) {
				updates.star = StarColor.Yellow;
			}
		}

		const changes = Object.keys(updates).length > 0;
		const isStored = await this.mirrorFlags(
			existing.messageId,
			at,
			flags,
			changes
				? { threadMessageId: existing.threadMessageId, ...updates }
				: undefined,
			shown,
		);
		if (!isStored || !changes) return isStored;

		this.log.info(
			{
				messageId: existing.messageId,
				threadMessageId: existing.threadMessageId,
				...updates,
			},
			"Applied server flag state",
		);
		return true;
	}

	private async hasPendingPush(
		messageId: string,
		flagName: string,
	): Promise<boolean> {
		if (!this.flagPushMarkerService) return false;
		const marker = await this.flagPushMarkerService.find(messageId, flagName);
		return marker !== null;
	}

	/**
	 * Bring the MessageFlag records in line with the server for the read
	 * and star state and the RFC 5788 keywords $Junk / $NotJunk, and the list with
	 * them. A change that waits is only in the list, so these follow the server.
	 * Resolves `false`, with nothing written, when the row no longer stands `at`, or
	 * when the list no longer shows the marks in `shown`.
	 *
	 * This mailbox is never remit-only — Apple Mail or another IMAP client is
	 * routinely connected too — so a keyword is message state, nothing more. It
	 * never reaches the Address model: reading another client's keyword as a
	 * standing rule about the sender is the exact fight this mirror must not pick.
	 */
	private async mirrorFlags(
		messageId: string,
		at: ServerPlace,
		serverFlags: string[],
		listing?: ServerFlagsWrite["listing"],
		shown?: ServerFlagsWrite["shown"],
	): Promise<boolean> {
		const added: string[] = [];
		const removed: string[] = [];
		if (this.messageFlagService) {
			const held = await this.messageFlagService.getFlags(messageId);
			for (const flagName of MIRRORED_FLAGS) {
				const present = serverFlags.includes(flagName);
				if (held.some((flag) => flag.flagName === flagName) === present)
					continue;
				(present ? added : removed).push(flagName);
			}
		}
		if (added.length + removed.length === 0 && !listing) return true;
		return this.messageService.saveServerFlags({
			messageId,
			at,
			added,
			removed,
			shown,
			listing,
		});
	}

	/**
	 * Fetch the selected messages in order, until their addresses fill a round:
	 * storing those is what takes its time. `batch` is the part of the selection
	 * this round covers, and the rest is left to the next one.
	 */
	private async fetchRound<T extends { uid: number }>(
		mailboxId: string,
		selected: T[],
	): Promise<{ batch: T[]; messages: ImapMessage[] }> {
		const messages: ImapMessage[] = [];
		let addressBytes = 0;
		for (let start = 0; start < selected.length; start += MESSAGES_PER_FETCH) {
			const uids = selected
				.slice(start, start + MESSAGES_PER_FETCH)
				.map(({ uid }) => uid);
			const rows = await this.connection.fetchMessages(uids);
			const served = new Map(rows.map((row) => [row.uid, row]));
			for (const [index, uid] of uids.entries()) {
				const message = served.get(uid);
				if (!message) continue;
				addressBytes += addressBytesOf(message.envelope);
				if (addressBytes > ROUND_ADDRESS_BYTES) {
					return { batch: selected.slice(0, start + index), messages };
				}
				if (message.areAddressesCut) {
					this.log.warn(
						{ mailboxId, uid },
						"A message has more addresses than are read; the last ones are left out",
					);
				}
				messages.push(message);
			}
		}
		return { batch: selected, messages };
	}

	/**
	 * Which folders hold Junk and Trash for this account, resolved once per
	 * batch rather than per message: the lookup reads an appointment row and
	 * the account’s mailbox list, and every message in a batch shares both.
	 */
	private async folderRolesFor(
		accountId: string,
		accountConfigId: string,
	): Promise<AccountFolderRoles> {
		const [junk, trash, configJunkRoles, mailboxes] = await Promise.all([
			this.mailboxSpecialUseService.findJunkMailbox(accountId),
			this.mailboxSpecialUseService.findTrashMailbox(accountId),
			this.mailboxSpecialUseService.resolveJunkRolesForConfig(accountConfigId),
			this.mailboxService.listAllByAccount(accountId),
		]);
		return {
			junkMailboxId: junk?.mailboxId ?? null,
			trashMailboxId: trash?.mailboxId ?? null,
			configJunkRoles,
			foldersAreLabels: mailboxes.some(isVirtualCopyMailbox),
		};
	}

	/**
	 * Write a mail to the row it was identified as. Resolves `false`, with this
	 * folder left without the row, when the row changed after it was identified:
	 * a user move won, or another round took the id of a new mail first.
	 */
	private async saveMessage(
		round: SyncRound,
		msg: EnvelopedMessage,
		messageId: string,
		claim: SightedMailWrite["claim"],
	): Promise<boolean> {
		const { mailbox, accountId, accountConfigId, roles } = round;
		const mailboxId = mailbox.mailboxId;
		const sighting = addressSightingIn(mailboxId, roles);
		const envelope = msg.envelope;

		const internalDateMs = msg.internalDate.getTime();
		const { value: sentDate, usedFallback: dateFellBack } = parseHeaderDate(
			envelope.date,
			internalDateMs,
		);
		if (dateFellBack) {
			this.log.warn(
				{
					mailboxId,
					messageId,
					uid: msg.uid,
				},
				"Unparseable Date header; fell back to IMAP internalDate",
			);
		}

		const bodyParts = buildBodyPartUpserts(msg.bodyStructure);
		const hasAttachment = bodyParts.some(
			(p) => !p.isMultipart && p.disposition === "attachment",
		);

		// The address book first: what this folder says about a sender is true
		// whichever round stores the mail. Then the row with everything stored about
		// the mail, in one commit that writes nothing when the row is no longer
		// where it was identified, so two rounds never mix two mails on one row. The
		// ThreadMessage last, so the list path never anchors on a ThreadMessage
		// whose Message does not yet exist (#1209).
		//
		// Every write is idempotent and keyed on a derived id, so a save that fails
		// part-way is repaired by the next round repeating it: the UID's watermark
		// only moves once the save returns.
		const addresses = await this.harvestAddresses(
			accountConfigId,
			envelope,
			sighting,
		);
		const stored = await this.messageService.saveSighted({
			message: {
				messageId,
				mailboxId,
				uid: msg.uid,
				sequenceNumber: msg.seq,
				rfc822Size: msg.size ?? 0,
				internalDate: internalDateMs,
			},
			claim,
			envelope: {
				dateValue: sentDate,
				dateRaw: envelope.date,
				subject: envelope.subject,
				messageIdValue: envelope.messageId,
			},
			references: messageReferencesOf(envelope, msg.references),
			addresses,
			bodyParts,
		});
		if (!stored) {
			// The removal of a Remit account clears the address book after the folders,
			// so only addresses of a mail whose folder is gone can come too late for it.
			await this.addressService.takeBackWhenRemoved(
				accountConfigId,
				addresses.map(({ addressId }) => addressId),
			);
			return false;
		}

		// Withholding reads the pointer, so it is re-derived whenever the
		// pointer could have changed the answer: a save into Junk, and a
		// re-point in either direction. The reconcile both applies and lifts,
		// so a sender whose only mail was moved out of Junk is restored by the
		// same call that would have withheld them (#859).
		if (sighting === "junk" || claim.kind === "Move") {
			await this.addressService.reconcileJunkOnlyForMessage(
				messageId,
				roles.configJunkRoles,
			);
		}

		const here = { mailboxId, uid: msg.uid };
		if (!(await this.mirrorFlags(messageId, here, msg.flags))) return false;

		await this.createThreadForMessage(
			this.threadMessageService,
			messageId,
			mailboxId,
			accountId,
			accountConfigId,
			msg.internalDate.getTime(),
			sentDate,
			envelope,
			msg.flags,
			// The category of the Message this same save just wrote. A new
			// message is `uncategorized` until body-sync classifies it; a row
			// created for a Message that is ALREADY classified takes the decided
			// value rather than sitting stale forever behind a body-sync pass that
			// will skip it. That happens on thread-root drift — the same message
			// re-saved under different `References` mints a second threadId and so
			// a second row — not on a second mailbox, which resolves to the row
			// that already exists (issue #320).
			stored.category,
			msg.references,
			hasAttachment,
		);

		return true;
	}

	/**
	 * Add what this folder says about every address on the envelope to the address
	 * book, and return the addresses to store with the mail.
	 *
	 * An unusable address is dropped and the message is written anyway, and that
	 * stays deliberate under the quarantine rules (issue #72). What is lost is one
	 * envelope address, not the message: it is stored, listed and readable, and
	 * its body is untouched. Setting the whole message aside over a malformed From
	 * would take readable mail out of the mailbox to protect a display name.
	 */
	private async harvestAddresses(
		accountConfigId: string,
		envelope: ImapEnvelope,
		sighting: AddressSighting,
	): Promise<SightedMailWrite["addresses"]> {
		const roles: [
			(typeof AddressRole)[keyof typeof AddressRole],
			ImapAddress[] | undefined,
		][] = [
			[AddressRole.From, envelope.from],
			[AddressRole.Sender, envelope.sender],
			[AddressRole.ReplyTo, envelope.replyTo],
			[AddressRole.To, envelope.to],
			[AddressRole.Cc, envelope.cc],
			[AddressRole.Bcc, envelope.bcc],
		];
		const harvested: SightedMailWrite["addresses"] = [];
		for (const [addressRole, addresses] of roles) {
			for (const [addressOrder, address] of (addresses ?? []).entries()) {
				if (!isParseableEmailAddress(address)) continue;
				const { mailbox: localPart, host: domain } = address;
				const displayName = harvestedDisplayName(address);
				const normalizedEmail = `${localPart}@${domain}`.toLowerCase();
				const addressId = deriveAddressId(accountConfigId, normalizedEmail);
				const addressInput = {
					addressId,
					accountConfigId,
					localPart,
					domain,
					normalizedEmail,
					normalizedCompound:
						`${displayName.toLowerCase()} ${normalizedEmail}`.trim(),
					displayName,
				};
				if (sighting === "junk") {
					await this.addressService.upsertJunkAddress(addressInput);
				} else if (sighting === "discarded") {
					await this.addressService.upsertAddress(addressInput);
				} else {
					await this.addressService.upsertCorrespondentAddress(addressInput);
				}
				harvested.push({
					addressId,
					displayName,
					normalizedEmail,
					addressRole,
					addressOrder,
				});
			}
		}
		return harvested;
	}

	/**
	 * The thread a synced message files under. A message keeps the thread it is
	 * already stored in; a reply joins the thread its parent is stored in;
	 * otherwise the thread is derived from the root `threadRootOf` names.
	 */
	private async threadFor(
		threadMessageService: IThreadMessageRepository,
		messageId: string,
		accountId: string,
		accountConfigId: string,
		envelope: ImapEnvelope,
		references: string[] | undefined,
	): Promise<string> {
		const own = await threadMessageService.findByMessageId(
			accountConfigId,
			messageId,
		);
		if (own) return own.threadId;

		const parent = parentOf(envelope, references);
		const parentRow = parent
			? await threadMessageService.findByMessageId(
					accountConfigId,
					deriveMessageId(accountId, parent),
				)
			: null;
		return (
			parentRow?.threadId ??
			deriveThreadId(
				accountConfigId,
				threadRootOf(envelope, references, messageId),
			)
		);
	}

	/**
	 * Joins the rows written on either side of a parent and its reply, after
	 * this message's own row exists. Replies that arrived before this message,
	 * and so were keyed on its own id, follow it into its thread; and a reply
	 * whose parent was saved while it was being saved follows the parent, but
	 * only from the thread it derived for itself — a thread it joined or was
	 * already stored in is left as it is.
	 *
	 * Both checks run after the create, so of a parent and a reply saved
	 * concurrently at least one sees the other's row: neither is left in a
	 * thread of its own.
	 */
	private async joinThreads(
		threadMessageService: IThreadMessageRepository,
		messageId: string,
		accountId: string,
		accountConfigId: string,
		envelope: ImapEnvelope,
		references: string[] | undefined,
		threadId: string,
	): Promise<void> {
		if (isValidMessageId(envelope.messageId)) {
			await threadMessageService.rekeyThread(
				accountConfigId,
				deriveThreadId(accountConfigId, wireMessageId(envelope.messageId)),
				threadId,
			);
		}

		const parent = parentOf(envelope, references);
		if (!parent) return;
		const derived = deriveThreadId(
			accountConfigId,
			threadRootOf(envelope, references, messageId),
		);
		if (threadId !== derived) return;
		const parentRow = await threadMessageService.findByMessageId(
			accountConfigId,
			deriveMessageId(accountId, parent),
		);
		if (!parentRow || parentRow.threadId === threadId) return;
		await threadMessageService.rekeyThread(
			accountConfigId,
			threadId,
			parentRow.threadId,
		);
	}

	/**
	 * Create the ThreadMessage for a synced message, then join it to its
	 * parent and replies.
	 *
	 * `category` is the value the caller already holds from the Message it just
	 * wrote, so the row starts out agreeing with it rather than defaulting to
	 * `uncategorized` behind an already-classified message.
	 */
	private async createThreadForMessage(
		threadMessageService: IThreadMessageRepository,
		messageId: string,
		mailboxId: string,
		accountId: string,
		accountConfigId: string,
		internalDate: number,
		sentDate: number,
		envelope: ImapEnvelope,
		flags: string[],
		category: ThreadMessageItem["category"],
		references?: string[],
		hasAttachment = false,
	): Promise<void> {
		const threadId = await this.threadFor(
			threadMessageService,
			messageId,
			accountId,
			accountConfigId,
			envelope,
			references,
		);

		const isRead = flags.includes(MessageSystemFlag.Seen);

		// The server's \Flagged keyword is the star. Mail flagged in another
		// client must arrive starred, so carry it through on create rather than
		// defaulting every row to unstarred. Both comparisons go through the
		// generated members, which carry the wire spelling (reader#65) and are
		// the same values the flag-push markers are keyed by — one source of
		// truth for the wire flag and the record of it.
		const hasStars = flags.includes(MessageSystemFlag.Flagged);

		// Extract sender info. When the server could not parse the From address,
		// omit fromEmail rather than persist a fabricated string — a display name
		// may still be present and useful, so keep it. This is the sender label the
		// message list shows and the search index tokenizes, so it takes the same
		// guard as the address book (issue #826).
		const fromAddr = envelope.from?.[0];
		const fromEmail = senderOf(envelope);
		const fromName = harvestedDisplayName(fromAddr) || undefined;

		// Calculate reference order (position in the thread chain)
		// references.length gives the position since References = [root, parent1, parent2, ...]
		const referenceOrder = references?.length ?? (envelope.inReplyTo ? 1 : 0);

		// Create ThreadMessage linking message to thread
		await threadMessageService
			.create({
				threadId,
				messageId,
				accountConfigId,
				mailboxId,
				messageIdHeader: envelope.messageId,
				inReplyTo: envelope.inReplyTo,
				referenceOrder,
				fromEmail,
				fromName,
				subject: envelope.subject,
				internalDate,
				sentDate,
				isRead,
				isDeleted: false,
				hasAttachment,
				hasStars,
				star: hasStars ? StarColor.Yellow : StarColor.None,
				category,
			})
			.catch((error: unknown) => {
				// Ignore conflict errors (idempotent create)
				if (
					(error as { name?: string })?.name === "CreateFailedConflictError"
				) {
					return;
				}
				throw error;
			});

		await this.joinThreads(
			threadMessageService,
			messageId,
			accountId,
			accountConfigId,
			envelope,
			references,
			threadId,
		);
	}
}

/**
 * Translate the IMAP BODYSTRUCTURE for a single message into a list of
 * `BodyPartUpsertInput`s, ready to save with the message.
 * Returns an empty list when the server didn't return BODYSTRUCTURE
 * (some unusual messages, or older test fixtures).
 */
const buildBodyPartUpserts = (
	bodyStructure: ImapBodyStructure | undefined,
): BodyPartUpsertInput[] => {
	if (!bodyStructure) return [];
	return walkMimeStructure(bodyStructure).map((part) => ({
		partPath: part.partPath,
		parentPartPath: part.parentPartPath,
		mediaType: part.mediaType,
		mediaSubtype: part.mediaSubtype,
		transferEncoding: part.transferEncoding,
		sizeOctets: part.sizeOctets,
		isMultipart: part.isMultipart,
		parameters: part.parameters,
		...(part.contentId !== undefined ? { contentId: part.contentId } : {}),
		...(part.contentDescription !== undefined
			? { contentDescription: part.contentDescription }
			: {}),
		...(part.lineCount !== undefined ? { lineCount: part.lineCount } : {}),
		...(part.md5Hash !== undefined ? { md5Hash: part.md5Hash } : {}),
		...(part.disposition !== undefined
			? { disposition: part.disposition }
			: {}),
		...(part.dispositionFilename !== undefined
			? { dispositionFilename: part.dispositionFilename }
			: {}),
		...(part.language !== undefined ? { language: part.language } : {}),
		...(part.location !== undefined ? { location: part.location } : {}),
		...(part.multipartSubtype !== undefined
			? { multipartSubtype: part.multipartSubtype }
			: {}),
	}));
};
