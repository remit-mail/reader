import { OutboxMessageStatus } from "@remit/domain-enums";
import type {
	CreateOutboxMessageInput,
	CreateOutboxSchedulingPartInput,
	OutboxMessageItem,
	ResultList,
	UpdateOutboxMessageInput,
} from "../types.js";

/** `appendedUid` when no IMAP APPEND has been confirmed for the row. */
export const APPENDED_UID_NONE = 0;

/**
 * `appendedUid` when an APPEND was confirmed but the server named no uid for
 * it. UIDPLUS is an extension; a server without it files the copy and reports
 * nothing, and "filed" still has to be distinguishable from "not filed".
 */
export const APPENDED_UID_UNREPORTED = -1;

/**
 * `appendedUid` of a sent mail when the server that took it files the copy in
 * Sent by itself. Written together with `sent`, so whatever happens to the search
 * for that copy, the row stays sent. It keeps the text until the copy is found.
 */
export const APPENDED_UID_BY_SERVER = -2;

/**
 * Whether the copy in Sent exists. One definition, because the handler deciding
 * whether to APPEND and the repair deciding what a stranded row means both have
 * to agree on it exactly.
 *
 * Only the two values that mean "filed" say so, rather than everything that is
 * not `APPENDED_UID_NONE`. The two mistakes are not each other's equal: reading
 * a filed row as unfiled files a second copy the user then deletes, and reading
 * an unfiled row as filed drops the row of a delivered message that is in no
 * folder — the disappearance the whole repair exists to prevent (#824).
 */
export const isSentCopyFiled = (
	message: Pick<OutboxMessageItem, "appendedUid">,
): boolean =>
	message.appendedUid > 0 || message.appendedUid === APPENDED_UID_UNREPORTED;

/**
 * Whether a row still waits for the result of one claim: nothing ended the claim,
 * and no result is stored. `updateIfClaimed` has the same rule in its write.
 */
export const holdsClaim = (
	{ claimedAt, sentAt, status, updatedAt }: OutboxMessageItem,
	claim: number,
): boolean =>
	claimedAt === claim &&
	sentAt === undefined &&
	(status === OutboxMessageStatus.unfiled ||
		(status === OutboxMessageStatus.sending && updatedAt === claim));

/** Whether a send of this mail may have delivered it, so that another one can deliver it twice. */
export const mayHaveArrived = ({
	mayHaveArrivedAt,
	status,
}: Pick<OutboxMessageItem, "mayHaveArrivedAt" | "status">): boolean =>
	mayHaveArrivedAt !== undefined || status === OutboxMessageStatus.unfiled;

/** What the mail server's yes to one send says, for the row of that send. */
export interface AcceptedSend {
	/** The claim of that send, as `claimedAt` on the row. */
	claimedAt: number;
	sentAt: number;
	smtpMessageId?: string | undefined;
}

/**
 * The write that says a mail was sent. The send worker and the job that files the
 * copy both write it, with `updateIfClaimed`, so either one can be cut off.
 */
export const sentResult = (
	{ sentAt, smtpMessageId }: AcceptedSend,
	serverFilesCopy: boolean,
): UpdateOutboxMessageInput => ({
	status: OutboxMessageStatus.sent,
	sentAt,
	smtpMessageId,
	lastError: null,
	lastSmtpCode: null,
	...(serverFilesCopy && { appendedUid: APPENDED_UID_BY_SERVER }),
});

export interface OutboxMessageMove
	extends Pick<
		OutboxMessageItem,
		"outboxMessageId" | "accountId" | "fromAddress" | "messageIdValue"
	> {
	/** Every file the message was seen to hold. A key is where a kept one is now; the rest are dropped. */
	files: readonly { outboxAttachmentId: string; storageKey?: string }[];
}

/** A calendar message and the part it goes out with. */
export interface ScheduledOutboxMessageInput {
	message: CreateOutboxMessageInput;
	part: CreateOutboxSchedulingPartInput;
}

/**
 * Each write that gives a row a status also says what becomes of its claim, for
 * every method here:
 *
 * - `sending` is a claim. The write stores the `updatedAt` that it gives the row as
 *   `claimedAt` too, and removes `sentAt`, which can be there from an earlier send.
 * - `draft`, `queued`, `failed` and `blocked` end the claim: `claimedAt` goes.
 * - `unfiled` and `sent` leave it.
 *
 * And whether the mail may have arrived, in `mayHaveArrivedAt`:
 *
 * - `sending` stores the claim there too, unless something is there already.
 * - Only `updateIfClaimed` removes it, when that very claim was certainly refused.
 * - Any other status keeps it. A mail that leaves `unfiled` without one, which an
 *   older version can have written, gets its `createdAt`.
 *
 * A method that makes messages for an account throws `AccountRemovedError`, and
 * leaves none of them, when the person removed that account meanwhile.
 */
