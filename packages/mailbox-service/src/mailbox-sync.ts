/**
 * Mailbox synchronization service
 *
 * Orchestrates syncing mailbox data from IMAP server to the data backend.
 */

import type {
	CreateMailboxInput,
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	IMessageRepository,
	MailboxItem,
} from "@remit/data-ports";
import {
	type MailboxSpecialUse,
	MailboxSyncStatus,
	NamespaceType,
} from "@remit/domain-enums";
import pMap from "p-map";
import { isNoSelect, parseImapAttributes } from "./attribute-mapper.js";
import { isCursorRebuildNeeded } from "./mailbox-cursor.js";
import {
	isFolderMutationInFlight,
	isMailboxMutationInFlight,
} from "./mailbox-presence.js";
import {
	listedPath,
	type RenamedFolder,
	rowsOfRename,
	settleRename,
} from "./mailbox-rename-settle.js";
import { CUT_OFF, isFolderUnlistedUpstream } from "./mailbox-upstream.js";
import { hasMailOnTheWay } from "./placement-settled.js";
import { parseChangeCursor, parseModseq } from "./sync-watermarks.js";
import type {
	FlatMailboxInfo,
	IImapConnection,
	ImapNamespaces,
	ImapStatusReply,
	MailboxSyncResult,
} from "./types.js";

// Type for namespace type values
type NamespaceTypeValue = (typeof NamespaceType)[keyof typeof NamespaceType];
type MailboxSpecialUseValue =
	(typeof MailboxSpecialUse)[keyof typeof MailboxSpecialUse];

/**
 * Compare two unordered special-use lists/sets for equality. Treats `undefined`
 * and an empty array as equivalent (a mailbox with no flags).
 */
const areSpecialUseSetsEqual = (
	a: readonly MailboxSpecialUseValue[] | undefined,
	b: readonly MailboxSpecialUseValue[] | undefined,
): boolean => {
	const aArr = a ?? [];
	const bArr = b ?? [];
	if (aArr.length !== bArr.length) return false;
	const aSet = new Set<string>(aArr);
	for (const value of bArr) {
		if (!aSet.has(value)) return false;
	}
	return true;
};

/** Whether message sync has read all that this folder held when it last read it. */
export const isReadToTheEnd = ({
	cursorState,
	lastMessageSyncAt,
	initialSyncCompletedAt = 0,
}: Pick<
	MailboxItem,
	"cursorState" | "lastMessageSyncAt" | "initialSyncCompletedAt"
>): boolean =>
	initialSyncCompletedAt > 0 &&
	initialSyncCompletedAt >= lastMessageSyncAt &&
	!isCursorRebuildNeeded(cursorState);

/**
 * Whether the server holds something message sync has not applied to this row.
 *
 * `uidNext` and `highestModseq` on the row are message sync's own cursors, so a
 * round that failed, or that held a message back, leaves them behind and the
 * folder stays due. A server without mod-sequences answers 0, and there message
 * sync only ever finds new UIDs, which `uidNext` names.
 */
const isBehindServer = (
	mailbox: MailboxItem,
	status: ImapStatusReply,
): boolean =>
	!isReadToTheEnd(mailbox) ||
	mailbox.uidNext !== status.uidNext ||
	parseChangeCursor(mailbox.highestModseq).modseq <
		parseModseq(status.highestModseq);

/**
 * Account info needed for mailbox sync
 */
export interface SyncAccountInfo {
	accountId: string;
}

/**
 * Logger interface for MailboxSyncService.
 *
 * `info` is reserved here for the three mailbox lifecycle events — created,
 * updated, deleted — and is the argued exception to `plugins/no-logger-info.grit`
 * that the rest of this repo writes as a suppression. (The plugin matches the
 * bare `logger` identifier, so it does not see an injected logger; the reasoning
 * is written out instead of being silently absent.) A folder disappearing from
 * someone's mail is destructive and irreversible from this service's side, and
 * the only record that this process did it is the line it writes. That must not
 * sit below the default threshold.
 *
 * Everything else this service has to say — a special-use flag it synced, a
 * duplicate folder it skipped — is a routine trace and goes to `debug`.
 */
