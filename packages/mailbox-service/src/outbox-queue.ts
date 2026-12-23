import { randomUUID } from "node:crypto";
import type {
	CreateOutboxSchedulingPartInput,
	IAccountRepository,
	IOutboxMessageRepository,
	IOutboxSchedulingPartRepository,
	OutboxMessageItem,
	QueueProducer,
	UpdateOutboxMessageInput,
} from "@remit/data-ports";
import {
	BadRequestError,
	ConflictError,
	MailSyncOffError,
} from "@remit/data-ports/errors";
import { bareMessageId, base36uuid } from "@remit/data-ports/id";
import { AccountService, OutboxMessageStatus } from "@remit/domain-enums";
import type { OutboxAttachmentService } from "./outbox-attachment.js";
import { isOpenForWork } from "./outbox-status.js";

export interface SendMessageEvent {
	type: "SEND_MESSAGE";
	eventId: string;
	timestamp: number;
	accountId: string;
	outboxMessageId: string;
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
 * Nobody to send to. `@minItems(1)` on the create input is the only thing that
 * has ever stood between a zero-recipient message and nodemailer, which refuses
 * an empty envelope — and refuses it inside the SMTP worker, where the failure
 * lands in the DLQ rather than in front of the person who pressed Send. Neither
 * route into the queue passes that schema: a draft is created with a recipient
 * and can be edited down to none, and `send` never sees the create input at all.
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

const MAIL_SYNC_OFF_SEND_MESSAGE =
	"Mail is turned off for this account, so it cannot send. Turn Mail back on for this account in Settings to send from it.";

const ENQUEUE_FAILED_MESSAGE =
	"This message could not be handed to the outgoing queue, so it was not sent. Send it again.";

const MOVED_WHILE_EDITING_MESSAGE =
	"This message started sending while it was being edited, so the change was not saved. Open the Outbox to see where it stands.";

const MOVED_WHILE_CHANGING_FROM_MESSAGE =
	"This message was changed or sent somewhere else at the same moment, so nothing was saved. Try again.";

const HANDED_TO_A_SEND_MESSAGE =
	"This message was already handed to a send from the account it was saved with, and it may still be on its way. So its From can't change. Choose that account in From again.";

const CALENDAR_SENDER_MESSAGE =
	"This is a calendar message, and it can only go out from the account it was made with. Choose that account in From again.";

const MAY_HAVE_ARRIVED_MESSAGE =
	"This message may already have arrived, so it was not changed or sent again.";

const ASK_THE_PERSON_MESSAGE =
	"Ask the person it is from: they can edit and send it from the Outbox in the app. Do not write it again as a new message unless they ask for that.";

/**
 * What to do with an `unfiled` message. The app shows its reason beside the
 * buttons that edit it and send it again. A caller that has not shown it asks
 * for a refusal, decided on the same read its write is conditional on, so a
 * delivery that settles in between is refused too.
 */
type MayHaveArrived = "Send" | "Refuse";

const refuseIfItMayHaveArrived = (
	message: OutboxMessageItem,
	mayHaveArrived: MayHaveArrived,
): void => {
	if (
		message.status !== OutboxMessageStatus.unfiled ||
		mayHaveArrived === "Send"
	)
		return;
	throw new ConflictError(
		[MAY_HAVE_ARRIVED_MESSAGE, message.lastError, ASK_THE_PERSON_MESSAGE]
			.filter(Boolean)
			.join(" "),
	);
};

const MOVED_WHILE_SENDING_MESSAGE =
	"This message already left the queue and cannot be sent again. Open the Outbox to see where it stands.";

/**
 * Where a row goes when the enqueue reports a failure — never `draft`, and
 * never back to `draft` where it came from.
 *
 * A throw from `SendMessage` does not prove the broker refused the event. This
 * queue is not FIFO on the send path and carries no deduplication id, so a
 * timeout or a lost response leaves an event that may still be delivered. And
 * `draft` is inside the worker's send fence (`SENDABLE_STATUSES`, smtp-worker
 * `send-message-core.ts`): a row put back there is sendable by the landed event
 * and by the user pressing Send, which is two copies of one message. `failed`
 * is outside that fence, so the landed event is dropped on arrival, and a
 * `failed` row is editable and sendable by hand (#933) — the recovery survives.
 *
 * `blocked` is outside the fence too and names a cause the enqueue did not
 * change, so a row that came from there goes back to it.
 */
const settledStatusFor = (
	priorStatus: OutboxMessageItem["status"],
): OutboxMessageItem["status"] =>
	priorStatus === OutboxMessageStatus.blocked
		? OutboxMessageStatus.blocked
		: OutboxMessageStatus.failed;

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

