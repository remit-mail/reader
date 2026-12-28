import type {
	CanonicalMailboxRoleValue,
	FolderRoleUnresolvedReason,
} from "./folder-role.js";

export type { FolderRoleUnresolvedReason };

/**
 * The half of an error a client may read: a stable `code` it branches on and
 * string `details` it words its own prompt from. Opt-in — an error that
 * declares none keeps today's `{ message }` body, so no response gains a
 * shape the API never promised and no internal failure leaks its innards.
 */
export interface PublicApiError {
	code: string;
	/** What the person reads, when the error's own message says less. */
	message?: string;
	details?: Record<string, string>;
}

export const isPublicApiError = (value: unknown): value is PublicApiError => {
	if (typeof value !== "object" || value === null) return false;
	if (!("code" in value) || typeof value.code !== "string") return false;
	if ("message" in value && typeof value.message !== "string") return false;
	if (!("details" in value) || value.details === undefined) return true;
	if (typeof value.details !== "object" || value.details === null) return false;
	return Object.values(value.details).every(
		(detail) => typeof detail === "string",
	);
};

export class HTTPError extends Error {
	public statusCode = 500;
	publicApiError?: PublicApiError;
}

/**
 * Gives an error about a file the answer that its person reads, with the file's
 * name in it. Errors get logged, and there a file goes by its id: the error's
 * own message has the id, and a logger does not print this answer.
 */
export const withFileAnswer = <E extends HTTPError>(
	error: E,
	answer: PublicApiError & { message: string },
): E =>
	Object.defineProperty(error, "publicApiError", {
		value: answer,
		enumerable: false,
	});

/** The sentence for the person whose request ended in this error. */
export const answerOf = (error: unknown): string => {
	if (!(error instanceof Error)) return String(error);
	const answer = "publicApiError" in error ? error.publicApiError : undefined;
	return (isPublicApiError(answer) && answer.message) || error.message;
};

export class BadRequestError extends HTTPError {
	override name = "BadRequestError";
	public override statusCode = 400;
}

export class ClientError extends HTTPError {
	override name = "ClientError";
	public override statusCode = 401;
}

export class ForbiddenError extends HTTPError {
	override name = "ForbiddenError";
	public override statusCode = 403;
}

export class NotFoundError extends HTTPError {
	override name = "NotFoundError";
	public override statusCode = 404;
}

export class ConflictError extends HTTPError {
	override name = "ConflictError";
	public override statusCode = 409;
}

/** Somebody else changed the resource since the caller read it. */
export class PreconditionFailedError extends HTTPError {
	override name = "PreconditionFailedError";
	public override statusCode = 412;
}

/**
 * A destructive action refused because the role it needs is unresolved. The
 * client reads `code` and words its prompt from `details` — never from the
 * message — so the copy can change without breaking the branch, and the
 * account the prompt has to appoint a folder on travels with the refusal
 * (the delete endpoint's body carries no accountId).
 */
export class FolderRoleUnresolvedError extends ConflictError {
	override name = "FolderRoleUnresolvedError";

	constructor(
		message: string,
		role: CanonicalMailboxRoleValue,
		reason: FolderRoleUnresolvedReason,
		accountId: string,
	) {
		super(message);
		this.publicApiError = {
			code: "folder_role_unresolved",
			details: { role, reason, accountId },
		};
	}
}

/**
 * Another mail server or another login for sending was saved, or the separate
 * login removed, without the password for it. Its own code, so that the app can ask for the
 * password where the person is.
 */
export class AccountPasswordRequiredError extends BadRequestError {
	override name = "AccountPasswordRequiredError";

	constructor(login: string, host: string) {
		super(`Enter the password of ${login} for ${host}. Nothing was saved.`);
		this.publicApiError = { code: "account_password_required" };
	}
}

/**
 * A durable reference cannot be bound to a mailbox whose own mutation has not
 * settled. Its own code, because the role is not unresolved — the target is: the client words a
 * wait, not a retry. Clearing a role is never refused this way.
 *
 * **422, not 409**. 409 already means "this folder is being changed right
 * now, refresh"; this means "the folder you are pointing at has not settled
 * yet", which is a different sentence and a different remedy. The status is
 * what separates them for a client that reads no further.
 */
export class MailboxNotSettledError extends HTTPError {
	override name = "MailboxNotSettledError";
	public override statusCode = 422;