export interface MailboxSyncLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	debug(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

type MailOnTheWay = Pick<
	IMessageRepository,
	"hasPlacementOnTheWay" | "listWaitingCopies" | "listAllByMailbox"
>;

/**
 * Service for synchronizing mailbox metadata between IMAP and the data backend.
 */
export class MailboxSyncService {
	private mailboxService: IMailboxRepository;
	private specialUseService: IMailboxSpecialUseRepository;
	private messageService: MailOnTheWay;
	private log: MailboxSyncLogger;

	// Required, with no no-op default: the lines below are the only record that a
	// mailbox was created or destroyed, and a default would let the next call site
	// lose them with no error and no failing test.
	constructor(
		mailboxService: IMailboxRepository,
		specialUseService: IMailboxSpecialUseRepository,
		messageService: MailOnTheWay,
		logger: MailboxSyncLogger,
	) {
		this.mailboxService = mailboxService;
		this.specialUseService = specialUseService;
		this.messageService = messageService;
		this.log = logger;
	}

	/**
	 * Sync all mailboxes for an account from IMAP server
	 *
	 * @param account - Account info including accountId
	 * @param connection - Active IMAP connection
	 * @param repairMailboxIds - Folders that need message sync whatever STATUS says
	 * @param stopWhenRemoved - Throws once the person has removed the account. Asked
	 *   before each new folder is stored, because its clean-up may be over by then.
	 * @param beforeRemoval - Runs before the row of a folder goes that the server no
	 *   longer has, or only keeps for its subfolders. While the row is there, it
	 *   leads to the mail that waits in it.
	 * @param afterRename - Runs as soon as the rows of a rename that had already
	 *   happened on the server have their new path, so it runs also when a later
	 *   step fails the round
	 * @param changesEndedBefore - No job is left for a rename or a delete that was
	 *   recorded before this moment
	 */
	syncMailboxes = async (
		account: SyncAccountInfo,
		connection: IImapConnection,
		repairMailboxIds: ReadonlySet<string>,
		stopWhenRemoved: () => Promise<void>,
		beforeRemoval: (mailbox: MailboxItem) => Promise<void>,
		afterRename: (renamed: RenamedFolder) => Promise<void>,
		changesEndedBefore: number,
	): Promise<MailboxSyncResult> => {
		const result: MailboxSyncResult = {
			created: 0,
			updated: 0,
			deleted: 0,
			unsyncedMailboxIds: [],
		};

		// Get existing mailboxes from database
		const storedMailboxes = await this.getAllMailboxes(account.accountId);

		// Get namespaces and mailboxes from IMAP
		const namespaces = await connection.getNamespaces();
		const remoteMailboxes = await this.fetchAllMailboxes(
			connection,
			namespaces,
		);

		const settledIds = await this.settleRecordedChanges(
			account.accountId,
			storedMailboxes,
			remoteMailboxes,
			connection,
			afterRename,
			changesEndedBefore,
		);
		// Only those are read again. A folder that arrived since the LIST above
		// would look like one the server doesn't have.
		const existingMailboxes = [
			...storedMailboxes.filter(({ mailboxId }) => !settledIds.has(mailboxId)),
			...(await this.mailboxService.get(account.accountId, [...settledIds])),
		];
		const existingByPath = new Map(
			existingMailboxes.map((m) => [m.fullPath, m]),
		);
		// The paths a rename is on its way to (D14). Under D2 `fullPath` stays the
		// path the server held when the intent was recorded, so between the server
		// executing RENAME and the settle, LIST returns a path no row is keyed to
		// — and the insert branch below has no state guard at all. Without this it
		// inserts a second row under a fresh mailboxId and initial-syncs the
		// folder's mail into it, leaving the original as a permanent phantom still
		// holding that folder's messages, filters and role appointments. No unique
		// index on (accountId, fullPath) exists to catch it; #386 adds one.
		//
		// `pending` only. A failed rename keeps its target so the UI can name what
		// it was aiming at (T6), and nothing clears it until the user retries or
		// dismisses — so honouring a `failed` row's claim would let one stuck
		// folder block the sweep from ever discovering a real folder another
		// client later creates at that path.
		const claimedByPendingRename = new Set(
			existingMailboxes.flatMap((m) =>
				m.syncStatus === MailboxSyncStatus.pending &&
				m.pendingPath !== undefined
					? [m.pendingPath]
					: [],
			),
		);

		// Track which paths we've seen from remote
		const seenPaths = new Set<string>();

		// A listed folder that is gone by the time of its STATUS makes the list out
		// of date, so the next round's list decides which rows go. INBOX can't be
		// deleted: a server without it is failing.
		let isListOutdated = false;
		const leftSinceList = (error: unknown, path: string): boolean => {
			if (path.toUpperCase() === "INBOX") return false;
			if (!isFolderUnlistedUpstream(error)) return false;
			isListOutdated = true;
			return true;
		};

		// Process each remote mailbox (concurrency 3 for IMAP pipelining)
		await pMap(
			remoteMailboxes,
			async (mailboxInfo) => {
				// Skip non-selectable mailboxes (container folders that can't hold messages)
				if (isNoSelect(mailboxInfo.attributes)) {
					// Mark as seen so we don't try to delete again in cleanup loop
					seenPaths.add(mailboxInfo.fullPath);
					// If this mailbox exists in DB, delete it
					const existing = existingByPath.get(mailboxInfo.fullPath);
					// A folder mid-create can transiently LIST as `\Noselect`, and
					// deleting the row then races the create exactly as #290
					// documented. The state check goes before the delete, through the
					// same predicate the rest of the sweep asks.
					if (existing && !isFolderMutationInFlight(existing)) {
						await beforeRemoval(existing);
						await this.mailboxService.deleteOnceEmpty(existing);
						this.log.info(
							{
								mailboxId: existing.mailboxId,
								fullPath: existing.fullPath,
								reason: "non-selectable",
							},
							"Deleted mailbox",
						);
						result.deleted++;
					}
					return;
				}

				// Every selectable folder is real, even beside a flagged role candidate.
				seenPaths.add(mailboxInfo.fullPath);
				const existing = existingByPath.get(mailboxInfo.fullPath);

				if (existing) {
					// A folder at either end of its lifecycle is left alone: the worker
					// that establishes or removes it writes its own identity back, and
					// reading its status meanwhile is work whose only possible outcome is
					// a failure that fails this whole account's fan-out with it.
					if (isFolderMutationInFlight(existing)) {
						return;
					}
					// The folder set can change under this sweep. A delete, here or in
					// another mail program, that lands between the LIST above and this
					// mailbox's STATUS fails on the server or on the row, and that would
					// abort the enumeration of every other folder and the SYNC_MESSAGES
					// fan-out behind it — on a per-account FIFO queue, for the whole
					// visibility window (issue #339). One folder leaving is not a failed
					// account sync. Anything else still propagates.
					const swept = await this.updateMailbox(
						account.accountId,
						existing,
						mailboxInfo,
						connection,
						repairMailboxIds.has(existing.mailboxId),
					).catch(async (error: unknown) => {
						if (leftSinceList(error, existing.fullPath)) {
							return { updated: false, unsynced: false };
						}
						// The read only classifies the failure in hand; one that cannot
						// answer must not replace it.
						const gone = await isMailboxMutationInFlight(
							this.mailboxService,
							account.accountId,
							existing.mailboxId,
						).catch(() => false);
						if (gone) return { updated: false, unsynced: false };
						throw error;
					});
					if (swept.updated) result.updated++;
					if (swept.unsynced) {
						result.unsyncedMailboxIds.push(existing.mailboxId);
					}
				} else if (!claimedByPendingRename.has(mailboxInfo.fullPath)) {
					const created = await this.createMailbox(
						account.accountId,
						mailboxInfo,
						namespaces,
						connection,
						stopWhenRemoved,
					).catch((error: unknown) => {
						if (leftSinceList(error, mailboxInfo.fullPath)) return null;
						throw error;
					});
					if (created) {
						result.created++;
						result.unsyncedMailboxIds.push(created.mailboxId);
					}
				}
			},
			{ concurrency: 3 },
		);

		if (isListOutdated) return result;

		// Some servers answer to a folder's old name when only its capitals changed.
		const listed = new Set([...seenPaths].map((path) => path.toLowerCase()));

		// Handle deleted mailboxes (exist in DB but not on server)
		for (const existing of existingMailboxes) {
			if (seenPaths.has(existing.fullPath)) continue;
			// A row with a mutation in flight is a folder whose absence from the
			// LIST is expected, not a server-side deletion. Deleting it races the
			// worker: the row vanishes, then MAILBOX_CREATE fails with NotFoundError
			// trying to mark it synced, and — sharing this account's mailboxes FIFO
			// group — that un-acked failure stalls every later mailbox sync for the
			// queue's whole visibility window (#290).
			//
			// `deleting` is here for a second reason. That window is exactly when a
			// delete has landed on the server and the worker has not written back,
			// so hard-deleting the row removes it under the client holding its id —
			// the "Mailbox not found: <old id>" of #333 — and removes it without the
			// folder's mail, which is the worker's job (D8). Leave both to the flow
			// that owns them.
			if (isFolderMutationInFlight(existing)) continue;
			// A server can leave a folder out of its list for a moment.
			if (
				!listed.has(existing.fullPath.toLowerCase()) &&
				(await this.isOnServer(connection, existing.fullPath))
			) {
				continue;
			}
			await beforeRemoval(existing);
			await this.mailboxService.deleteOnceEmpty(existing);
			this.log.info(
				{
					mailboxId: existing.mailboxId,
					fullPath: existing.fullPath,
					reason: "not-on-server",
				},
				"Deleted mailbox",
			);
			result.deleted++;
		}

		return result;
	};

	/** Whether the server has the folder. Any answer but a clear "no" fails the round or keeps the row. */
	private isOnServer = (
		connection: IImapConnection,
		path: string,
	): Promise<boolean> =>
		connection.readMailboxStatus(path).then(
			() => true,
			(error: unknown) => {
				if (isFolderUnlistedUpstream(error)) return false;
				throw error;
			},
		);

	/**
	 * Get all mailboxes for an account, handling pagination
	 */
	private getAllMailboxes = async (
		accountId: string,
	): Promise<MailboxItem[]> => {
		const allMailboxes: MailboxItem[] = [];
		let continuationToken: string | undefined;

		do {
			const result = await this.mailboxService.listByAccount(accountId, {
				continuationToken,
			});
			allMailboxes.push(...result.items);
			continuationToken = result.continuationToken;
		} while (continuationToken);

		return allMailboxes;
	};

	/**
	 * Bring the renames and deletes that are still on the rows in line with the
	 * server, before the sweep reads those rows as folders.
	 *
	 * A rename whose folder is gone from its old path and stands at the new one has
	 * happened, whatever its row says: the row follows, so its mail and all that
	 * is bound to it stay (D14). A waiting delete whose folder is gone has happened
	 * too, and takes the folder's rows along (D8). Any other change that no job is
	 * left for ends here as failed (D7). A delete that failed is over: the folder is
	 * one like any other again, also when it is gone later. So does a delete of a
	 * folder that mail is still on its way into or out of: our own delete leaves
	 * such a folder alone, so another program took it.
	 *
	 * @returns The ids of the rows it wrote
	 */
	private settleRecordedChanges = async (
		accountId: string,
		stored: readonly MailboxItem[],
		remote: readonly FlatMailboxInfo[],
		connection: IImapConnection,
		afterRename: (renamed: RenamedFolder) => Promise<void>,
		changesEndedBefore: number,
	): Promise<ReadonlySet<string>> => {
		const listed = new Set(remote.map(({ fullPath }) => fullPath));
		const folders = new Set(
			remote
				.filter(({ attributes }) => !isNoSelect(attributes))
				.map(({ fullPath }) => fullPath),
		);
		const done = new Set<string>();

		// A parent before its children, so a branch settles as the one rename it is.
		const renames = stored
			.filter(({ pendingPath }) => pendingPath !== undefined)
			.sort((a, b) => a.fullPath.length - b.fullPath.length);
		for (const row of renames) {
			const { mailboxId, fullPath, pendingPath, hierarchyDelimiter } = row;
			if (pendingPath === undefined || done.has(mailboxId)) continue;
			const landed = listedPath(folders, row, pendingPath);
			if (landed === undefined || listed.has(fullPath)) continue;
			// Some servers answer to a folder's old name when only its capitals changed.
			if (
				landed.toLowerCase() !== fullPath.toLowerCase() &&
				(await this.isOnServer(connection, fullPath))
			) {
				continue;
			}
			const recorded = await rowsOfRename(
				this.mailboxService,
				accountId,
				{ oldPath: fullPath, newPath: pendingPath },
				hierarchyDelimiter,
				[MailboxSyncStatus.pending, MailboxSyncStatus.failed],
			);
			// A subfolder that the server still lists at its old path did not move.
			const branch = recorded.filter((moved) => !listed.has(moved.fullPath));
			// Two paths prove no identity (D10), so message sync compares every mail with
			// its row before the numbers count again.
			for (const { mailboxId, uidValidity } of branch) {
				await this.mailboxService.markCursorInvalid(
					accountId,
					mailboxId,
					uidValidity,
				);
			}
			const settled = await settleRename(
				this.mailboxService,
				this.log,
				branch,
				pendingPath,
				landed,
				hierarchyDelimiter,
			);
			for (const { mailboxId } of [row, ...branch]) done.add(mailboxId);
			if (settled.some((moved) => moved.mailboxId === mailboxId)) {
				await afterRename({
					mailboxId,
					oldPath: fullPath,
					newPath: landed,
					delimiter: hierarchyDelimiter,
				});
			}
		}

		for (const row of stored) {
			const { mailboxId, fullPath, pendingPath, syncStatus, updatedAt } = row;
			if (done.has(mailboxId)) continue;
			const isDelete = syncStatus === MailboxSyncStatus.deleting;
			const isRename =
				syncStatus === MailboxSyncStatus.pending && pendingPath !== undefined;
			if (!isDelete && !isRename) continue;
			if (updatedAt >= changesEndedBefore) continue;
			// A name that is still listed and can't be opened is a deleted folder (D9).
			const isDeleted =
				isDelete &&
				!folders.has(fullPath) &&
				(listed.has(fullPath) ||
					!(await this.isOnServer(connection, fullPath))) &&
				!(await hasMailOnTheWay(this.messageService, accountId, mailboxId));
			if (isDeleted) {
				await this.mailboxService.deleteMailboxWithMail(
					accountId,
					mailboxId,
					[],
				);
			} else {
				await this.mailboxService.transition(accountId, mailboxId, {
					from: [syncStatus],
					wherePendingPath: pendingPath ?? null,
					recordedBy: updatedAt,
					to: MailboxSyncStatus.failed,
					set: { syncFailureReason: CUT_OFF },
				});
			}
			done.add(mailboxId);
			this.log.info(
				{
					accountId,
					mailboxId,
					intent: isDelete ? "delete" : "rename",
					from: syncStatus,
					outcome: isDeleted ? "settled" : "refused",
				},
				"Ended a recorded folder change",
			);
		}

		return done;
	};

	/**
	 * Fetch all mailboxes from IMAP server across all namespaces.
	 * Uses listMailboxes() to preserve original paths from the server.
	 */
	private fetchAllMailboxes = async (
		connection: IImapConnection,
		namespaces: ImapNamespaces,
	): Promise<
		Array<
			FlatMailboxInfo & {
				namespaceType: NamespaceTypeValue;
				namespacePrefix: string;
			}
		>
	> => {
		// Flatten all namespaces with their types
		const allNamespaces = [
			...namespaces.personal.map((ns) => ({
				type: NamespaceType.Personal as NamespaceTypeValue,
				prefix: ns.prefix || "",
			})),
			...namespaces.other.map((ns) => ({
				type: NamespaceType.OtherUsers as NamespaceTypeValue,
				prefix: ns.prefix || "",
			})),
			...namespaces.shared.map((ns) => ({
				type: NamespaceType.Shared as NamespaceTypeValue,
				prefix: ns.prefix || "",
			})),
		];

		// Fetch mailboxes for each namespace and flatten
		const nestedResults = await Promise.all(
			allNamespaces.map(async ({ type, prefix }) => {
				const mailboxes = await connection.listMailboxes(prefix);
				return mailboxes.map((mailbox) => ({
					...mailbox,
					namespaceType: type,
					namespacePrefix: prefix,
				}));
			}),
		);
		const results = nestedResults.flat();

		// INBOX is implicit in IMAP and may not be returned by LIST commands
		const hasInbox = results.some((m) => m.fullPath.toUpperCase() === "INBOX");
		if (!hasInbox) {
			const nsDelimiter = namespaces.personal[0]?.delimiter;
			const delimiter = typeof nsDelimiter === "string" ? nsDelimiter : "/";
			results.unshift({
				fullPath: "INBOX",
				name: "INBOX",
				delimiter,
				attributes: [],
				parentPath: null,
				namespaceType: NamespaceType.Personal,
				namespacePrefix: "",
			});
		}

		return results;
	};

	/**
	 * Create a new mailbox in the database
	 */
	private createMailbox = async (
		accountId: string,
		mailboxInfo: FlatMailboxInfo & {
			namespaceType: NamespaceTypeValue;
			namespacePrefix: string;
		},
		_namespaces: ImapNamespaces,
		connection: IImapConnection,
		stopWhenRemoved: () => Promise<void>,
	): Promise<MailboxItem | null> => {
		// Fetch mailbox status using STATUS command (doesn't require SELECT/EXAMINE)
		// This gets us message counts including unseen without opening the mailbox
		const read = await connection.readMailboxStatus(mailboxInfo.fullPath);
		// A folder refused on first sight has no UIDVALIDITY to store, so it
		// gets no row until a STATUS answers.
		if (read.outcome === "Refused") {
			this.log.debug(
				{ accountId, fullPath: mailboxInfo.fullPath },
				"Skipped a new folder whose STATUS the server refused",
			);
			return null;
		}
		const { status } = read;

		// Parse special-use attributes (RFC 6154) up front so the row stores a
		// denormalized copy. Frontends list mailboxes by account; threading a join
		// through MailboxSpecialUseEntry per row would be O(N) extra round-trips.
		const parsed = parseImapAttributes(mailboxInfo.attributes);

		const input: CreateMailboxInput = {
			accountId,
			namespaceType: mailboxInfo.namespaceType,
			namespacePrefix: mailboxInfo.namespacePrefix,
			hierarchyDelimiter: mailboxInfo.delimiter,
			fullPath: mailboxInfo.fullPath,
			uidValidity: status.uidValidity,
			// The message-sync cursors, not a status projection: they record how
			// far THIS mailbox's messages have been applied, and nothing has
			// been. Seeding it from the server's current HIGHESTMODSEQ would
			// declare an unsynced folder already caught up and skip every
			// message in it. Message sync seeds it once it has enumerated the
			// folder.
			uidNext: 1,
			highestModseq: "0",
			messageCount: status.messages,
			unseenCount: status.unseen,
			// Message sync counts these, with the folder open.
			deletedCount: 0,
			totalSize: 0,
			lastSyncUid: 0,
			highWaterMarkUid: 0,
			lastMessageSyncAt: 0,
			specialUse: parsed.specialUse.length > 0 ? parsed.specialUse : undefined,
			// A folder the server just told us about is confirmed. The column
			// defaults to this, so the row is right either way; the field is total
			// now (D1) and the insert says what it means.
			syncStatus: MailboxSyncStatus.synced,
			statusRefused: false,
			// parentMailboxId would need to be resolved from parentPath
		};

		await stopWhenRemoved();
		const created = await this.mailboxService.create(input);
		if (created.outcome === "PathTaken") {
			this.log.error(
				{ accountId, fullPath: mailboxInfo.fullPath },
				"Sweep found no row for a folder path the account already holds",
			);
			return null;
		}
		const { mailbox } = created;

		// Keep the MailboxSpecialUseEntry table in sync — every backend and worker
		// special-folder lookup reads it through MailboxSpecialUseRepo. Denormalized
		// copy on Mailbox is the read-side optimization, the entries remain the
		// authoritative join source for cross-mailbox lookups.
		if (parsed.specialUse.length > 0) {
			await this.specialUseService.createMany(
				mailbox.mailboxId,
				parsed.specialUse,
			);
			this.log.info(
				{
					mailboxId: mailbox.mailboxId,
					fullPath: mailboxInfo.fullPath,
					specialUse: parsed.specialUse,
				},
				"Created mailbox",
			);
		} else {
			this.log.info(
				{ mailboxId: mailbox.mailboxId, fullPath: mailboxInfo.fullPath },
				"Created mailbox",
			);
		}

		return mailbox;
	};

	/**
	 * Bring an existing row in line with the server's STATUS. A STATUS with
	 * nothing new confirms the stored count and stamps the folder as synced, which
	 * is what the web client's empty-folder delete waits for.
	 */
	private updateMailbox = async (
		accountId: string,
		existing: MailboxItem,
		mailboxInfo: FlatMailboxInfo,
		connection: IImapConnection,
		needsRepair: boolean,
	): Promise<{ updated: boolean; unsynced: boolean }> => {
		// Fetch mailbox status using STATUS command (doesn't require SELECT/EXAMINE)
		const askedAt = Date.now();
		const read = await connection.readMailboxStatus(mailboxInfo.fullPath);
		if (read.outcome === "Refused") {
			if (existing.statusRefused) return { updated: false, unsynced: false };
			this.log.info(
				{
					mailboxId: existing.mailboxId,
					fullPath: mailboxInfo.fullPath,
					changes: ["statusRefused: false -> true"],
				},
				"Updating mailbox",
			);
			await this.mailboxService.update(accountId, existing.mailboxId, {
				statusRefused: true,
			});
			return { updated: true, unsynced: false };
		}
		const { status } = read;

		const parsed = parseImapAttributes(mailboxInfo.attributes);
		const specialUseChanged = !areSpecialUseSetsEqual(
			existing.specialUse,
			parsed.specialUse,
		);

		// UIDVALIDITY detection (#1272): when the server's value disagrees with the
		// stored one, the axis changed. Trip the cursor here so the
		// message-sync/flag-push/move/body-fetch paths pause outbound IMAP until
		// the rebuild resolves it and stores the new value. The row was read at the
		// start of the sweep, so a rebuild that finished since then stands.
		const uidValidityChanged = existing.uidValidity !== status.uidValidity;
		if (uidValidityChanged && !isCursorRebuildNeeded(existing.cursorState)) {
			await this.mailboxService.markCursorInvalid(
				accountId,
				existing.mailboxId,
				existing.uidValidity,
			);
		}

		// Check if anything actually changed
		const hasChanges =
			existing.uidValidity !== status.uidValidity ||
			existing.messageCount !== status.messages ||
			existing.unseenCount !== status.unseen ||
			existing.statusRefused ||
			specialUseChanged;
		const unsynced =
			hasChanges || needsRepair || isBehindServer(existing, status);

		if (!unsynced) {
			await this.mailboxService.stampUnchanged(existing, askedAt);
		}

		// Sync special-use attributes (handles migration of existing mailboxes)
		await this.syncSpecialUseAttributes(existing.mailboxId, mailboxInfo);

		if (!hasChanges) return { updated: false, unsynced };

		// Debug: log what changed
		const changes: string[] = [];
		if (existing.uidValidity !== status.uidValidity)
			changes.push(
				`uidValidity: ${existing.uidValidity} -> ${status.uidValidity}`,
			);
		if (existing.messageCount !== status.messages)
			changes.push(
				`messageCount: ${existing.messageCount} -> ${status.messages}`,
			);
		if (existing.unseenCount !== status.unseen)
			changes.push(`unseenCount: ${existing.unseenCount} -> ${status.unseen}`);
		if (existing.statusRefused) changes.push("statusRefused: true -> false");
		if (specialUseChanged)
			changes.push(
				`specialUse: [${(existing.specialUse ?? []).join(",")}] -> [${parsed.specialUse.join(",")}]`,
			);

		this.log.info(
			{
				mailboxId: existing.mailboxId,
				fullPath: mailboxInfo.fullPath,
				changes,
			},
			"Updating mailbox",
		);

		// Update mailbox with fresh status. ElectroDB rejects empty sets, so we
		// pass undefined when no flags are present rather than [].
		await this.mailboxService.update(accountId, existing.mailboxId, {
			hierarchyDelimiter: mailboxInfo.delimiter,
			// Only a folder that was never identified (0) gets its value here. The
			// rebuild stores any other new one.
			uidValidity: existing.uidValidity === 0 ? status.uidValidity : undefined,
			// `uidNext` and `highestModseq` are deliberately absent: they are
			// message sync's cursors over this mailbox's own applied changes, and
			// overwriting them with the server's current values here would step
			// them over every change message sync had not yet applied.
			// `deletedCount` is absent too: only message sync counts it.
			messageCount: status.messages,
			unseenCount: status.unseen,
			specialUse: parsed.specialUse.length > 0 ? parsed.specialUse : undefined,
			statusRefused: false,
		});
		return { updated: true, unsynced: true };
	};

	/**
	 * Sync special-use attributes for a mailbox.
	 * Creates entries if they don't exist, updates if changed.
	 */
	private syncSpecialUseAttributes = async (
		mailboxId: string,
		mailboxInfo: FlatMailboxInfo,
	): Promise<void> => {
		const parsed = parseImapAttributes(mailboxInfo.attributes);
		const existingEntries =
			await this.specialUseService.listByMailboxId(mailboxId);

		const existingSpecialUses = new Set(
			existingEntries.map((e) => e.specialUse),
		);
		const newSpecialUses = new Set(parsed.specialUse);

		// Check if sets are equal
		const areEqual =
			existingSpecialUses.size === newSpecialUses.size &&
			[...existingSpecialUses].every((use) => newSpecialUses.has(use));

		if (areEqual) return;

		// Delete and recreate (simpler than diff)
		if (existingEntries.length > 0) {
			await this.specialUseService.deleteByMailboxId(mailboxId);
		}

		if (parsed.specialUse.length > 0) {
			await this.specialUseService.createMany(mailboxId, parsed.specialUse);
			this.log.debug(
				{ fullPath: mailboxInfo.fullPath, specialUse: parsed.specialUse },
				"Synced special-use",
			);
		}
	};
}
