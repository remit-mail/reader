import { randomUUID } from "node:crypto";
import {
	type CreateOutboxSchedulingPartInput,
	type IAccountRepository,
	type IOutboxMessageRepository,
	type IOutboxSchedulingPartRepository,
	mayHaveArrived,
	type OutboxMessageItem,
	type QueueProducer,
	type UpdateOutboxMessageInput,
} from "@remit/data-ports";
import {
	BadRequestError,
	ConflictError,
	DraftGoneError,
	ForwardOriginalMissingError,
	isNotFoundError,
	MailSyncOffError,
	PreconditionFailedError,
	withFileAnswer,
} from "@remit/data-ports/errors";
import { bareMessageId, base36uuid } from "@remit/data-ports/id";
import { AccountService, OutboxMessageStatus } from "@remit/domain-enums";
import { PASSWORD_NEEDED_TO_SEND } from "./account-credentials.js";
import { inTurn } from "./in-turn.js";
import type { OutboxAttachmentService } from "./outbox-attachment.js";
import {
	canArriveTwice,
	isOpenForWork,
	outboxReasonOf,
} from "./outbox-status.js";

export interface SendMessageEvent {
	type: "SEND_MESSAGE";
	eventId: string;
	timestamp: number;
	accountId: string;
	outboxMessageId: string;
	/** The `updatedAt` of the row this job was ordered on. */
	rowUpdatedAt: number;
}

export interface OutboxQueueLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: OutboxQueueLogger = {
	info: () => {},
	error: () => {},
};

export interface OutboxQueueConfig {
	outboxMessageService: IOutboxMessageRepository;
	outboxAttachmentService: OutboxAttachmentService;
	outboxSchedulingPartService: Pick<IOutboxSchedulingPartRepository, "find">;
	accountService: IAccountRepository;
	queue: QueueProducer<SendMessageEvent>;
	logger?: OutboxQueueLogger;
}

export interface CreateDraftInput {
	accountId: string;
	accountConfigId: string;
	fromAddress: string;
	fromName?: string;
	toAddresses: string[];
	ccAddresses?: string[];
	bccAddresses?: string[];
	subject?: string;
	textBody?: string;
	htmlBody?: string;
	inReplyTo?: string;
	references?: string[];
	missingOriginalId?: string;
}

interface Sender {
	accountId: string;
	fromAddress: string;
}

export interface UpdateDraftInput {
	/** The account to send from, checked to be the caller's own. */
	sender?: Sender;
	/** The files the draft keeps; absent keeps them all. */
	attachmentIds?: readonly string[];
	toAddresses?: string[];
	ccAddresses?: string[];
	bccAddresses?: string[];
	subject?: string;
	textBody?: string;
	htmlBody?: string;
	inReplyTo?: string;
	references?: string[];
	/** `null` once the original is in the draft. */
	missingOriginalId?: string | null;
	/** The `updatedAt` of the draft the caller read. A draft that changed since stays as it is. */
	readUpdatedAt?: number;
}

const MAX_REFERENCES = 21;

const capReferences = (ids: string[]): string[] =>
	ids.length <= MAX_REFERENCES
		? ids
		: [ids[0], ...ids.slice(ids.length - (MAX_REFERENCES - 1))];

const bareThreadingHeaders = (input: {
	inReplyTo?: string;
	references?: string[];
}): { inReplyTo?: string; references?: string[] } => ({
	...(input.inReplyTo !== undefined && {
		inReplyTo: bareMessageId(input.inReplyTo),
	}),
	...(input.references !== undefined && {
		references: capReferences([
			...new Set(input.references.map(bareMessageId).filter((id) => id !== "")),
		]),
	}),
});

/**
 * Nobody to send to. A draft may be without recipients, and nodemailer refuses
 * an empty envelope inside the SMTP worker, where the failure lands in the DLQ
 * rather than in front of the person who pressed Send. So both routes into the
 * queue ask this first.
 *
 * Cc and Bcc count. A message addressed only in Bcc is a real message with a
 * real envelope; only a message with no address anywhere has nowhere to go.
 */
const hasNowhereToGo = (message: {
	toAddresses?: string[];
	ccAddresses?: string[];
	bccAddresses?: string[];
}): boolean =>
	(message.toAddresses?.length ?? 0) === 0 &&
	(message.ccAddresses?.length ?? 0) === 0 &&
	(message.bccAddresses?.length ?? 0) === 0;