	constructor(message: string, mailboxId: string, syncStatus: string) {
		super(message);
		this.publicApiError = {
			code: "mailbox_not_settled",
			details: { mailboxId, syncStatus },
		};
	}
}

/**
 * Why the row's folder and uid do not name the same message. One value, because
 * one state produces it: a mutation is still in flight and the pair clears on
 * its own, so the client words a wait rather than a repair. A mutation that
 * gave up does not reach here — it hands the row back to a placement the server
 * confirmed first (docs/architecture/imap-mutations.md R3), which is a pair
 * every dependent mutation can act on.
 */
export type MessagePlacementUnsettledReason = "in_flight";

export class MessagePlacementUnsettledError extends ConflictError {
	override name = "MessagePlacementUnsettledError";

	constructor(
		message: string,
		accountId: string,
		messageId: string,
		reason: MessagePlacementUnsettledReason,
	) {
		super(message);
		this.publicApiError = {
			code: "message_placement_unsettled",
			details: { accountId, messageId, reason },
		};
	}
}

/**
 * The text of the message is still on its way from the mail server, so a draft
 * made now would leave without the original it claims to quote. Its own code,
 * because the same request succeeds once the text is stored.
 */
export class MessageTextPendingError extends ConflictError {
	override name = "MessageTextPendingError";

	constructor(messageId: string) {
		super(
			"The text of this message has not been fetched yet, so it cannot be quoted. Try again in a moment.",
		);
		this.publicApiError = {
			code: "message_text_pending",
			details: { messageId },
		};
	}
}

/**
 * A repeated create of a draft that is no longer there under the id it was made
 * with. Its own code, because nothing failed: the draft was sent, deleted or
 * moved to another account, and making it again would bring it back.
 */
export class DraftGoneError extends ConflictError {
	override name = "DraftGoneError";

	constructor() {
		super(
			"This draft was already saved, and it is no longer there: it was sent, deleted or moved to another account. Look in Drafts and Sent before you write it again.",
		);
		this.publicApiError = { code: "draft_gone" };
	}
}

export interface AttachmentName {
	outboxAttachmentId: string;
	filename: string;
}

/**
 * Storage stopped answering while a file was copied to a draft. Its own code,
 * because the draft is as it was and the same request can succeed.
 */
export class AttachmentNotCopiedError extends ConflictError {
	override name = "AttachmentNotCopiedError";

	constructor({ outboxAttachmentId, filename }: AttachmentName) {
		super(
			`Attachment ${outboxAttachmentId} could not be copied, because the storage stopped answering.`,
		);
		withFileAnswer(this, {
			code: "attachment_not_copied",
			message: `"${filename}" could not be copied, because the storage stopped answering. Try again.`,
			details: { filename },
		});
	}
}

/**
 * The row named a message the mail server no longer holds at that UID —
 * another client expunged it or moved it away. The row can stay in the list until
 * the next sync of the folder. Distinct from a plain
 * not-found so the client can say where the message went rather than
 * claiming the user deleted it.
 */
export class MessageGoneFromServerError extends NotFoundError {
	override name = "MessageGoneFromServerError";

	constructor(messageId: string) {
		super(
			"This message is no longer in its folder on the mail server. Another mail app may have moved or deleted it.",
		);
		this.publicApiError = {
			code: "message_gone_from_server",
			details: { messageId },
		};
	}
}

/**
 * A configuration import refused because this configuration is not empty
 * (#1021). The default is to refuse rather than to fold the file in: a person
 * importing over a configuration they forgot they had should hear about it
 * before anything moves. `details` counts what is already here, so the client
 * can say what would be merged, and the same request with `onExisting: merge`
 * goes through.
 */
export class ConfigNotEmptyError extends ConflictError {
	override name = "ConfigNotEmptyError";

	constructor(message: string, details: Record<string, string>) {
		super(message);
		this.publicApiError = { code: "config_not_empty", details };
	}
}

/**
 * A message exists but its body could not be fetched/parsed after every
 * body-sync retry was spent (issue #1270 / epic #1281 invariant 3). This is
 * distinct from `NotFoundError`: the message is real, but its content is
 * permanently unavailable — the client must show an explicit, actionable
 * error instead of retrying (no 202, no silent skip).
 */
export class UnrecoverableBodyError extends HTTPError {
	override name = "UnrecoverableBodyError";
	public override statusCode = 422;
}

