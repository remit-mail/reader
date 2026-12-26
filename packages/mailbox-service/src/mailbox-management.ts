import type {
	IMailboxRepository,
	IMessageRepository,
	MailboxItem,
} from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import { rebaseMailboxPath } from "@remit/data-ports/mailbox-name";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { isNoSelect } from "./attribute-mapper.js";
import { recordedByRename } from "./mailbox-intent.js";
import { isNotFoundError } from "./mailbox-presence.js";
import type { MailboxDeleteEvent } from "./mailbox-queue.js";
import {
	FolderCreateSettleError,
	FolderDeleteSettleError,
	FolderGoneUpstreamError,
	FolderRenameSettleError,
	isDestinationMissingUpstream,
	isMailboxRefusedUpstream,
	mayBeAbsentUpstream,
	upstreamFailureReason,
} from "./mailbox-upstream.js";
import { hasMailOnTheWay } from "./placement-settled.js";
import type { FlatMailboxInfo, IImapConnection } from "./types.js";

/** The folder a recorded delete names, and what the delete may do to its mail. */
export type FolderDelete = Pick<
	MailboxDeleteEvent,
	| "timestamp"
	| "path"
	| "uidValidity"
	| "requireEmpty"
	| "moveMailTo"
	| "confirmedCount"
>;

const OUTDATED =
	"This delete was held up and the folder still holds mail, so it was not deleted. Delete it again";

/**
 * Input for creating a mailbox
 */
export interface CreateMailboxInput {
	accountId: string;
	path: string;
	subscribe?: boolean;
}

/**
 * Input for renaming a mailbox
 */
export interface RenameMailboxInput {
	mailboxId: string;
	newPath: string;
}

/**
 * Input for deleting a mailbox
 */
export interface DeleteMailboxInput {
	mailboxId: string;
	force?: boolean;
}

/**
 * Result of syncing mailbox operation to IMAP
 */
export interface MailboxManagementSyncResult {
	success: boolean;
	error?: string;
	/**
	 * Where the folder ended up, on a rename the server confirmed. Absent when
	 * the recorded intent had already moved on, so no RENAME was issued —
	 * which is how a caller tells the two apart without a second read.
	 */
	renamed?: { oldPath: string; newPath: string; delimiter: string };
	existing?: { mailboxId: string; fullPath: string };
}

/**
 * Logger interface for MailboxManagementService
 */
export interface MailboxManagementLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: MailboxManagementLogger = {
	info: () => {},
	error: () => {},
};

/**
 * Parse a mailbox path to extract name and parent path
 */
export const parseMailboxPath = (
	path: string,
	delimiter = "/",
): { name: string; parent: string | null; depth: number } => {
	const parts = path.split(delimiter);
	return {
		name: parts[parts.length - 1],
		parent: parts.length > 1 ? parts.slice(0, -1).join(delimiter) : null,
		depth: parts.length,
	};
};

/**
 * Validate mailbox path for invalid characters and operations
 */
export const validateMailboxPath = (path: string): void => {
	if (!path || path.trim().length === 0) {
		throw new Error("Mailbox path cannot be empty");
	}

	// Check for double delimiters
	if (path.includes("//")) {
		throw new Error("Mailbox path cannot contain empty hierarchy levels");
	}

	// Check for leading/trailing delimiters
	if (path.startsWith("/") || path.endsWith("/")) {
		throw new Error(
			"Mailbox path cannot start or end with hierarchy delimiter",
		);
	}
};

/**
 * Validate that an operation can be performed on a mailbox path
 */
export const validateMailboxOperation = (
	operation: "delete" | "rename",
	path: string,
): void => {
	if (path.toUpperCase() !== "INBOX") return;
	// A RENAME of INBOX moves its mail to the new name and leaves an empty INBOX
	// behind — a bulk move wearing a rename's clothes, which strands the
	// account's inbox appointment and voids the row's UID cursor (D5). The API
	// refuses it; this is the backstop for anything that reaches the worker
	// another way.
	throw new Error(
		operation === "delete" ? "Cannot delete INBOX" : "Cannot rename INBOX",
	);
};

/**
 * Whether the server's own listing holds a path this code named.
 *
 * The requested string and the path the server keeps are not the same thing.
 * Under a namespace prefix a Dovecot INBOX namespace stores `Projects` as
 * `INBOX.Projects`, which is why the settle adopts the path ImapFlow resolved
 * rather than the one that was asked for (D2) — and a probe comparing the raw
 * request against the listing would read a folder that is plainly there as
 * absent. There is no resolved path to adopt on the failure path, so the
 * account's own prefix stands in for the normalization.
 */