const NO_RECIPIENT_MESSAGE =
	"This message has nobody to send to. Add a recipient before sending it.";

const refuseWithoutOriginal = (message: {
	missingOriginalId?: string;
}): void => {
	if (message.missingOriginalId === undefined) return;
	throw new ForwardOriginalMissingError(message.missingOriginalId);
};

const MAIL_SYNC_OFF_SEND_MESSAGE =
	"Mail is turned off for this account, so it cannot send. Turn Mail back on for this account in Settings to send from it.";

const ENQUEUE_FAILED_MESSAGE =
	"This message could not be handed to the outgoing queue, so it was not sent. Send it again.";

const MOVED_WHILE_EDITING_MESSAGE =
	"This message started sending while it was being edited, so the change was not saved. Open the Outbox to see where it stands.";

const CHANGED_SINCE_READ_MESSAGE =
	"This message was changed somewhere else since you opened it, so nothing was saved. Open it again to see the change.";

const MOVED_WHILE_CHANGING_FROM_MESSAGE =
	"This message was changed or sent somewhere else at the same moment, so nothing was saved. Try again.";

const FROM_MAY_HAVE_ARRIVED_MESSAGE =
	"This message may already have arrived from the account it was sent with, so its From can't change. Choose that account in From again.";

const CALENDAR_SENDER_MESSAGE =
	"This is a calendar message, and it can only go out from the account it was made with. Choose that account in From again.";

const MAY_HAVE_ARRIVED_MESSAGE =
	"This message may already have arrived, so it was not changed or sent again.";

const ASK_THE_PERSON_MESSAGE =
	"Ask the person it is from: they can edit and send it from the Outbox in the app. Do not write it again as a new message unless they ask for that.";

/**
 * What to do with a message that may have arrived. The app shows its reason beside
 * the buttons that edit it and send it again. A caller that has not shown it asks
 * for a refusal, decided on the same read its write is conditional on, so a
 * delivery that settles in between is refused too.
 */
type MayHaveArrived = "Send" | "Refuse";

const refuseIfItMayHaveArrived = (
	message: OutboxMessageItem,
	mayHaveArrived: MayHaveArrived,
): void => {
	if (!canArriveTwice(message) || mayHaveArrived === "Send") return;
	throw new ConflictError(
		[MAY_HAVE_ARRIVED_MESSAGE, outboxReasonOf(message), ASK_THE_PERSON_MESSAGE]
			.filter(Boolean)
			.join(" "),
	);
};

const CHANGED_WHILE_SENDING_MESSAGE =
	"This message was changed somewhere else at the same moment, so it was not sent. Send it again.";

const GONE_WHILE_SENDING_MESSAGE =
	"This message is no longer in the Outbox: it was sent, moved to another account or deleted. Look in Sent and in Drafts before you send it again.";

/**
 * Where a row goes when the enqueue reports a failure — never `draft`, and
 * never back to `draft` where it came from.
 *
 * A throw from `SendMessage` does not prove the broker refused the event. This
 * queue is not FIFO on the send path and carries no deduplication id, so a
 * timeout or a lost response leaves an event that may still be delivered. This
 * write moves the row on from the one the event was ordered on, so the worker
 * drops that event. `failed` says why the message did not go out, and the user
 * can edit and send it by hand (#933); a `draft` would say nothing.
 *
 * `blocked` names a cause the enqueue did not change, and `unfiled` says that the
 * message may have arrived, which is still so. A row that came from there goes
 * back to it and keeps its reason.
 */
const settledStatusFor = (
	priorStatus: OutboxMessageItem["status"],
): OutboxMessageItem["status"] =>
	priorStatus === OutboxMessageStatus.blocked ||
	priorStatus === OutboxMessageStatus.unfiled
		? priorStatus
		: OutboxMessageStatus.failed;

/**
 * What a new message says until its job is on the queue. A stop before that
 * leaves it in the Outbox with its reason, where the person can send it.
 */
const NOT_HANDED_OVER = {
	status: OutboxMessageStatus.failed,
	lastError: ENQUEUE_FAILED_MESSAGE,
} as const;

const generateMessageId = (domain: string): string => {
	const timestamp = Date.now();
	const random = randomUUID().replace(/-/g, "").slice(0, 16);
	return `${timestamp}.${random}@${domain}`;
};