/**
 * The host refused the work because a quota or platform limit was reached. The
 * host decides what counts: its port adapters translate their platform's limit
 * errors into this one, so the shared mapping answers 429 without reading a
 * message. The message is the host's, written for the person who hit the limit.
 */
export class HostRefusedError extends HTTPError {
	override name = "HostRefusedError";
	public override statusCode = 429;

	constructor(message: string, cause: unknown) {
		super(message, { cause });
		this.publicApiError = { code: "request_refused" };
	}
}

export class CreateFailedConflictError extends ConflictError {
	public override statusCode = 409;
	override name = "CreateFailedConflictError";
	constructor(resourceType: string, params: unknown) {
		super(
			`${resourceType} with properties "${JSON.stringify(params)}" already exists.`,
		);
	}
}

export class UnhandledError extends HTTPError {
	override name = "UnhandledError";
	public override statusCode = 500;
	override readonly cause: Error | undefined;

	constructor(message: string, cause?: Error) {
		super(message);
		this.message = message;
		if (cause) this.cause = cause;
	}

	toJSON() {
		return {
			message: this.message,
			cause: this.cause?.message,
			stack: this.cause?.stack || this.stack,
		};
	}
}

export class InternalServerError extends UnhandledError {
	override name = "InternalServerError";
	public override statusCode = 500;
}

/**
 * A repository lookup or write for a row that no longer exists rejects with a
 * `NotFoundError`, name-matched rather than by `instanceof`: the class crosses
 * the adapter boundary and an adapter may throw its own.
 *
 * A worker event that references a deliberately-deleted mailbox is completed or
 * moot work, never a transient fault: every redelivery re-throws the same
 * `NotFoundError`, and because the sync queues carry `MessageGroupId=accountId`
 * that permanently-failing head message stalls the whole account's per-group
 * FIFO. Handlers use this predicate to resolve such an event terminally (ack
 * with a WARN) instead of retrying forever (issues #287, #289, #290).
 *
 * An account that the person removed is not found either, and has a class of its
 * own.
 *
 * The guard is narrow on purpose: only a genuine not-found terminates. Real
 * IMAP/infra failures carry other errors and must still propagate to be retried.
 */
export const isNotFoundError = (error: unknown): boolean =>
	["NotFoundError", "AccountRemovedError"].includes(
		(error as { name?: string })?.name ?? "",
	);

export class MailSyncOffError extends BadRequestError {
	override name = "MailSyncOffError";

	constructor(message: string, accountId: string) {
		super(message);
		this.publicApiError = {
			code: "mail_sync_off",
			details: { accountId },
		};
	}
}

export class ForwardOriginalMissingError extends BadRequestError {
	override name = "ForwardOriginalMissingError";

	constructor(messageId: string) {
		super(
			"The forwarded mail is not completely in this draft, so it was not sent.",
		);
		this.publicApiError = {
			code: "forward_original_missing",
			details: { messageId },
		};
	}
}

/**
 * A write of a sign-in met another account than its caller had read, and wrote
 * nothing. The caller reads again and decides again.
 */
export class AccountOvertakenError extends ConflictError {
	override name = "AccountOvertakenError";

	constructor() {
		super("The account changed since it was read.");
	}
}

/**
 * A calendar commit met something else than its caller had read, and wrote
 * nothing. The caller reads again and decides again.
 */
export class CalendarOvertakenError extends ConflictError {
	override name = "CalendarOvertakenError";

	constructor(cause?: unknown) {
		super("The calendar changed since it was read.", { cause });
	}
}

/**
 * The person removed the account while a job or a request was writing for it, so
 * that must store nothing more: the clean-up may be over, and would not find it.
 */
export class AccountRemovedError extends NotFoundError {
	override name = "AccountRemovedError";

	constructor(accountId: string) {
		super(`Account not found: ${accountId}`);
	}
}

/**
 * The person removed the account or switched its mail off while a sync of it ran.
 * The sync ends there, and it is no failure.
 */
export const isSyncStopped = (
	error: unknown,
): error is AccountRemovedError | MailSyncOffError =>
	error instanceof AccountRemovedError || error instanceof MailSyncOffError;

/**
 * The holder of a mailbox lock renewed after its lease lapsed and another
 * holder took the lock, so it must stop before it writes beside that holder.
 */
export class LostLeaseError extends Error {
	override name = "LostLeaseError";

	constructor(mailboxId: string, eventName: string) {
		super(
			`lost the ${eventName} lease on mailbox ${mailboxId}: another holder took it after it lapsed`,
		);
	}
}
