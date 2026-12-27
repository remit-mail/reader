import { randomUUID } from "node:crypto";
import type {
	CreateMailboxInput,
	CreateMailboxResult,
	FifoQueueProducer,
	IMailboxRepository,
	MailboxItem,
	QueueProducer,
} from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import { MailboxSyncStatus } from "@remit/domain-enums";
import {
	INTENT_RECORDABLE_FROM,
	recordedByRename,
	refuseContestedIntent,
} from "./mailbox-intent.js";

/**
 * MAILBOX_CREATE event structure (matches remit-imap-worker/events.ts)
 */
export interface MailboxCreateEvent {
	type: "MAILBOX_CREATE";
	eventId: string;
	timestamp: number;
	accountId: string;
	mailboxId: string;
	path: string;
	subscribe?: boolean;
}

/**
 * MAILBOX_RENAME event structure (matches remit-imap-worker/events.ts)
 */
export interface MailboxRenameEvent {
	type: "MAILBOX_RENAME";
	eventId: string;
	timestamp: number;
	accountId: string;
	mailboxId: string;
	oldPath: string;
	newPath: string;
}

/**
 * MAILBOX_DELETE event structure (matches remit-imap-worker/events.ts)
 */
export interface MailboxDeleteEvent {
	type: "MAILBOX_DELETE";
	eventId: string;
	timestamp: number;
	accountId: string;
	mailboxId: string;
	path: string;
	/**
	 * UIDVALIDITY of the folder the person asked to delete, taken when the intent
	 * was recorded. The row's own value can move on to a folder recreated at the
	 * path, because a sync that started before the intent still writes it.
	 */
	uidValidity: number;
	/** Refuse the delete while the mail server still holds mail in the folder. */
	requireEmpty: boolean;
	/** Move everything the server holds in the folder here before the delete. */
	moveMailTo: string | null;
	/**
	 * How many messages the person agreed to erase with the folder. It takes the
	 * place of `requireEmpty`, which is set next to it so that a worker that does
	 * not know this field yet keeps the mail.
	 */
	confirmedCount?: number;
}

export type MailboxManagementEvent =
	| MailboxCreateEvent
	| MailboxRenameEvent
	| MailboxDeleteEvent;

/**
 * Logger interface
 */
export interface MailboxQueueLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: MailboxQueueLogger = {
	info: () => {},
	error: () => {},
};

export type EnqueueMailboxManagement = (
	event: MailboxManagementEvent,
) => Promise<void>;

export const fifoMailboxManagement =
	(
		queue: FifoQueueProducer<MailboxManagementEvent>,
	): EnqueueMailboxManagement =>
	(event) =>
		queue.send({
			body: event,
			groupId: event.accountId,
			deduplicationId: `${event.type}:${event.mailboxId}:${event.eventId}`,
		});

export const standardMailboxManagement =
	(queue: QueueProducer<MailboxManagementEvent>): EnqueueMailboxManagement =>
	(event) =>
		queue.send({ body: event });

/**
 * Input for creating a mailbox via the queue service
 */
export type CreateMailboxQueueInput = Omit<CreateMailboxInput, "syncStatus">;

/**
 * Configuration for MailboxQueueService
 */
export interface MailboxQueueConfig {
	mailboxService: IMailboxRepository;
	enqueue: EnqueueMailboxManagement;
	logger?: MailboxQueueLogger;
}

/**
 * Service for mailbox management with automatic IMAP sync queueing.
 *
 * Implements optimistic local-first pattern:
 * 1. Updates local state immediately
 * 2. Enqueues mailbox management event to SQS for worker to sync to IMAP
 *
 * This follows the same pattern as FlagQueueService (RFC 014).
 */
export class MailboxQueueService {
	private mailboxService: IMailboxRepository;
	private enqueue: EnqueueMailboxManagement;
	private log: MailboxQueueLogger;

	constructor(config: MailboxQueueConfig) {
		this.mailboxService = config.mailboxService;
		this.enqueue = config.enqueue;
		this.log = config.logger ?? noopLogger;
	}