const extractDomain = (email: string): string => {
	const atIndex = email.lastIndexOf("@");
	if (atIndex === -1) return "localhost";
	return email.slice(atIndex + 1);
};

export class OutboxQueueService {
	private outboxMessageService: IOutboxMessageRepository;
	private outboxAttachmentService: OutboxAttachmentService;
	private schedulingParts: OutboxQueueConfig["outboxSchedulingPartService"];
	private accountService: IAccountRepository;
	private queue: QueueProducer<SendMessageEvent>;
	private log: OutboxQueueLogger;
	private readonly calendarTurns = new Map<string, Promise<unknown>>();

	constructor(config: OutboxQueueConfig) {
		this.outboxMessageService = config.outboxMessageService;
		this.outboxAttachmentService = config.outboxAttachmentService;
		this.schedulingParts = config.outboxSchedulingPartService;
		this.accountService = config.accountService;
		this.queue = config.queue;
		this.log = config.logger ?? noopLogger;
	}

	/** With a `draftKey` a repeat answers with the message that is there, and changes nothing. */
	createDraft = async (
		input: CreateDraftInput,
		draftKey?: string,
	): Promise<OutboxMessageItem> => {
		const domain = extractDomain(input.fromAddress);
		const messageIdValue = generateMessageId(domain);

		const draft = {
			accountId: input.accountId,
			accountConfigId: input.accountConfigId,
			fromAddress: input.fromAddress,
			fromName: input.fromName,
			toAddresses: input.toAddresses,
			ccAddresses: input.ccAddresses,
			bccAddresses: input.bccAddresses,
			subject: input.subject,
			textBody: input.textBody,
			htmlBody: input.htmlBody,
			...bareThreadingHeaders(input),
			missingOriginalId: input.missingOriginalId,
			messageIdValue,
			status: OutboxMessageStatus.draft,
		};
		const outbox =
			draftKey === undefined
				? await this.outboxMessageService.create(draft)
				: await this.outboxMessageService.createOnce(draft, draftKey);
		if (!outbox) throw new DraftGoneError();

		this.log.info(
			{ outboxMessageId: outbox.outboxMessageId, accountId: input.accountId },
			"Saved draft outbox message",
		);

		return outbox;
	};

	updateDraft = async (
		accountConfigId: string,
		outboxMessageId: string,
		input: UpdateDraftInput,
		mayHaveArrived: MayHaveArrived = "Send",
	): Promise<OutboxMessageItem> => {
		const existing = await this.outboxMessageService.get(
			accountConfigId,
			outboxMessageId,
			"act",
		);
		if (!isOpenForWork(existing.status)) {
			throw new ConflictError(
				`This message is already ${existing.status} and can no longer be edited as a draft. Start a new message to change it.`,
			);
		}
		refuseIfItMayHaveArrived(existing, mayHaveArrived);
		const isConditional = input.readUpdatedAt !== undefined;
		if (isConditional && input.readUpdatedAt !== existing.updatedAt) {
			throw new PreconditionFailedError(CHANGED_SINCE_READ_MESSAGE);
		}

		const edit: UpdateOutboxMessageInput = {
			...(existing.status !== OutboxMessageStatus.draft && {
				status: OutboxMessageStatus.draft,
			}),
			...(input.toAddresses !== undefined && {
				toAddresses: input.toAddresses,
			}),
			...(input.ccAddresses !== undefined && {
				ccAddresses: input.ccAddresses,
			}),
			...(input.bccAddresses !== undefined && {
				bccAddresses: input.bccAddresses,
			}),
			...(input.subject !== undefined && { subject: input.subject }),
			...(input.textBody !== undefined && { textBody: input.textBody }),
			...(input.htmlBody !== undefined && { htmlBody: input.htmlBody }),
			...(input.missingOriginalId !== undefined && {
				missingOriginalId: input.missingOriginalId,
			}),
			...bareThreadingHeaders(input),
		};
		if (input.sender && input.sender.accountId !== existing.accountId) {
			return this.moveDraft(existing, input.sender, edit, input.attachmentIds);
		}

		// Editing a settled failure returns the row to `draft`: it is no longer the
		// message that failed, and the Outbox renders a `failed` row with its
		// `lastError` — a failure reported against text that never went out. The
		// same row moves to Drafts carrying its content, recipients and
		// attachments, so there is no copy to reconcile.
		//
		// Conditional on the status this decision was read from. A concurrent send
		// can move the row to `queued` between the two, and an unconditional write
		// would pull it back to `draft` while the worker may be sending it.
		const updated = isConditional
			? await this.outboxMessageService.updateIfUnchanged(
					accountConfigId,
					existing,
					edit,
				)
			: await this.outboxMessageService.updateIfStatus(
					accountConfigId,
					outboxMessageId,
					existing.status,
					edit,
				);
		if (!updated && isConditional) {
			throw new PreconditionFailedError(CHANGED_SINCE_READ_MESSAGE);
		}
		if (!updated) throw new ConflictError(MOVED_WHILE_EDITING_MESSAGE);

		this.log.info({ outboxMessageId }, "Updated draft outbox message");

		return updated;
	};