export interface IOutboxMessageRepository {
	create(input: CreateOutboxMessageInput): Promise<OutboxMessageItem>;
	/**
	 * The calendar messages of one save, in the order given: every one with its
	 * part, or none of them.
	 */
	createScheduled(
		messages: readonly ScheduledOutboxMessageInput[],
	): Promise<OutboxMessageItem[]>;
	/**
	 * Make a draft that its program gave a key, at most once for a person and a
	 * key. A repeat writes nothing: it answers with the message as it is now, or
	 * with `null` when no message has the id that the draft was made with.
	 */
	createOnce(
		input: CreateOutboxMessageInput,
		draftKey: string,
	): Promise<OutboxMessageItem | null>;
	/**
	 * `mode: "read"` (default) throws NotFoundError on a foreign message so a
	 * GET doesn't leak existence. `mode: "act"` throws ForbiddenError instead,
	 * for action verbs (PATCH/POST/DELETE) where the caller has already named
	 * the resource and the API contract says to explicitly deny rather than
	 * feign 404 — see ownedAccount / ownedMessages.
	 */
	get(
		accountConfigId: string,
		outboxMessageId: string,
		mode?: "read" | "act",
	): Promise<OutboxMessageItem>;
	get(
		accountConfigId: string,
		outboxMessageIds: string[],
	): Promise<OutboxMessageItem[]>;
	update(
		accountConfigId: string,
		outboxMessageId: string,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem>;
	/**
	 * Write `input` only while the row still holds `expected`, and answer `null`
	 * when it does not.
	 *
	 * Every status transition is a read the caller decided on followed by a
	 * write, and the SMTP worker or a second request can move the row between
	 * the two. Naming the status that decision was made against turns the write
	 * into a compare-and-set: an edit no longer pulls a row back out of `queued`
	 * while its send event is on the wire, and a settle no longer overwrites a
	 * status the worker has already reached. `null` is the caller's to read —
	 * a conflict for an action the user asked for, and nothing to do for a
	 * settle that has been overtaken.
	 */
	updateIfStatus(
		accountConfigId: string,
		outboxMessageId: string,
		expected: OutboxMessageItem["status"],
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null>;
	/**
	 * Write `input` only while the row is still the one that was `read`, and
	 * answer `null` when it is not.
	 *
	 * A status alone cannot name one send. A message that was claimed, settled
	 * and sent again by the person is at `sending` a second time, and the worker
	 * of the first send must not settle the second. `updatedAt` tells them apart:
	 * every write moves it forward, also when the clock stands still or goes back.
	 */
	updateIfUnchanged(
		accountConfigId: string,
		read: Pick<OutboxMessageItem, "outboxMessageId" | "status" | "updatedAt">,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null>;
	/**
	 * Write how the send of one claim ended, and answer `null` when the row is no
	 * longer of that claim or has its result already.
	 *
	 * The worker that sent the mail knows best, so this also takes the place of the
	 * "may have been sent" that another delivery wrote meanwhile. It writes only on
	 * a row with this `claimedAt` and without `sentAt`, at `unfiled`, or at
	 * `sending` with `updatedAt` still equal to `claimedAt`.
	 *
	 * `failed`, `blocked` and `queued` say that this send certainly delivered
	 * nothing. `queued` also gives the mail back to the job of the send, so it
	 * writes only at `sending`: the delivery that wrote `unfiled` ended that job.
	 */
	updateIfClaimed(
		accountConfigId: string,
		outboxMessageId: string,
		claimedAt: number,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null>;
	delete(accountConfigId: string, outboxMessageId: string): Promise<void>;
	/** With a status, a message that has another one by now stays, and so does one that may have arrived. */
	deleteMany(
		accountConfigId: string,
		outboxMessageIds: string[],
		status?: OutboxMessageItem["status"],
	): Promise<void>;
	listByAccount(
		accountId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<OutboxMessageItem>>;
	/**
	 * One keyset scan over several accounts, ordered globally by createdAt then
	 * outboxMessageId. The continuation token names a position in that single
	 * ordering rather than one position per account, so a second page stays
	 * coherent however the accounts' rows interleave.
	 *
	 * With `status` only the mail that has one of those when its page is read.
	 */
	listByAccounts(
		accountIds: string[],
		options?: {
			limit?: number;
			continuationToken?: string;
			status?: OutboxMessageItem["status"][];
		},
	): Promise<ResultList<OutboxMessageItem>>;
	listByStatus(
		accountId: string,
		status: OutboxMessageItem["status"],
	): Promise<OutboxMessageItem[]>;
	/**
	 * Give a message to another account, under a new id, with `input` and the rows
	 * of its files in the same write. An id belongs to one account for good:
	 * storage keys and open apps hold it.
	 *
	 * Answers `null` and changes nothing when the message changed since `read`, is
	 * on its way, may have arrived, or has a file that is not in `move.files`.
	 *
	 * Throws `AccountRemovedError` when the person removed that account meanwhile,
	 * and the message is still with the account that it was read from.
	 */
	moveToAccount(
		accountConfigId: string,
		read: OutboxMessageItem,
		move: OutboxMessageMove,
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null>;
}