	/**
	 * Create a new mailbox.
	 * Updates local state (with syncStatus=pending) and enqueues IMAP CREATE.
	 *
	 * @param input - The mailbox creation input (without syncStatus)
	 * @param accountId - The account ID for the IMAP sync event
	 * @param subscribe - Whether to subscribe to the mailbox after creation
	 * @returns The created mailbox, or `PathTaken` when the account already has a folder at that path
	 */
	createMailbox = async (
		input: CreateMailboxQueueInput,
		accountId: string,
		subscribe?: boolean,
	): Promise<CreateMailboxResult> => {
		const created = await this.mailboxService.create({
			...input,
			syncStatus: MailboxSyncStatus.pending,
		});
		if (created.outcome === "PathTaken") return created;
		const { mailbox } = created;

		this.log.info(
			{ mailboxId: mailbox.mailboxId, path: mailbox.fullPath },
			"Created mailbox (local)",
		);

		// Enqueue IMAP sync
		await this.enqueueEvent({
			type: "MAILBOX_CREATE",
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			mailboxId: mailbox.mailboxId,
			path: mailbox.fullPath,
			subscribe,
		});

		return created;
	};

	/**
	 * Record a rename intent over the folder and every descendant, then enqueue
	 * IMAP RENAME.
	 *
	 * The target is recorded, not the path (D2): every row keeps the `fullPath`
	 * the server holds and takes its own rewritten target in `pendingPath`, so a
	 * rename that never lands needs no unwinding — dropping `pendingPath` is the
	 * whole revert — and nothing that resolves a folder path from a row can
	 * resolve one the server does not have.
	 *
	 * @param mailboxId - The mailbox to rename
	 * @param newPath - The path the rename is aiming at
	 * @param accountId - The account ID for the IMAP sync event
	 * @returns The folder that was named, carrying its recorded target
	 */
	renameMailbox = async (
		mailboxId: string,
		newPath: string,
		accountId: string,
	): Promise<MailboxItem> => {
		// Get current mailbox to capture old path
		const mailbox = await this.mailboxService.get(accountId, mailboxId);
		const oldPath = mailbox.fullPath;

		// One intent over the folder and every descendant, in one batch:
		// IMAP RENAME moves the subtree in one command, so a partially recorded
		// rename is the state that produced today's phantom rows (D6). A
		// descendant already mid-mutation refuses the whole rename.
		const written = await this.mailboxService.transitionSubtree(
			accountId,
			mailboxId,
			{
				from: INTENT_RECORDABLE_FROM,
				to: MailboxSyncStatus.pending,
				newPath,
			},
		);
		if (!written) {
			return refuseContestedIntent(
				this.mailboxService,
				accountId,
				mailboxId,
				"subtree",
			);
		}
		const updated = written.find((row) => row.mailboxId === mailboxId);
		if (!updated) throw new NotFoundError(`Mailbox not found: ${mailboxId}`);

		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "rename",
				from: mailbox.syncStatus,
				to: MailboxSyncStatus.pending,
				oldPath,
				newPath,
				subtreeSize: written.length,
			},
			"Recorded rename intent",
		);

		// Enqueue IMAP sync
		await this.enqueueEvent({
			type: "MAILBOX_RENAME",
			eventId: randomUUID(),
			// The time on the rows, not the time of sending: it says which rename
			// this event is (D10).
			timestamp: updated.updatedAt,
			accountId,
			mailboxId,
			oldPath: updated.fullPath,
			newPath,
		});

		return updated;
	};

	/**
	 * The route out of a failed rename or a failed delete that keeps the folder
	 * as it is (T10, T11): the recorded target is dropped and the row settles
	 * back to `synced`. Nothing is enqueued — `fullPath` was never written, so
	 * the server has nothing to undo.
	 *
	 * Reached without new API surface, from a PATCH whose `fullPath` equals the
	 * row's confirmed one. From `synced` it is a no-op; from a state with a
	 * mutation in flight it is a 409, because dismissing an intent that is still
	 * running would leave the settle with no row to write.
	 */
	dismissMailboxIntent = async (
		mailboxId: string,
		accountId: string,
	): Promise<MailboxItem> => {
		const current = await this.mailboxService.get(accountId, mailboxId);
		if (current.syncStatus === MailboxSyncStatus.synced) return current;
		if (current.syncStatus !== MailboxSyncStatus.failed) {
			return refuseContestedIntent(
				this.mailboxService,
				accountId,
				mailboxId,
				"folder",
			);
		}

		// A failed rename was recorded over a subtree, so it is dismissed over the
		// same one. A failed delete carries no target and was recorded on the
		// folder alone, so there is nothing else to clear.
		const target = current.pendingPath;
		const alsoRecorded =
			target === undefined
				? []
				: (
						await this.mailboxService.findBySyncStatus(
							accountId,
							MailboxSyncStatus.failed,
						)
					).filter(
						(row) =>
							row.mailboxId !== mailboxId &&
							recordedByRename(
								row,
								current.fullPath,
								target,
								current.hierarchyDelimiter,
							),
					);

		let dismissed: MailboxItem | undefined;
		// The named folder first, so a caller always gets back the row it asked
		// about. Each write carries its own predicate, so a row somebody else
		// moved between the read and the write is skipped, not overwritten (D3).
		for (const row of [current, ...alsoRecorded]) {
			const written = await this.mailboxService.transition(
				accountId,
				row.mailboxId,
				{
					from: [MailboxSyncStatus.failed],
					wherePendingPath: row.pendingPath ?? null,
					to: MailboxSyncStatus.synced,
				},
			);
			if (row.mailboxId === mailboxId) dismissed = written ?? undefined;
			this.log.info(
				{
					accountId,
					mailboxId: row.mailboxId,
					intent: "dismiss",
					from: MailboxSyncStatus.failed,
					to: MailboxSyncStatus.synced,
					outcome: written ? "settled" : "superseded",
				},
				"Dismissed folder intent",
			);
		}

		if (dismissed) return dismissed;
		// The row moved between the read and its write. Re-read rather than
		// reporting a dismissal that did not happen.
		return this.mailboxService.get(accountId, mailboxId);
	};

	/**
	 * Record a delete intent (T7) and enqueue IMAP DELETE.
	 *
	 * The row stays at `deleting` and stays visible until the worker confirms the
	 * server delete and removes it with the folder's mail (D8, D11). The enqueue
	 * happens only after the transition wins, and an enqueue failure stays thrown
	 * — a 500 to the caller, loud — rather than being swallowed or rolled back.
	 *
	 * @param mailboxId - The mailbox to delete
	 * @param accountId - The account ID for the IMAP sync event
	 */
	deleteMailbox = async (
		mailboxId: string,
		accountId: string,
		{
			requireEmpty,
			moveMailTo,
			confirmedCount,
		}: Pick<
			MailboxDeleteEvent,
			"requireEmpty" | "moveMailTo" | "confirmedCount"
		> = {
			requireEmpty: false,
			moveMailTo: null,
		},
	): Promise<void> => {
		const mailbox = await this.mailboxService.get(accountId, mailboxId);

		// The event names the folder from this one write, because a rename can
		// settle between the read above and here.
		const recorded = await this.mailboxService.transition(
			accountId,
			mailboxId,
			{ from: INTENT_RECORDABLE_FROM, to: MailboxSyncStatus.deleting },
		);
		if (!recorded) {
			return refuseContestedIntent(
				this.mailboxService,
				accountId,
				mailboxId,
				"folder",
			);
		}

		this.log.info(
			{
				accountId,
				mailboxId,
				intent: "delete",
				from: mailbox.syncStatus,
				to: MailboxSyncStatus.deleting,
				path: recorded.fullPath,
			},
			"Recorded delete intent",
		);

		// Enqueue IMAP sync
		await this.enqueueEvent({
			type: "MAILBOX_DELETE",
			eventId: randomUUID(),
			// The time on the row, not the time of sending: it says which delete
			// this event is (D10).
			timestamp: recorded.updatedAt,
			accountId,
			mailboxId,
			path: recorded.fullPath,
			uidValidity: recorded.uidValidity,
			requireEmpty: requireEmpty || confirmedCount !== undefined,
			moveMailTo,
			confirmedCount,
		});
	};

	/**
	 * Enqueue a mailbox management event, ordered per account so events for
	 * different accounts can be processed in parallel.
	 */
	private enqueueEvent = async (
		event: MailboxManagementEvent,
	): Promise<void> => {
		await this.enqueue(event);

		this.log.info(
			{ eventId: event.eventId, type: event.type, mailboxId: event.mailboxId },
			`Enqueued ${event.type} event`,
		);
	};
}