	/**
	 * A draft's id belongs to one account, so From changes by giving the draft a
	 * new one. A link or an app that still holds the old id finds nothing, rather
	 * than a message that now goes out from somewhere else.
	 *
	 * Not for one that may have arrived: that one stays with the account it went out
	 * from. A stored reason was about the old account, so it goes.
	 */
	private moveDraft = async (
		draft: OutboxMessageItem,
		sender: Sender,
		edit: UpdateOutboxMessageInput,
		keepIds?: readonly string[],
	): Promise<OutboxMessageItem> => {
		if (await this.schedulingParts.find(draft.outboxMessageId)) {
			throw new ConflictError(CALENDAR_SENDER_MESSAGE);
		}
		if (mayHaveArrived(draft)) {
			throw new ConflictError(FROM_MAY_HAVE_ARRIVED_MESSAGE);
		}
		const outboxMessageId = base36uuid();
		const files = await this.outboxAttachmentService.copyFor(
			draft,
			{ accountId: sender.accountId, outboxMessageId },
			keepIds,
		);
		const moved = await this.outboxMessageService.moveToAccount(
			draft.accountConfigId,
			draft,
			{
				...sender,
				outboxMessageId,
				messageIdValue: generateMessageId(extractDomain(sender.fromAddress)),
				files,
			},
			{ ...edit, lastError: null, lastSmtpCode: null },
		);
		if (!moved) throw new ConflictError(MOVED_WHILE_CHANGING_FROM_MESSAGE);

		this.log.info(
			{ from: draft.outboxMessageId, outboxMessageId },
			"Moved draft outbox message to another account",
		);

		return moved;
	};

	private refuseWithoutMail = async (accountId: string): Promise<void> => {
		const account = await this.accountService.get(accountId);
		if (account.syncedServices.includes(AccountService.Mail)) return;
		throw new MailSyncOffError(MAIL_SYNC_OFF_SEND_MESSAGE, accountId);
	};

	send = async (
		accountConfigId: string,
		outboxMessageId: string,
		mayHaveArrived: MayHaveArrived = "Send",
		withoutOriginal = false,
	): Promise<OutboxMessageItem> => {
		const existing = await this.outboxMessageService.get(
			accountConfigId,
			outboxMessageId,
			"act",
		);
		if (!isOpenForWork(existing.status)) {
			throw new ConflictError(
				`This message is already ${existing.status} and cannot be sent again. Open the Outbox to see where it stands.`,
			);
		}
		refuseIfItMayHaveArrived(existing, mayHaveArrived);

		if (hasNowhereToGo(existing)) {
			throw new BadRequestError(NO_RECIPIENT_MESSAGE);
		}
		// Any other status was accepted for sending before, so the choice was made.
		if (existing.status === OutboxMessageStatus.draft && !withoutOriginal) {
			refuseWithoutOriginal(existing);
		}
		await this.refuseWithoutMail(existing.accountId);

		const unfinished = await this.outboxAttachmentService.unfinishedUpload(
			accountConfigId,
			outboxMessageId,
		);
		if (unfinished) {
			throw withFileAnswer(
				new BadRequestError(
					`Attachment ${unfinished.outboxAttachmentId} has not finished uploading.`,
				),
				{
					code: "invalid_request",
					message: `"${unfinished.filename}" has not finished uploading. Wait for it, or remove it, and send again.`,
				},
			);
		}

		await this.enqueueSend(existing);
		const ordered = await this.markQueued(existing);
		if (!ordered) throw new ConflictError(GONE_WHILE_SENDING_MESSAGE);
		if (ordered.status === OutboxMessageStatus.draft) {
			throw new ConflictError(CHANGED_WHILE_SENDING_MESSAGE);
		}
		refuseIfItMayHaveArrived(ordered, mayHaveArrived);

		this.log.info(
			{
				outboxMessageId,
				accountId: existing.accountId,
				status: ordered.status,
			},
			"Ordered the send of an outbox message",
		);

		return ordered;
	};