	constructor(config: OutboxQueueConfig) {
		this.outboxMessageService = config.outboxMessageService;
		this.outboxAttachmentService = config.outboxAttachmentService;
		this.schedulingParts = config.outboxSchedulingPartService;
		this.accountService = config.accountService;
		this.queue = config.queue;
		this.log = config.logger ?? noopLogger;
	}

	createDraft = async (input: CreateDraftInput): Promise<OutboxMessageItem> => {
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
			status: OutboxMessageStatus.draft,
		});

		this.log.info(
			{ outboxMessageId: outbox.outboxMessageId, accountId: input.accountId },
			"Created draft outbox message",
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
		// would pull it back to `draft` with its event already on the wire — the
		// worker's fence takes `draft`, so that row goes out and stays sendable.
		const updated = await this.outboxMessageService.updateIfStatus(
			accountConfigId,
			outboxMessageId,
			existing.status,
			edit,
		);
		if (!updated) throw new ConflictError(MOVED_WHILE_EDITING_MESSAGE);

		this.log.info({ outboxMessageId }, "Updated draft outbox message");

		return updated;
	};

	/**
	 * A draft's id belongs to one account, so From changes by giving the draft a
	 * new one. A link or an app that still holds the old id finds nothing, rather
	 * than a message that now goes out from somewhere else.
	 *
	 * Only for a draft that was never handed to a send: an earlier send can still
	 * deliver, and under a new id nothing would stop the draft from going out too.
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
		if (
			draft.status !== OutboxMessageStatus.draft ||
			draft.lastError !== undefined
		) {
			throw new ConflictError(HANDED_TO_A_SEND_MESSAGE);
		}
		const outboxMessageId = base36uuid();
		const files = await this.outboxAttachmentService.copyFor(
			draft,
			{ accountId: sender.accountId, outboxMessageId },
			keepIds,
		);
		const moved = await this.outboxMessageService.moveToAccount(
			draft.accountConfigId,
			draft.outboxMessageId,
			{
				...sender,
				outboxMessageId,
				messageIdValue: generateMessageId(extractDomain(sender.fromAddress)),
				files,
			},
			edit,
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
		await this.refuseWithoutMail(existing.accountId);

		const unfinished = await this.outboxAttachmentService.unfinishedUpload(
			accountConfigId,
			outboxMessageId,
		);
		if (unfinished) {
			throw new BadRequestError(
				`"${unfinished.filename}" has not finished uploading. Wait for it, or remove it, and send again.`,
			);
		}

		// Conditional on the status this send was decided against, so two presses —
		// or a press racing the worker — produce one queued row and one conflict
		// rather than two events for the same message.
		const updated = await this.outboxMessageService.updateIfStatus(
			accountConfigId,
			outboxMessageId,
			existing.status,
			{ status: OutboxMessageStatus.queued },
		);
		if (!updated) throw new ConflictError(MOVED_WHILE_SENDING_MESSAGE);

		// A reservation made from another tab between the check above and the
		// move to `queued` got past it; one made after the move is refused, so a
		// second look now is the last word.
		const lateUpload = await this.outboxAttachmentService.unfinishedUpload(
			accountConfigId,
			outboxMessageId,
		);
		if (lateUpload) {
			await this.outboxMessageService.updateIfStatus(
				accountConfigId,
				outboxMessageId,
				OutboxMessageStatus.queued,
				{ status: existing.status },
			);
			throw new BadRequestError(
				`"${lateUpload.filename}" has not finished uploading. Wait for it, or remove it, and send again.`,
			);
		}

		// `queued` is a dead end for a row the queue never accepted: `send` takes
		// draft, failed and blocked, `deleteDraft` those three plus unfiled, so a
		// row parked at `queued` by a failed enqueue is neither sendable nor
		// discardable (#845.8). Settle it and let the enqueue failure surface —
		// the row stays reachable, the caller still hears no.
		await this.enqueueSend(existing.accountId, outboxMessageId).catch(
			async (error: unknown) => {
				await this.settleUnqueued(
					accountConfigId,
					outboxMessageId,
					existing.status,
				);
				throw error;
			},
		);

		this.log.info(
			{ outboxMessageId, accountId: existing.accountId },
			"Queued outbox message for sending",
		);

		return updated;
	};

	createAndSend = async (
		input: CreateDraftInput,
	): Promise<OutboxMessageItem> => {
		if (hasNowhereToGo(input)) {
			throw new BadRequestError(NO_RECIPIENT_MESSAGE);
		}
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
			status: OutboxMessageStatus.queued,
		});

		// Same dead end as in `send`: a row parked at `queued` by an enqueue that
		// threw is neither sendable nor discardable (#845.8, #931, #936). This row
		// is new, so there is no prior status — it settles at `failed`, carrying
		// the reason, which keeps the composed text editable and sendable while
		// staying outside the fence a landed event has to pass.
		await this.enqueueSend(input.accountId, outbox.outboxMessageId).catch(
			async (error: unknown) => {
				await this.settleUnqueued(
					input.accountConfigId,
					outbox.outboxMessageId,
					OutboxMessageStatus.failed,
				);
				throw error;
			},
		);

		this.log.info(
			{ outboxMessageId: outbox.outboxMessageId, accountId: input.accountId },
			"Created and queued outbox message for sending",
		);

		return outbox;
	};

	/**
	 * Queues one calendar scheduling message — an invitation, a cancellation or
	 * a reply — with its `text/calendar` part.
	 *
	 * The row is the pending record and lands first. An enqueue that fails
	 * settles it `failed` and answers with that row rather than throwing: the
	 * calendar write it follows is already committed, and the person needs the
	 * failed send in front of them, with `send` as the retry, not an error that
	 * hides which guests were reached.
	 */
	createAndSendScheduled = async (
		input: CreateDraftInput,
		schedulingPart: CreateOutboxSchedulingPartInput,
	): Promise<OutboxMessageItem> => {
		const domain = extractDomain(input.fromAddress);
		const outbox = await this.outboxMessageService.create(
			{
				accountId: input.accountId,
				accountConfigId: input.accountConfigId,
				fromAddress: input.fromAddress,
				fromName: input.fromName,
				toAddresses: input.toAddresses,
				subject: input.subject,
				textBody: input.textBody,
				messageIdValue: generateMessageId(domain),
				status: OutboxMessageStatus.queued,
			},
			schedulingPart,
		);
		const queued = await this.enqueueSend(
			input.accountId,
			outbox.outboxMessageId,
		).then(
			() => true,
			async (error: unknown) => {
				this.log.error(
					{ outboxMessageId: outbox.outboxMessageId, error: String(error) },
					"The queue refused a calendar scheduling message; settling it failed",
				);
				await this.settleUnqueued(
					input.accountConfigId,
					outbox.outboxMessageId,
					OutboxMessageStatus.failed,
				);
				return false;
			},
		);
		if (queued) return outbox;
		return this.outboxMessageService.get(
			input.accountConfigId,
			outbox.outboxMessageId,
		);
	};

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
	 * Take a row back out of `queued` after the enqueue reported a failure.
	 *
	 * Conditional on `queued`, because the event may have landed regardless — an
	 * error from `SendMessage` says the response was lost, not that the broker
	 * refused it. If the worker already has the row, it holds the newer truth and
	 * this write does nothing.
	 *
	 * Never rejects. The enqueue failure is what went wrong and what the caller
	 * has to hear; a settle that also fails would replace it with the wrong
	 * cause, so it is logged and the row is left where #936 found it — which the
	 * caller's error at least names.
	 */
	private settleUnqueued = async (
		accountConfigId: string,
		outboxMessageId: string,
		priorStatus: OutboxMessageItem["status"],
	): Promise<void> => {
		const status = settledStatusFor(priorStatus);
		await this.outboxMessageService
			.updateIfStatus(
				accountConfigId,
				outboxMessageId,
				OutboxMessageStatus.queued,
				{
					status,
					...(status === OutboxMessageStatus.failed && {
						lastError: ENQUEUE_FAILED_MESSAGE,
					}),
				},
			)
			.catch((settleError: unknown) => {
				this.log.error(
					{ outboxMessageId, settleError: String(settleError) },
					"Could not settle an outbox message the queue refused",
				);
			});
	};

	private enqueueSend = async (
		accountId: string,
		outboxMessageId: string,
	): Promise<void> => {
		const event: SendMessageEvent = {
			type: "SEND_MESSAGE",
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			outboxMessageId,
		};

		await this.queue.send({ body: event });

		this.log.info(
			{ eventId: event.eventId, accountId, outboxMessageId },
			"Enqueued SEND_MESSAGE event",
		);
	};
}
