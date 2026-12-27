import { randomUUID } from "node:crypto";
import type {
	CreateMailboxInput,
	CreateMailboxResult,
	FifoQueueProducer,
	IMailboxRepository,
	IMessageRepository,
	MailboxItem,
	MailboxTransition,
	QueueProducer,
} from "@remit/data-ports";
import { ConflictError } from "@remit/data-ports/errors";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { hasMailOnTheWay } from "./placement-settled.js";

interface FolderEvent {
	eventId: string;
	/** When the change was recorded: `updatedAt` of the folder that waits for it. */
	timestamp: number;
	accountId: string;
	mailboxId: string;
}

/** The folder says which path it is to have. */
export interface MailboxCreateEvent extends FolderEvent {
	type: "MAILBOX_CREATE";
	subscribe?: boolean;
}

/** The folder says which path it has and is to have. */
export interface MailboxRenameEvent extends FolderEvent {
	type: "MAILBOX_RENAME";
}

/** What goes with a folder. With neither of the first two, only an empty folder goes. */
export interface FolderDeleteRequest {
	/** Erase the mail in it for good. */
	permanent?: boolean;
	/** Move the mail in it here. */
	moveMailTo?: string | null;
	/** The number of mails that the person saw in the question. */
	confirmation?: number;
}

/** What the person agreed to, as Remit had read the folder at that moment. */
export interface MailboxDeleteEvent extends FolderEvent {
	type: "MAILBOX_DELETE";
	uidValidity: number;
	/** All mail up to this UID goes. Absent when they agreed to none. */
	lastUid?: number;
	/** Move that mail here instead of erasing it. */
	moveMailTo: string | null;
}

export type MailboxManagementEvent =
	| MailboxCreateEvent
	| MailboxRenameEvent
	| MailboxDeleteEvent;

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
			deduplicationId: event.eventId,
		});

export const standardMailboxManagement =
	(queue: QueueProducer<MailboxManagementEvent>): EnqueueMailboxManagement =>
	(event) =>
		queue.send({ body: event });

export type CreateMailboxQueueInput = Omit<CreateMailboxInput, "syncStatus">;

export interface MailboxQueueConfig {
	mailboxService: IMailboxRepository;
	messageService: Pick<
		IMessageRepository,
		"hasPlacementOnTheWay" | "listWaitingCopies" | "listAllByMailbox"
	>;
	enqueue: EnqueueMailboxManagement;
}

/** What is already happening to a folder. */
export const folderInFlight = ({
	syncStatus,
	pendingPath,
	fullPath,
}: MailboxItem): string => {
	if (syncStatus === MailboxSyncStatus.deleting) {
		return `A delete is already in progress for "${fullPath}".`;
	}
	return pendingPath === undefined
		? `"${fullPath}" is still being created.`
		: `A rename is in progress for "${fullPath}".`;
};

/**
 * Records a change of one folder and has the worker make it. The folder keeps the
 * path that the server has until the server has made the change.
 */
export class MailboxQueueService {
	constructor(private config: MailboxQueueConfig) {}

	createMailbox = async (
		input: CreateMailboxQueueInput,
		accountId: string,
		subscribe?: boolean,
	): Promise<CreateMailboxResult> => {
		const created = await this.config.mailboxService.create({
			...input,
			syncStatus: MailboxSyncStatus.pending,
		});
		if (created.outcome === "Created") {
			await this.send({
				type: "MAILBOX_CREATE",
				...this.eventOf(created.mailbox),
				subscribe,
			});
		}
		return created;
	};

	renameMailbox = async (
		mailboxId: string,
		newPath: string,
		accountId: string,
	): Promise<MailboxItem> => {
		const folder = await this.record(accountId, mailboxId, {
			to: MailboxSyncStatus.pending,
			set: { pendingPath: newPath },
		});
		await this.send({
			type: "MAILBOX_RENAME",
			...this.eventOf(folder),
		});
		return folder;
	};

	/** The person has seen that a change failed and leaves the folder as it is. */
	dismissMailboxIntent = (
		mailboxId: string,
		accountId: string,
	): Promise<MailboxItem> =>
		this.record(accountId, mailboxId, { to: MailboxSyncStatus.synced });

	deleteMailbox = async (
		mailboxId: string,
		accountId: string,
		{ permanent = false, moveMailTo = null, confirmation }: FolderDeleteRequest,
	): Promise<void> => {
		const { mailboxService, messageService } = this.config;
		const { messageCount, highWaterMarkUid, uidValidity, fullPath } =
			await mailboxService.get(accountId, mailboxId);
		if (confirmation !== undefined && messageCount > confirmation) {
			throw new ConflictError(
				`"${fullPath}" holds ${messageCount} ${messageCount === 1 ? "message" : "messages"} by now, and not the ${confirmation} that were confirmed. Nothing was deleted. Ask again with the new number.`,
			);
		}
		// Mail that is counted in a folder nobody has read yet has no UID here.
		const isRead = highWaterMarkUid > 0 || messageCount === 0;
		const takesMail = permanent || moveMailTo !== null;

		const folder = await this.record(accountId, mailboxId, {
			to: MailboxSyncStatus.deleting,
		});
		// Asked after the folder is marked, because no move starts from then on. A move
		// that is refused later leaves its mail here, and this delete would take it. One
		// that takes no mail leaves such a folder alone, so it can follow the moves.
		if (
			takesMail &&
			(await hasMailOnTheWay(messageService, accountId, mailboxId))
		) {
			await mailboxService.transition(accountId, mailboxId, {
				from: [MailboxSyncStatus.deleting],
				to: MailboxSyncStatus.synced,
			});
			throw new ConflictError(
				"Mail is still on its way into or out of this folder, so it was not deleted. Try again in a moment.",
			);
		}
		await this.send({
			type: "MAILBOX_DELETE",
			...this.eventOf(folder),
			uidValidity,
			lastUid: takesMail && isRead ? highWaterMarkUid : undefined,
			moveMailTo,
		});
	};

	/** A change that no worker will hear of has failed, and the caller hears why. */
	private send = (event: MailboxManagementEvent): Promise<void> =>
		this.config.enqueue(event).catch(async (error: unknown) => {
			await this.config.mailboxService.transition(
				event.accountId,
				event.mailboxId,
				{
					from: [MailboxSyncStatus.pending, MailboxSyncStatus.deleting],
					to: MailboxSyncStatus.failed,
					set: { syncFailureReason: "The change could not be sent. Try again" },
				},
			);
			throw error;
		});

	private eventOf = ({ accountId, mailboxId, updatedAt }: MailboxItem) => ({
		eventId: randomUUID(),
		timestamp: updatedAt,
		accountId,
		mailboxId,
	});

	/** One change of a folder at a time. */
	private record = async (
		accountId: string,
		mailboxId: string,
		step: Omit<MailboxTransition, "from">,
	): Promise<MailboxItem> => {
		const { mailboxService } = this.config;
		const written = await mailboxService.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.synced, MailboxSyncStatus.failed],
			...step,
		});
		if (written) return written;
		throw new ConflictError(
			folderInFlight(await mailboxService.get(accountId, mailboxId)),
		);
	};
}