	/** Order the send of every message that waits for the account's password. */
	sendWaitingForPassword = async (accountId: string): Promise<void> => {
		const blocked = await this.outboxMessageService.listByStatus(
			accountId,
			OutboxMessageStatus.blocked,
		);
		for (const message of blocked) {
			if (message.lastError !== PASSWORD_NEEDED_TO_SEND) continue;
			await this.enqueueSend(message);
			await this.markQueued(message);
		}
	};

	createAndSend = async (
		input: CreateDraftInput,
	): Promise<OutboxMessageItem> => {
		if (hasNowhereToGo(input)) {
			throw new BadRequestError(NO_RECIPIENT_MESSAGE);
		}
		refuseWithoutOriginal(input);
		await this.refuseWithoutMail(input.accountId);

		const domain = extractDomain(input.fromAddress);
		const messageIdValue = generateMessageId(domain);

		const outbox = await this.outboxMessageService.create({
			accountId: input.accountId,
			accountConfigId: input.accountConfigId,
			fromAddress: input.fromAddress,
			fromName: input.fromName,
			toAddresses: input.toAddresses,
			ccAddresses: input.ccAddresses,
			bccAddresses: input.bccAddresses,
			subject: input.subject,
			textBody: input.textBody,
			htmlBody: input.htmlBody,
			...bareThreadingHeaders(input),
			messageIdValue,
			...NOT_HANDED_OVER,
		});
		await this.enqueueSend(outbox);
		const queued = await this.markNewQueued(outbox);

		this.log.info(
			{ outboxMessageId: outbox.outboxMessageId, accountId: input.accountId },
			"Created and queued outbox message for sending",
		);

		return queued;
	};

	/**
	 * Stores the calendar messages of one save, all of them or none. They are not
	 * sent before `sendScheduled`, and say so in the Outbox until then.
	 */
	storeScheduled = (
		messages: readonly {
			message: CreateDraftInput;
			part: CreateOutboxSchedulingPartInput;
		}[],
	): Promise<OutboxMessageItem[]> =>
		this.outboxMessageService.createScheduled(
			messages.map(({ message, part }) => ({
				message: {
					...message,
					messageIdValue: generateMessageId(extractDomain(message.fromAddress)),
					...NOT_HANDED_OVER,
				},
				part,
			})),
		);

	/** Runs the work on the calendar messages of one person one after the other. */
	inCalendarTurn = <T>(
		accountConfigId: string,
		work: () => Promise<T>,
	): Promise<T> => inTurn(this.calendarTurns, accountConfigId, work);

	/**
	 * Queues stored calendar messages, each once.
	 *
	 * One that the queue refuses stays `failed`, and the answer has that row. The
	 * event is saved and other guests may have their mail, so the person sees
	 * who was not reached, with `send` as the retry.
	 */
	sendScheduled = async (
		stored: readonly OutboxMessageItem[],
	): Promise<OutboxMessageItem[]> => {
		const rows: OutboxMessageItem[] = [];
		for (const row of stored) {
			const isQueued = await this.enqueueSend(row).then(
				() => true,
				(error: unknown) => {
					this.log.error(
						{ outboxMessageId: row.outboxMessageId, error: String(error) },
						"The queue refused a calendar scheduling message",
					);
					return false;
				},
			);
			rows.push(isQueued ? await this.markNewQueued(row) : row);
		}
		return rows;
	};

	/** Takes stored calendar messages out of the Outbox, as far as they are still not sent. */
	dropScheduled = (
		accountConfigId: string,
		outboxMessageIds: string[],
	): Promise<void> =>
		this.outboxMessageService.deleteMany(
			accountConfigId,
			outboxMessageIds,
			OutboxMessageStatus.failed,
		);