const holdsPath = (
	onServer: ReadonlySet<string>,
	mailbox: Pick<MailboxItem, "namespacePrefix">,
	path: string,
): boolean => {
	if (onServer.has(path)) return true;
	const { namespacePrefix } = mailbox;
	if (namespacePrefix.length === 0) return false;
	if (path.startsWith(namespacePrefix)) return false;
	return onServer.has(`${namespacePrefix}${path}`);
};

/**
 * Service for managing mailbox operations (create, rename, delete).
 *
 * Implements an optimistic local-first pattern:
 * 1. Updates are applied locally first
 * 2. Changes are queued for IMAP sync via SQS
 * 3. Worker processes queue and syncs to IMAP server
 */
export class MailboxManagementService {
	private log: MailboxManagementLogger;

	constructor(
		private mailboxService: IMailboxRepository,
		private messageService: Pick<
			IMessageRepository,
			"hasPlacementOnTheWay" | "listWaitingCopies" | "listAllByMailbox"
		>,
		logger?: MailboxManagementLogger,
	) {
		this.log = logger ?? noopLogger;
	}

	/**
	 * Settle a create: `pending` with **no** recorded rename target, which is the
	 * state a create in flight is (D3, D10).
	 *
	 * The absence check is what the whole `wherePendingPath` predicate exists
	 * for. A create whose acknowledgement was lost, redelivered against a row a
	 * rename has since claimed, passes a `pending`-only guard; the CREATE
	 * collides, ImapFlow reports the collision as `{created: false}` rather than
	 * an error, and this write then strands the row `synced` with a rename
	 * target on it — the seventh combination — leaving the rename's own settle
	 * with nothing to match and the RENAME never running.
	 *
	 * A null means the row is gone or the intent moved on. The handlers'
	 * #289-class terminal guards classify the NotFoundError as the user having
	 * deleted the folder mid-sync.
	 */
	private settleCreate = async (
		accountId: string,
		mailboxId: string,
		confirmedPath?: string,
	): Promise<void> => {
		const settled = await this.mailboxService.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.pending],
			wherePendingPath: null,
			to: MailboxSyncStatus.synced,
			set: confirmedPath !== undefined ? { fullPath: confirmedPath } : {},
		});
		if (settled) return;
		// Either the row is gone, or a rename claimed it while this create was in
		// flight. Both resolve the job: the folder exists, and the rename is the
		// live intent.
		const current = await this.mailboxService
			.get(accountId, mailboxId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		if (!current) throw new NotFoundError(`Mailbox not found: ${mailboxId}`);
		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "create",
				from: current.syncStatus,
				outcome: "superseded",
			},
			"Folder create superseded",
		);
	};

	/**
	 * The rows one rename intent recorded, each with the path it settles to.
	 *
	 * The settle deliberately does not re-resolve the subtree (D15): membership
	 * changes between the intent and the settle — the sweep inserts a row,
	 * another client deletes a descendant — and an all-or-nothing settle then
	 * either throws, poisoning the account's FIFO group (#339), or resolves
	 * leaving every row `pending` forever with no route out, because `failed` is
	 * only reachable from a settle that ran.
	 *
	 * So the rows identify themselves, by the pair `recordedByRename` tests: a
	 * target at or under the rename's target is not on its own enough, because a
	 * second folder renamed under the same branch would be claimed by a rename
	 * that never touched it. A row that appeared afterwards carries no such pair
	 * and is not touched.
	 *
	 * `confirmedPath` re-prefixes each recorded target off the path the rename
	 * actually resolved to, so a normalization the requested string did not carry
	 * moves the whole branch rather than the folder alone.
	 *
	 * `delimiter` is the renamed folder's own, read from the row the caller
	 * already holds — deriving one from whatever the listing happens to contain
	 * strands every descendant when that row has gone.
	 *
	 * The renamed folder comes last, whatever the caller writes: the redelivery's
	 * guard reads that row and nothing else, so while it still carries the intent a
	 * run that stopped half-way is finished by the next one.
	 */
	private intentCarryingRows = async (
		accountId: string,
		oldPath: string,
		target: string,
		confirmed: string,
		delimiter: string,
	): Promise<{ row: MailboxItem; confirmedPath: string }[]> => {
		const pending = await this.mailboxService.findBySyncStatus(
			accountId,
			MailboxSyncStatus.pending,
		);
		const carrying: { row: MailboxItem; confirmedPath: string }[] = [];
		for (const row of pending) {
			if (!recordedByRename(row, oldPath, target, delimiter)) continue;
			const confirmedPath = rebaseMailboxPath(
				row.pendingPath as string,
				target,
				confirmed,
				delimiter,
			);
			if (confirmedPath === undefined) continue;
			carrying.push({ row, confirmedPath });
		}
		return [
			...carrying.filter(({ row }) => row.fullPath !== oldPath),
			...carrying.filter(({ row }) => row.fullPath === oldPath),
		];
	};

	/**
	 * Sync a CREATE operation to IMAP.
	 * Called by worker after dequeuing MAILBOX_CREATE event.
	 *
	 * @param accountId - Account that owns the mailbox (tenant scope)
	 * @param mailboxId - ID of the mailbox to create
	 * @param path - Path of the mailbox to create
	 * @param getConnection - Factory to get IMAP connection
	 * @param subscribe - Whether to subscribe after creation
	 */
	syncCreate = async (
		accountId: string,
		mailboxId: string,
		path: string,
		getConnection: () => Promise<IImapConnection>,
		subscribe?: boolean,
	): Promise<MailboxManagementSyncResult> => {
		const connection = await getConnection();

		// Read after the wait for the connection, because that is the long part:
		// the create can be given up, or its folder removed, while it waits.
		if (!(await this.createIntentStanding(accountId, mailboxId))) {
			return { success: true };
		}

		const result = await connection.createMailbox(path);

		// The server is free to materialize the requested path under a namespace
		// prefix — a Dovecot INBOX namespace turns "Notifications" into
		// "INBOX/Notifications". `mailboxCreate` reports the canonical path the
		// server assigned; adopt it as this row's identity so the next mailbox
		// reconcile matches it by fullPath and updates it in place, rather than
		// inserting a fresh row for the prefixed path and deleting this one — which
		// would strand every filter and placement that references this mailboxId.
		// Fall back to the requested path when the result carries no usable path,
		// so a thin result never blanks the row's fullPath to undefined.
		const serverPath =
			typeof result.path === "string" && result.path.length > 0
				? result.path
				: path;
		const confirmedPath = serverPath !== path ? serverPath : undefined;

		this.log.info(
			{ mailboxId, path, serverPath, created: result.created },
			"Created mailbox on IMAP server",
		);

		if (subscribe) {
			await connection.subscribeMailbox(serverPath);
			this.log.info({ mailboxId, path: serverPath }, "Subscribed to mailbox");
		}

		const holder =
			confirmedPath === undefined
				? null
				: await this.mailboxService.findByPath(accountId, confirmedPath);
		if (holder && holder.mailboxId !== mailboxId) {
			await this.mailboxService.deleteMailboxWithMail(accountId, mailboxId);
			this.log.info(
				{
					accountId,
					mailboxId,
					intent: "create",
					path,
					serverPath,
					existingMailboxId: holder.mailboxId,
					outcome: "already-exists",
				},
				"Folder already exists at the path the server resolved",
			);
			return {
				success: true,
				existing: { mailboxId: holder.mailboxId, fullPath: holder.fullPath },
			};
		}

		const unsettled = (error: unknown): never => {
			if (isNotFoundError(error)) throw error;
			throw new FolderCreateSettleError(mailboxId, error);
		};

		// Refresh mailbox list to get UIDVALIDITY and other attributes
		const mailboxes = await connection.listMailboxes();
		const mailboxInfo = mailboxes.find((m) => m.fullPath === serverPath);

		if (mailboxInfo) {
			// Open the mailbox to get UIDVALIDITY and other status info
			const status = await connection.openBox(serverPath, true);

			// Two writes where there was one, and the settle is deliberately the
			// second: counters are ordinary metadata and stay off the transition,
			// whose whole point is that its write-set is the state (D3). A crash in
			// between leaves the row `pending` with fresh counters, and the row not
			// yet settled is what keeps the queue message unacked — the redelivery
			// re-issues CREATE, the server answers ALREADYEXISTS, and #339's
			// classification settles it. Settling first would be the unsafe order.
			await this.mailboxService
				.update(accountId, mailboxId, {
					uidValidity: status.uidvalidity,
					messageCount: status.messages.total,
				})
				.then(() => this.settleCreate(accountId, mailboxId, confirmedPath))
				.catch(unsettled);

			await connection.closeBox();
		} else {
			// Mark as synced even if we couldn't get full info
			await this.settleCreate(accountId, mailboxId, confirmedPath).catch(
				unsettled,
			);
		}

		return { success: true };
	};

	/**
	 * Whether the folder still waits for its create (D10): `pending` with no
	 * recorded rename target, the predicate of the settling write.
	 */
	private createIntentStanding = async (
		accountId: string,
		mailboxId: string,
	): Promise<boolean> => {
		const row = await this.mailboxService
			.get(accountId, mailboxId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		if (
			row?.syncStatus === MailboxSyncStatus.pending &&
			row.pendingPath === undefined
		) {
			return true;
		}
		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "create",
				from: row?.syncStatus,
				outcome: row ? "superseded" : "already-settled",
			},
			"Skipping MAILBOX_CREATE: the recorded intent has moved on",
		);
		return false;
	};

	/**
	 * Sync a RENAME operation to IMAP and settle the rows that recorded it (T5).
	 * Called by worker after dequeuing MAILBOX_RENAME event.
	 *
	 * Guarded on the intent, not on the event (D10): the row must still be
	 * `pending` with this event's target recorded, or the rename resolves with no
	 * IMAP call at all. That is what stops a redelivered MAILBOX_RENAME re-issuing
	 * a RENAME from a path that has already moved.
	 *
	 * @param accountId - Account that owns the mailbox (tenant scope)
	 * @param mailboxId - ID of the mailbox to rename
	 * @param oldPath - Path the intent was recorded against
	 * @param newPath - Target the intent recorded
	 * @param getConnection - Factory to get IMAP connection
	 */
	syncRename = async (
		accountId: string,
		mailboxId: string,
		oldPath: string,
		newPath: string,
		getConnection: () => Promise<IImapConnection>,
	): Promise<MailboxManagementSyncResult> => {
		const standing = await this.renameIntentStanding(
			accountId,
			mailboxId,
			oldPath,
			newPath,
		);
		if (!standing) return { success: true };

		const connection = await getConnection();
		const delimiter = standing.hierarchyDelimiter;

		const confirmed = await this.issueRename(
			connection,
			standing,
			accountId,
			mailboxId,
			oldPath,
			newPath,
		);

		this.log.info(
			{ accountId, mailboxId, intent: "rename", oldPath, newPath, confirmed },
			"Renamed mailbox on IMAP server",
		);

		// The server has executed the rename. Nothing after this point may reach
		// the caller's failure path: `failRename` would mark the rows refused for
		// a rename that landed, and the folder would sit at `failed` offering a
		// retry of something already done. A settle that cannot finish is wrapped
		// so the caller can tell the two apart, and rethrown so SQS redelivers —
		// the rows are still `pending` with their targets, so the redelivery's
		// guard passes and the settle runs again.
		await this.settleRenameIntent(
			accountId,
			oldPath,
			newPath,
			confirmed,
			delimiter,
		).catch((error: unknown) => {
			throw new FolderRenameSettleError(mailboxId, confirmed, error);
		});

		return {
			success: true,
			renamed: { oldPath, newPath: confirmed, delimiter },
		};
	};

	/**
	 * Issue the RENAME and read back the path it resolved to.
	 *
	 * A `NONEXISTENT` here has three readings, and only one of them may destroy
	 * anything. Either another client deleted the folder; or this rename already
	 * landed and only its settle was lost, in which case the folder is alive at
	 * the target; or the server is saying something this code cannot classify.
	 * The listing separates the first two, and everything it cannot answer is a
	 * refused rename (T6) — a rename that failed costs the user a retry, while
	 * reading an unclear answer as a delete costs them the folder's mail.
	 *
	 * So the caller is told which of the two it is by the *kind* of error, never
	 * by re-reading the server's code: only `FolderGoneUpstreamError` removes a
	 * folder, and it is raised exactly where the listing held neither path.
	 */
	private issueRename = async (
		connection: IImapConnection,
		standing: MailboxItem,
		accountId: string,
		mailboxId: string,
		oldPath: string,
		newPath: string,
	): Promise<string> => {
		const result = await connection
			.renameMailbox(oldPath, newPath)
			.catch(async (error: unknown) => {
				if (!mayBeAbsentUpstream(error)) throw error;
				const listed = await connection
					.listMailboxes()
					.catch((): FlatMailboxInfo[] | undefined => undefined);
				// A listing that cannot be read answers nothing, so it decides
				// nothing: the rename is refused and the folder is left alone.
				if (!listed) throw error;

				const onServer = new Set(listed.map((mailbox) => mailbox.fullPath));
				if (holdsPath(onServer, standing, oldPath)) throw error;
				if (holdsPath(onServer, standing, newPath)) {
					this.log.info(
						{ accountId, mailboxId, intent: "rename", oldPath, newPath },
						"Source folder gone and the target is on the server: this rename already landed",
					);
					return undefined;
				}

				throw new FolderGoneUpstreamError(mailboxId, oldPath, error);
			});

		// ImapFlow's own normalization of the requested path — namespace prefix
		// applied, special names resolved, delimiter joined. IMAP's RENAME reply
		// carries no path, so this is not the server echoing a name back and it
		// cannot detect a server that stored a different one; adopting it is still
		// right, because it fixes the prefix and delimiter drift the requested
		// string carries (D2).
		return typeof result?.newPath === "string" && result.newPath.length > 0
			? result.newPath
			: newPath;
	};

	/**
	 * Whether the rename this event was enqueued for is still the folder's live
	 * intent. `pending` alone cannot answer it — that state covers a create in
	 * flight too — so the recorded target is half the predicate, and it is the
	 * same predicate the settling write carries, so the guard and the write
	 * cannot disagree between the read and the write.
	 */
	private renameIntentStanding = async (
		accountId: string,
		mailboxId: string,
		oldPath: string,
		newPath: string,
	): Promise<MailboxItem | undefined> => {
		const row = await this.mailboxService
			.get(accountId, mailboxId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		if (
			row &&
			row.syncStatus === MailboxSyncStatus.pending &&
			row.fullPath === oldPath &&
			row.pendingPath === newPath
		) {
			return row;
		}
		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "rename",
				from: row?.syncStatus,
				newPath,
				outcome: row ? "superseded" : "already-settled",
			},
			"Skipping MAILBOX_RENAME: the recorded intent has moved on",
		);
		return undefined;
	};

	/**
	 * T5, per row (D15): each intent-carrying row adopts its own confirmed path,
	 * drops the recorded target and settles `synced`, on its own conditional
	 * write. A row another client moved in between fails its predicate and is
	 * skipped rather than overwritten; a row that is gone is skipped for free.
	 *
	 * **The named folder is written last, and that ordering is load-bearing.**
	 * The redelivery's guard reads that row and nothing else, so it is the
	 * witness for the whole settle: while it still carries the intent, a
	 * redelivery re-enters and finishes whatever the last attempt left. Settling
	 * it first would ack a run that died part-way through its descendants, and
	 * those rows would stay `pending` forever — invisible to message sync, and
	 * with no route out, because an intent may only be recorded from `synced` or
	 * `failed`, so neither a retry nor a dismissal can reach them.
	 */
	private settleRenameIntent = async (
		accountId: string,
		oldPath: string,
		target: string,
		confirmed: string,
		delimiter: string,
	): Promise<void> => {
		const carrying = await this.intentCarryingRows(
			accountId,
			oldPath,
			target,
			confirmed,
			delimiter,
		);
		for (const { row, confirmedPath } of carrying) {
			const settled = await this.mailboxService.transition(
				accountId,
				row.mailboxId,
				{
					from: [MailboxSyncStatus.pending],
					wherePendingPath: row.pendingPath,
					to: MailboxSyncStatus.synced,
					set: { fullPath: confirmedPath },
				},
			);
			this.log.info(
				{
					accountId,
					mailboxId: row.mailboxId,
					intent: "rename",
					from: MailboxSyncStatus.pending,
					to: MailboxSyncStatus.synced,
					fullPath: confirmedPath,
					outcome: settled ? "settled" : "superseded",
				},
				"Settled renamed folder",
			);
		}
	};

	/**
	 * T6: the rename did not land, so every row that recorded it goes to
	 * `failed`, keeping its target so the client can name what the rename was
	 * aiming at and offer a retry. Nothing is restored — `fullPath` was never
	 * written, which is the whole point of recording the target instead (D2).
	 */
	failRename = async (
		accountId: string,
		mailboxId: string,
		oldPath: string,
		newPath: string,
		reason: string,
	): Promise<void> => {
		const root = await this.mailboxService
			.get(accountId, mailboxId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		if (!root) throw new NotFoundError(`Mailbox not found: ${mailboxId}`);

		const carrying = await this.intentCarryingRows(
			accountId,
			oldPath,
			newPath,
			newPath,
			root.hierarchyDelimiter,
		);
		// The row is there and no row carries the intent, so this failure has
		// nothing to record. The caller reads a NotFoundError as the user having
		// deleted the folder, so say what happened here instead.
		if (carrying.length === 0) {
			this.log.error(
				{
					accountId,
					mailboxId,
					intent: "rename",
					from: root.syncStatus,
					oldPath,
					newPath,
					outcome: "superseded",
				},
				"Refused rename recorded nothing: no row carries this intent",
			);
			return;
		}
		for (const { row } of carrying) {
			const failed = await this.mailboxService.transition(
				accountId,
				row.mailboxId,
				{
					from: [MailboxSyncStatus.pending],
					wherePendingPath: row.pendingPath,
					to: MailboxSyncStatus.failed,
					set: { syncFailureReason: reason },
				},
			);
			this.log.info(
				{
					accountId,
					mailboxId: row.mailboxId,
					intent: "rename",
					from: MailboxSyncStatus.pending,
					to: MailboxSyncStatus.failed,
					outcome: failed ? "refused" : "superseded",
				},
				"Recorded a refused rename",
			);
		}
	};

	/**
	 * The folder the rename was to move was found gone from the server, and
	 * the target was not there either, so it was deleted by another client
	 * mid-rename (D8). Every row that recorded this rename's intent — the
	 * root and each descendant — goes with its mail, the same walk `failRename`
	 * uses: deleting the root alone strands every descendant `pending` with
	 * nothing left to revisit it, which is the orphaning bug this closes.
	 */
	abandonRenameSubtree = async (
		accountId: string,
		mailboxId: string,
		oldPath: string,
		newPath: string,
	): Promise<void> => {
		const root = await this.mailboxService
			.get(accountId, mailboxId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		if (!root) {
			this.log.info(
				{ accountId, mailboxId, intent: "rename", outcome: "already-settled" },
				"Nothing to abandon: the folder row is already gone",
			);
			return;
		}

		const carrying = await this.intentCarryingRows(
			accountId,
			oldPath,
			newPath,
			newPath,
			root.hierarchyDelimiter,
		);
		// A removal that throws part-way abandons the rest into a redelivery, and
		// that is safe rather than merely tolerable: `deleteMailboxWithMail` is
		// idempotent — it returns without touching anything when the row is gone,
		// and resumes from whatever is left when it is not, because the mailbox
		// row is removed last. The rows still standing carry the intent, so the
		// next attempt resolves the same set and finishes it.
		for (const { row } of carrying) {
			await this.mailboxService.deleteMailboxWithMail(accountId, row.mailboxId);
			this.log.info(
				{
					accountId,
					mailboxId: row.mailboxId,
					intent: "rename",
					from: MailboxSyncStatus.pending,
					to: "deleted",
				},
				"Source mailbox not found, deleted local folder and its mail",
			);
		}
	};

	/**
	 * Sync a DELETE operation to IMAP.
	 * Called by worker after dequeuing MAILBOX_DELETE event.
	 *
	 * @param accountId - Account that owns the mailbox (tenant scope)
	 * @param mailboxId - ID of the mailbox to delete
	 * @param folder - The folder the delete was recorded for
	 * @param getConnection - Factory to get IMAP connection
	 */
	syncDelete = async (
		accountId: string,
		mailboxId: string,
		folder: FolderDelete,
		getConnection: () => Promise<IImapConnection>,
	): Promise<MailboxManagementSyncResult> => {
		const { path } = folder;
		const standing = await this.deleteIntentStanding(
			accountId,
			mailboxId,
			path,
		);
		if (!standing) return { success: true };

		// Before anything is moved, and before a listing is read: a server may
		// leave INBOX out of its listing, which must not read as gone.
		validateMailboxOperation("delete", path);

		const connection = await getConnection();

		// Any step can find the folder already gone: another client deleted it, or
		// this delete landed and only its settle was lost.
		const reasonKept = await this.issueDelete(
			connection,
			standing,
			folder,
		).catch(async (error: unknown) => {
			if (!mayBeAbsentUpstream(error)) throw error;
			// A listing that cannot be read confirms nothing.
			const isGone = await this.isGoneUpstream(
				connection,
				standing,
				path,
			).catch(() => false);
			if (!isGone) throw error;
			return undefined;
		});
		if (reasonKept !== undefined) {
			await this.failDelete(accountId, mailboxId, reasonKept);
			return { success: false, error: reasonKept };
		}

		this.log.info(
			{ accountId, mailboxId, intent: "delete", path },
			"The folder is gone from the IMAP server",
		);

		await this.settleDelete(accountId, mailboxId).catch((error: unknown) => {
			throw new FolderDeleteSettleError(mailboxId, error);
		});

		return { success: true };
	};

	/**
	 * Take the folder off the server, or say why it stays. An `undefined` answer
	 * means it is gone.
	 *
	 * DELETE takes a path, and whatever the folder there holds, including mail
	 * Remit never synced. So the last read before it settles both which folder
	 * that is and how much mail it holds.
	 */
	private issueDelete = async (
		connection: IImapConnection,
		standing: MailboxItem,
		folder: FolderDelete,
	): Promise<string | undefined> => {
		const { path, requireEmpty, moveMailTo, confirmedCount } = folder;
		// Waits, never reconciles (imap-mutations R2): a delete has no later step that
		// could repair it. Asked before the server counts, so mail that arrives in
		// between is in the count.
		const isWaiting = await hasMailOnTheWay(
			this.messageService,
			standing.accountId,
			standing.mailboxId,
		);
		let found = await this.findFolder(connection, standing, folder);
		if (found.outcome === "Present" && isWaiting) {
			return "Mail is still on its way into or out of this folder, so it was not deleted. Try again in a moment";
		}
		if (found.outcome === "Present" && found.messages > 0 && moveMailTo) {
			if (!(await this.isAwaitedDelete(standing, folder))) return OUTDATED;
			const moveFailure = await this.moveAllMail(
				connection,
				path,
				moveMailTo,
			).then(
				() => undefined,
				(error: unknown) => {
					const reason = `Moving the mail in “${path}” to “${moveMailTo}” failed: ${upstreamFailureReason(error)}`;
					if (
						isMailboxRefusedUpstream(error) ||
						isDestinationMissingUpstream(error)
					) {
						return reason;
					}
					throw new Error(reason, { cause: error });
				},
			);
			if (moveFailure !== undefined) return moveFailure;
			found = await this.findFolder(connection, standing, folder);
		}

		if (found.outcome === "Gone") return undefined;
		if (found.outcome === "Unknown") {
			return "The mail server did not say which folder this is, so it was not deleted";
		}
		const { messages } = found;
		const held = `${messages} ${messages === 1 ? "message" : "messages"}`;
		if (confirmedCount !== undefined && messages !== confirmedCount) {
			return `The folder holds ${held} on the mail server and not the ${confirmedCount} that were confirmed, so it was not deleted`;
		}
		if (confirmedCount === undefined && requireEmpty && messages > 0) {
			return `The folder still holds ${held} on the mail server, so it was not deleted`;
		}

		if (messages > 0 && !(await this.isAwaitedDelete(standing, folder))) {
			return OUTDATED;
		}

		await connection.deleteMailbox(path);
		return undefined;
	};

	/**
	 * Whether this is the delete the folder waits for, and not one from before it
	 * (D10). Read directly before mail leaves the folder, because the row can
	 * change while the delete runs.
	 */
	private isAwaitedDelete = async (
		{ accountId, mailboxId }: MailboxItem,
		{ path, timestamp }: FolderDelete,
	): Promise<boolean> => {
		const row = await this.deleteIntentStanding(accountId, mailboxId, path);
		return row?.updatedAt === timestamp;
	};

	/**
	 * Whether the path still names the folder the delete was recorded for.
	 * Another client can create a new one there between a DELETE that landed and
	 * the redelivery that finishes its settle, and only UIDVALIDITY tells the two
	 * apart. 0 is not a UIDVALIDITY: the folder was never identified.
	 */
	private findFolder = async (
		connection: IImapConnection,
		standing: MailboxItem,
		{ path, uidValidity }: FolderDelete,
	): Promise<
		| { outcome: "Present"; messages: number }
		| { outcome: "Gone" }
		| { outcome: "Unknown" }
	> => {
		const read = await connection.readFolderIdentity(path);
		if (read.outcome === "Refused") {
			const gone = await this.isGoneUpstream(connection, standing, path);
			return { outcome: gone ? "Gone" : "Unknown" };
		}
		if (read.outcome === "Incomplete" || uidValidity === 0) {
			return { outcome: "Unknown" };
		}
		if (read.uidValidity === uidValidity) {
			return { outcome: "Present", messages: read.messages };
		}
		this.log.info(
			{
				mailboxId: standing.mailboxId,
				intent: "delete",
				path,
				recorded: uidValidity,
				served: read.uidValidity,
			},
			"Another folder has taken the path, left it alone",
		);
		return { outcome: "Gone" };
	};

	/**
	 * Whether the server's own listing holds no folder at the path. This is the
	 * only evidence that removes a folder's local mail without a confirmed DELETE,
	 * so a listing that cannot be read throws. A `\Noselect` entry is the name a
	 * deleted folder with children leaves behind (D9), not the folder.
	 */
	private isGoneUpstream = async (
		connection: IImapConnection,
		standing: MailboxItem,
		path: string,
	): Promise<boolean> => {
		const listed = await connection.listMailboxes();
		const folders = listed.filter(({ attributes }) => !isNoSelect(attributes));
		return !holdsPath(
			new Set(folders.map(({ fullPath }) => fullPath)),
			standing,
			path,
		);
	};

	/**
	 * Move everything the server holds in the folder, including mail Remit never
	 * indexed. The rows Remit did index go with the folder in `settleDelete`;
	 * their messages now live in the destination, whose sync picks them up.
	 */
	private moveAllMail = async (
		connection: IImapConnection,
		path: string,
		destination: string,
	): Promise<void> => {
		await connection.openBox(path, false);
		await connection.moveAllMessages(destination);
		await connection.closeBox();
		this.log.info(
			{ path, destination, intent: "delete" },
			"Moved the folder's mail out before deleting it",
		);
	};

	/**
	 * Whether the delete this event was enqueued for is still the folder's live
	 * intent (D10). Anything else resolves the job with no IMAP call — never a
	 * throw, which would hold back every later job in the account's FIFO group
	 * (#339).
	 */
	private deleteIntentStanding = async (
		accountId: string,
		mailboxId: string,
		path: string,
	): Promise<MailboxItem | undefined> => {
		const row = await this.mailboxService
			.get(accountId, mailboxId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return undefined;
				throw error;
			});
		if (
			row?.syncStatus === MailboxSyncStatus.deleting &&
			row.fullPath === path
		) {
			return row;
		}
		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "delete",
				from: row?.syncStatus,
				outcome: row ? "superseded" : "already-settled",
			},
			"Skipping MAILBOX_DELETE: the recorded intent has moved on",
		);
		return undefined;
	};

	/**
	 * T8: the confirmed delete takes the folder's local mail with it (D8).
	 * Removing the row alone leaves every `message` and `thread_message` row
	 * keyed to a dead mailboxId — out of every reader.
	 *
	 * The removal is batched and the mailbox row goes last, so the row stays
	 * `deleting` throughout and an SQS redelivery re-enters the handler, passes
	 * the guard above, and resumes where it stopped.
	 */
	settleDelete = async (
		accountId: string,
		mailboxId: string,
	): Promise<void> => {
		await this.mailboxService.deleteMailboxWithMail(accountId, mailboxId);
		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "delete",
				from: MailboxSyncStatus.deleting,
				outcome: "settled",
			},
			"Removed folder and its mail",
		);
	};

	/**
	 * T9: the server refused the delete. Nothing is unwound — DELETE is
	 * all-or-nothing, so `fullPath` is still what the server holds, and no rename
	 * target is written, which is how the client tells a failed delete from a
	 * failed rename.
	 */
	failDelete = async (
		accountId: string,
		mailboxId: string,
		reason: string,
	): Promise<void> => {
		const failed = await this.mailboxService.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.deleting],
			to: MailboxSyncStatus.failed,
			set: { syncFailureReason: reason },
		});
		if (!failed) throw new NotFoundError(`Mailbox not found: ${mailboxId}`);
		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "delete",
				from: MailboxSyncStatus.deleting,
				to: MailboxSyncStatus.failed,
				outcome: "refused",
			},
			"Recorded a refused delete",
		);
	};
}