	deleteDraft = async (
		accountConfigId: string,
		outboxMessageId: string,
	): Promise<void> => {
		const existing = await this.outboxMessageService.get(
			accountConfigId,
			outboxMessageId,
			"act",
		);
		// `unfiled` is discardable: the message was delivered but never landed in
		// a Sent folder, so this row is the only copy the user has and dismissing
		// it is their acknowledgement.
		if (
			existing.status !== OutboxMessageStatus.draft &&
			existing.status !== OutboxMessageStatus.failed &&
			existing.status !== OutboxMessageStatus.blocked &&
			existing.status !== OutboxMessageStatus.unfiled
		) {
			throw new ConflictError(
				`This message is already ${existing.status} and can no longer be discarded. Open the Outbox to see where it stands.`,
			);
		}

		// Files first, row second. Nothing but this row points at those objects,
		// so a row deleted ahead of a sweep that then fails leaves bytes no one
		// can reach; the other order leaves a draft whose files are gone, which
		// is at least visible. A storage failure aborts the discard outright.
		await this.outboxAttachmentService.discardAll(
			accountConfigId,
			existing.accountId,
			outboxMessageId,
		);

		await this.outboxMessageService.delete(accountConfigId, outboxMessageId);

		this.log.info({ outboxMessageId }, "Deleted outbox message");
	};

	/**
	 * Put the job of a message on the queue, while its row still says that the
	 * message was not sent. docs/architecture/imap-mutations.md says why the job
	 * goes first.
	 */
	private enqueueSend = async (read: OutboxMessageItem): Promise<void> => {
		const { accountId, outboxMessageId } = read;
		const event: SendMessageEvent = {
			type: "SEND_MESSAGE",
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			outboxMessageId,
			rowUpdatedAt: read.updatedAt,
		};

		await this.queue.send({ body: event }).catch(async (error: unknown) => {
			await this.settleUnqueued(read);
			throw error;
		});

		this.log.info(
			{ eventId: event.eventId, accountId, outboxMessageId },
			"Enqueued SEND_MESSAGE event",
		);
	};

	/**
	 * Say `queued` on the row whose job is on the queue, and answer with where the
	 * message stands.
	 *
	 * The worker writes the same when its delivery comes first, and so does another
	 * press on Send. Then this write does nothing, and the row says how far the
	 * message got. Null when the row is gone.
	 *
	 * An error here is not the answer: the job is on the queue, so the message goes
	 * out, and a caller that hears of a failure would send it a second time.
	 */
	private markQueued = async (
		read: OutboxMessageItem,
	): Promise<OutboxMessageItem | null> => {
		const { accountConfigId, outboxMessageId } = read;
		return this.outboxMessageService
			.updateIfUnchanged(accountConfigId, read, {
				status: OutboxMessageStatus.queued,
				lastError: null,
			})
			.then(
				(queued) =>
					queued ??
					this.outboxMessageService.get(accountConfigId, outboxMessageId),
			)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return null;
				this.log.error(
					{ outboxMessageId, error: String(error) },
					"The job is on the queue, but its row could not say so yet",
				);
				return {
					...read,
					status: OutboxMessageStatus.queued,
					lastError: undefined,
				};
			});
	};

	/** The same for a message this request made: only the worker takes that row away. */
	private markNewQueued = async (
		created: OutboxMessageItem,
	): Promise<OutboxMessageItem> =>
		(await this.markQueued(created)) ?? {
			...created,
			status: OutboxMessageStatus.queued,
		};

	/**
	 * Settle a row whose enqueue reported a failure.
	 *
	 * Conditional on the row the job was ordered on, because the event may have
	 * landed regardless — an error from `SendMessage` says the response was lost,
	 * not that the broker refused it. Once the worker has had the row this write
	 * does nothing, also when the worker put it back to `queued` for a retry.
	 *
	 * Never rejects. The enqueue failure is what went wrong and what the caller
	 * has to hear; a settle that also fails would replace it with the wrong
	 * cause, so it is logged and the row stays as it was before the send.
	 */
	private settleUnqueued = async (read: OutboxMessageItem): Promise<void> => {
		const { accountConfigId, outboxMessageId } = read;
		const status = settledStatusFor(read.status);
		await this.outboxMessageService
			.updateIfUnchanged(accountConfigId, read, {
				status,
				...(status === OutboxMessageStatus.failed && {
					lastError: ENQUEUE_FAILED_MESSAGE,
				}),
			})
			.catch((settleError: unknown) => {
				this.log.error(
					{ outboxMessageId, settleError: String(settleError) },
					"Could not settle an outbox message the queue refused",
				);
			});
	};
}
