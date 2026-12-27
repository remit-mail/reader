import type {
	AcceptedSend,
	AccountItem,
	OutboxMessageItem,
	QueueProducer,
	UpdateOutboxMessageInput,
} from "@remit/data-ports";
import { holdsClaim, sentResult } from "@remit/data-ports";
import { signInProviderOf } from "@remit/data-ports/account-sign-in";
import {
	AccountOvertakenError,
	isNotFoundError,
} from "@remit/data-ports/errors";
import { deriveAddressId, deriveMessageId } from "@remit/data-ports/id";
import { ConnectionState, OutboxMessageStatus } from "@remit/domain-enums";
import { createLogger, type MailFailureKind } from "@remit/logger";
import {
	type AccessTokenService,
	type ProviderList,
	providerByKey,
} from "@remit/mail-oauth-service";
// Subpath import, not the package root: the root barrel re-exports the whole
// IMAP sync surface (mailbox/flag/message sync, snippet/heuristics text
// processing), which drags `natural` and friends into a bundle that only
// ever calls resolveConnectionCredentials.
import {
	hasSignInEnded,
	hasStoredCredential,
	PASSWORD_NEEDED_TO_SEND,
	resolveConnectionCredentials,
	updateConnectionState,
} from "@remit/mailbox-service/account-credentials";
import {
	contentHasher,
	SENT_COPY_HEADERS,
} from "@remit/mailbox-service/content-hash";
import { inTurn } from "@remit/mailbox-service/in-turn";
import {
	loadOutboxAttachmentContents,
	OutboxAttachmentUnavailableError,
} from "@remit/mailbox-service/outbox-attachment-content";
import type { SecretsService } from "@remit/secrets-service";
import {
	buildMailMessage,
	type SendResult,
	SmtpConnectionError,
	type SmtpGetSocket,
	StartTlsMissingError,
	sendMail,
} from "@remit/smtp-service";
import type { AppendSentMessageEvent, SendMessageEvent } from "../events.js";
import type { SmtpDataPorts } from "../ports.js";
import type { AttachmentReader } from "./attachment-storage.js";
import {
	type EngagementCounterDeps,
	writeEngagementCounters,
} from "./engagement-counters.js";
import {
	resolveSmtpConfig,
	type SmtpCredentials,
} from "./resolve-smtp-config.js";
import type { SendTurns } from "./send-turns.js";

export interface SendMessageContext {
	ports: SmtpDataPorts;
	secrets: SecretsService;
	storage: AttachmentReader;
	messageManagement: QueueProducer<AppendSentMessageEvent>;
	tokenService: AccessTokenService;
	providers: ProviderList;
	getSocket: SmtpGetSocket;
	maxAttempts: number;
	turns: SendTurns;
	recordSmtpFailure: (kind: MailFailureKind) => void;
}

const log = createLogger();

const nullIfNotFound = (error: unknown): null => {
	if (isNotFoundError(error)) return null;
	throw error;
};

const engagementDeps = (ports: SmtpDataPorts): EngagementCounterDeps => ({
	resolveAddressId: deriveAddressId,
	incrementOutboundCount: (accountConfigId, addressId, now) =>
		ports.address.incrementOutboundCount(accountConfigId, addressId, now),
	incrementReplyCount: (accountConfigId, addressId, now) =>
		ports.address.incrementReplyCount(accountConfigId, addressId, now),
	findMessageByHeader: (accountId, messageIdHeader) =>
		ports.message
			.get(deriveMessageId(accountId, messageIdHeader))
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return null;
				throw error;
			}),
	getEnvelopeFromEmail: async (messageId) => {
		const data = await ports.envelope
			.getMessageData(messageId)
			.catch((error: unknown) => {
				if (isNotFoundError(error)) return null;
				throw error;
			});
		if (!data) return null;
		const fromEntry = data.envelopeAddress.find(
			(addr) => addr.addressRole === "from",
		);
		return fromEntry?.normalizedEmail ?? null;
	},
});

const emitAppendSentMessage = (
	ctx: SendMessageContext,
	accountId: string,
	outboxMessageId: string,
	accepted: AcceptedSend,
	filedContentHash?: string,
): Promise<void> =>
	ctx.messageManagement.send({
		body: {
			type: "APPEND_SENT_MESSAGE",
			accountId,
			outboxMessageId,
			accepted,
			...(filedContentHash && { filedContentHash }),
			eventId: `${outboxMessageId}-${accepted.claimedAt}`,
			timestamp: Date.now(),
		},
	});

/** Whether the server that this account sends through files a copy in Sent. */
const savesSentCopy = async (
	providers: ProviderList,
	account: AccountItem,
): Promise<boolean> => {
	const key = signInProviderOf(account);
	if (!key) return false;
	const { provider } = await providerByKey(providers, key);
	return provider.mail?.savesSentCopy ?? false;
};

const UNFILED_NOT_QUEUED =
	"This message was sent, but remit couldn't store a copy in Sent. You don't need to send it again.";

/**
 * Every re-auth branch settles the row with this, because the row is the only
 * place the user learns the send stopped: `blocked` shows its reason and offers
 * no Retry, and a retry cannot succeed until the account is reconnected.
 */
const REAUTH_REQUIRED =
	"This account needs to be reconnected before it can send. Open Settings → Accounts and choose Reconnect, then send this message again.";

const UNFILED_CONNECTION_LOST =
	"The connection to the mail server dropped during the send, so this message may already have been delivered. Check with the recipient before sending it again.";

/**
 * Why a message stopped at its files, in words the Outbox can show. A `failed`
 * row can be edited, sent again and discarded (#933), so the sentence names
 * the file and what to do about it.
 */
const attachmentFailureReason = (error: unknown): string =>
	error instanceof OutboxAttachmentUnavailableError
		? `"${error.filename}" could not be read, so this message was not sent. Remove it, attach it again, and send.`
		: "The files on this message could not be read, so it was not sent. Send it again.";

const UNFILED_SEND_STOPPED =
	"Sending stopped before the result was stored, so this message may already have been delivered. Check with the recipient before sending it again.";

const FAILED_BEFORE_SENDING =
	"Something went wrong before this message could be sent, so it was not sent. Send it again.";

const UNREACHABLE =
	"Remit couldn't connect to the mail server. Send this message again later.";

const UNAVAILABLE =
	"The mail server can't take this message right now. Send it again later.";

const SIGN_IN_REFUSED =
	"The mail server refused the sign-in. Check the password of this account in Settings, then send this message again.";

/** Why nothing of a message left. The system code is for the log. */
const connectionFailureReason = (error: SmtpConnectionError): string => {
	if (error instanceof StartTlsMissingError) return error.message;
	const { kind, response } = error;
	if (!response) return kind === "auth" ? SIGN_IN_REFUSED : UNREACHABLE;
	return `${kind === "auth" ? SIGN_IN_REFUSED : UNAVAILABLE} The server said: ${response}`;
};

const refusalReason = ({ response, isTransient }: SendResult): string => {
	if (!response) return FAILED_BEFORE_SENDING;
	return isTransient
		? `${UNAVAILABLE} The server said: ${response}`
		: `The mail server refused this message: ${response}`;
};

/**
 * Write how a message stands, and throw when its row changed since it was read.
 *
 * A delivery may only end its job on what the row says. Another one can be busy
 * with the same message, and when that one gives it back, it counts on this job to
 * be offered again.
 */
const settle = async (
	{ outboxMessage }: Pick<SmtpDataPorts, "outboxMessage">,
	read: OutboxMessageItem,
	input: UpdateOutboxMessageInput,
): Promise<OutboxMessageItem> => {
	const settled = await outboxMessage.updateIfUnchanged(
		read.accountConfigId,
		read,
		input,
	);
	if (settled) return settled;
	throw new Error(
		`Outbox message ${read.outboxMessageId} changed while its job was handled`,
	);
};

/** Another write ended the claim of a send before its mail was whole. */
class ClaimLostError extends Error {}

/**
 * Settle a message that another delivery has claimed. That one was cut off, or it
 * is still sending: nothing here can tell. So the message may have been sent. When
 * the other delivery is still there, it corrects this, because it keeps its claim.
 */
const settleAsMaybeSent = async (
	{ ports }: Pick<SendMessageContext, "ports">,
	outbox: OutboxMessageItem,
): Promise<void> => {
	await settle(ports, outbox, {
		status: OutboxMessageStatus.unfiled,
		lastError: UNFILED_SEND_STOPPED,
	});
	log.warn(
		{ outboxMessageId: outbox.outboxMessageId },
		"Another delivery claimed this message and stored no result yet; it may have been delivered",
	);
};

export const handleSendMessage = (
	event: SendMessageEvent,
	ctx: SendMessageContext,
	receiveCount: number,
): Promise<void> =>
	inTurn(ctx.turns, event.outboxMessageId, () =>
		sendQueued(event, ctx, receiveCount).catch((error: unknown) => {
			// The person signed in again meanwhile, and nothing left yet.
			if (!(error instanceof AccountOvertakenError)) throw error;
			return sendQueued(event, ctx, receiveCount);
		}),
	);

/**
 * Settle the message of a job the queue gave up on. No other delivery comes, so
 * a message still waiting for one would wait for good.
 *
 * A job without `rowUpdatedAt` is from an older version. That one could put a
 * message back to `queued` after an earlier delivery had got through, so there
 * `queued` doesn't say that the message was not sent.
 */
export const handleDeadSendMessage = (
	event: SendMessageEvent,
	ctx: Pick<SendMessageContext, "ports" | "turns">,
): Promise<void> =>
	inTurn(ctx.turns, event.outboxMessageId, async () => {
		const { ports } = ctx;
		const account = await ports.account
			.get(event.accountId)
			.catch(nullIfNotFound);
		if (!account) return;
		const outbox = await readOrdered(event, account.accountConfigId, ports);
		if (
			outbox?.status === OutboxMessageStatus.sending ||
			(outbox?.status === OutboxMessageStatus.queued &&
				event.rowUpdatedAt === undefined)
		) {
			await settleAsMaybeSent(ctx, outbox);
			return;
		}
		if (outbox?.status !== OutboxMessageStatus.queued) return;
		await settle(ports, outbox, {
			status: OutboxMessageStatus.failed,
			lastError: FAILED_BEFORE_SENDING,
		});
		log.warn(
			{ outboxMessageId: outbox.outboxMessageId },
			"The queue gave up on a message that was never sent; settling as failed",
		);
	});

/**
 * The row as this job's order leaves it.
 *
 * Send puts the job on the queue first and writes `queued` second. So a delivery
 * can come before that write, and the write never comes when the process stopped
 * in between. While the row is still the one the job was ordered on, nothing has
 * happened to the message since, and the worker writes `queued` itself. Any other
 * write means that the order was carried out, or that the person changed their
 * mind, and then only the status counts.
 */
const readOrdered = async (
	{ outboxMessageId, rowUpdatedAt }: SendMessageEvent,
	accountConfigId: string,
	{ outboxMessage }: Pick<SmtpDataPorts, "outboxMessage">,
): Promise<OutboxMessageItem | null> => {
	const read = () =>
		outboxMessage.get(accountConfigId, outboxMessageId).catch(nullIfNotFound);
	const outbox = await read();
	if (!outbox || outbox.updatedAt !== rowUpdatedAt) return outbox;
	const queued = await outboxMessage.updateIfUnchanged(
		accountConfigId,
		outbox,
		{ status: OutboxMessageStatus.queued, lastError: null },
	);
	return queued ?? read();
};

const sendQueued = async (
	event: SendMessageEvent,
	ctx: SendMessageContext,
	receiveCount: number,
): Promise<void> => {
	const { outboxMessageId, accountId } = event;
	const { ports } = ctx;

	log.info({ outboxMessageId, accountId }, "Processing send message event");

	// Load the account first: its accountConfigId scopes every outbox lookup and
	// update. The worker's tenant comes from the account it loads by accountId,
	// never off the outbox row it fetches.
	const [account] = await ports.account.get([accountId]);
	if (!account) {
		log.info({ accountId }, "Account removed, dropping send event");
		return;
	}
	const { accountConfigId } = account;

	const outbox = await readOrdered(event, accountConfigId, ports);
	if (!outbox) {
		log.info({ outboxMessageId }, "Outbox row is already gone, skipping");
		return;
	}

	if (outbox.status === OutboxMessageStatus.sending) {
		await settleAsMaybeSent(ctx, outbox);
		return;
	}
	// Only `queued` is an order to send. A row at `draft` is one the user pulled
	// back into the composer, and every other state was settled.
	if (outbox.status !== OutboxMessageStatus.queued) {
		log.info(
			{ outboxMessageId, status: outbox.status },
			"Message is not queued, skipping",
		);
		return;
	}

	const blockedOnReauth = {
		status: OutboxMessageStatus.blocked,
		lastError: REAUTH_REQUIRED,
	};

	// Tombstone fence: drop events for deleted accounts (#228)
	if (account.deletedAt) {
		log.info(
			{ accountId, deletedAt: account.deletedAt },
			"Account deleted, dropping send event",
		);
		return;
	}

	// Reauth fence: skip accounts that need re-authentication. No SMTP traffic
	// until the user re-auths (mirrors the IMAP reauth/ACK contract, #472).
	if (account.connectionState === "reauth_required") {
		await settle(ports, outbox, blockedOnReauth);
		log.info(
			{ accountId, connectionState: account.connectionState },
			"Account requires reauth, blocking the message",
		);
		return;
	}

	// Resolve credentials. On a terminal OAuth auth failure (token revoked),
	// flip the account to reauth_required and ACK — do not retry. Transient /
	// config failures rethrow for SQS retry/backoff.
	let credentials: SmtpCredentials | undefined;
	let refreshTokenHash = account.oauthRefreshTokenHash;
	try {
		const resolution = await resolveConnectionCredentials(account, {
			secrets: ctx.secrets,
			tokenService: ctx.tokenService,
			accounts: ports.account,
		});
		if (resolution.status === "missing") {
			// Terminal, never a retry (issue #1120). The account still sends if it
			// carries an SMTP-specific credential of its own, so this hands
			// resolveSmtpConfig no credential and lets it decide; where there is
			// none either, the send settles `blocked` below.
			log.warn(
				{
					accountId,
					reason: resolution.reason,
					connectionState: resolution.terminalState,
				},
				"Account stores no credential",
			);
			await updateConnectionState(
				ports.account,
				accountId,
				refreshTokenHash,
				resolution.terminalState,
			);
			if (resolution.terminalState === ConnectionState.ReauthRequired) {
				await settle(ports, outbox, blockedOnReauth);
				return;
			}
		} else {
			credentials = resolution.credentials;
			refreshTokenHash = resolution.refreshTokenHash;
		}
	} catch (err) {
		if (hasSignInEnded(err)) {
			log.warn(
				{ accountId, errorKind: err.error.kind, errorCode: err.error.code },
				"OAuth token revoked; marking account reauth_required",
			);
			await updateConnectionState(
				ports.account,
				accountId,
				undefined,
				"reauth_required",
			);
			await settle(ports, outbox, blockedOnReauth);
			return; // ACK — do not retry
		}
		if (err instanceof SmtpConnectionError && err.kind === "auth") {
			// Only OAuth accounts have a re-auth recovery path. For password
			// accounts, rethrow to preserve pre-PR batch-item-failure behaviour.
			if (!signInProviderOf(account)) {
				throw err;
			}
			log.warn(
				{ accountId, errorKind: err.kind, error: err.message },
				"SMTP auth rejected; marking account reauth_required",
			);
			await updateConnectionState(
				ports.account,
				accountId,
				refreshTokenHash,
				"reauth_required",
				err.message,
			);
			await settle(ports, outbox, blockedOnReauth);
			return; // ACK — do not retry
		}
		throw err;
	}
	const resolved = await resolveSmtpConfig(account, ctx.secrets, credentials);
	if (!resolved.ok) {
		// `blocked` is distinct from `failed`: no auto-retry — the user has to
		// reconfigure the account first (issue #192).
		const blocked = await settle(ports, outbox, {
			status: OutboxMessageStatus.blocked,
			lastError: resolved.reason,
		});
		log.error({ accountId, reason: resolved.reason }, "SMTP not configured");
		if (resolved.reason !== PASSWORD_NEEDED_TO_SEND) return;
		// Saving the password sends the messages that are `blocked` by then. A
		// password saved right before this write has not seen this one, and neither
		// has a sign-in that took the place of the password.
		const saved = await ports.account.get(accountId);
		if (!saved.smtpPasswordHash && !hasStoredCredential(saved)) return;
		await ports.outboxMessage.updateIfUnchanged(accountConfigId, blocked, {
			status: OutboxMessageStatus.queued,
			lastError: null,
		});
		return sendQueued(event, ctx, receiveCount);
	}
	const smtpConfig = { ...resolved.config, getSocket: ctx.getSocket };

	// Below the budget a storage hiccup is retried like any other; at it the
	// record would dead-letter with the row at `queued`, which can be neither
	// sent again nor discarded (#845.8), so the row settles `failed` instead.
	const attachments = await loadOutboxAttachmentContents(
		{ attachments: ports.outboxAttachment, storage: ctx.storage },
		{ accountConfigId, accountId: account.accountId, outboxMessageId },
		Math.floor(Date.now() / 1000),
	).catch(async (error: unknown) => {
		if (receiveCount < ctx.maxAttempts) throw error;
		log.error(
			{ outboxMessageId, receiveCount, error: String(error) },
			"Attachments could not be loaded; settling the row as failed",
		);
		await settle(ports, outbox, {
			status: OutboxMessageStatus.failed,
			lastError: attachmentFailureReason(error),
		});
		return null;
	});
	if (attachments === null) return;

	const filesCopy = await savesSentCopy(ctx.providers, account);
	const content = filesCopy ? contentHasher(SENT_COPY_HEADERS) : undefined;
	const message = buildMailMessage(
		outbox,
		attachments,
		await ports.outboxSchedulingPart.find(outboxMessageId),
	);

	// The claim, and the last thing before the message goes out. It holds only
	// for the row this message was built from, so one delivery wins it, in this
	// process or in another. From here on every settle names the claim, and only a
	// message that certainly did not leave gives it back.
	const { updatedAt: claimedAt } = await settle(ports, outbox, {
		status: OutboxMessageStatus.sending,
	});
	const settleClaim = (
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null> =>
		ports.outboxMessage.updateIfClaimed(
			accountConfigId,
			outboxMessageId,
			claimedAt,
			input,
		);
	// For a message that certainly did not leave: whether this job sends it later.
	// Below the budget the queue still owes the job a delivery, unless one came
	// during the send. That one wrote to the row and ended the job.
	const giveBack = async (): Promise<boolean> =>
		receiveCount < ctx.maxAttempts &&
		(await settleClaim({ status: OutboxMessageStatus.queued })) !== null;

	// Once the end of the mail is out it can't be taken back. So a send whose claim
	// is over by then stops, and what the person did meanwhile counts.
	const keepsClaim = async (): Promise<void> => {
		const row = await ports.outboxMessage
			.get(accountConfigId, outboxMessageId)
			.catch(nullIfNotFound);
		if (!row || !holdsClaim(row, claimedAt)) throw new ClaimLostError();
	};

	log.info(
		{ outboxMessageId, to: outbox.toAddresses, subject: outbox.subject },
		"Sending message via SMTP",
	);
	let result: SendResult;
	try {
		result = await sendMail(smtpConfig, message, content?.add, keepsClaim);
	} catch (err) {
		// The write that ended the claim says how the message stands, so this
		// delivery has nothing to add and nothing to do again.
		if (err instanceof ClaimLostError) {
			log.warn(
				{ outboxMessageId },
				"The claim ended before the whole message was sent; stopped",
			);
			return;
		}
		// A terminal SMTP auth rejection (e.g. expired OAuth token surfaced at
		// connect time) flips the account to reauth_required and ACKs.
		// Only OAuth accounts have a re-auth recovery path.
		if (
			err instanceof SmtpConnectionError &&
			err.kind === "auth" &&
			signInProviderOf(account)
		) {
			log.warn(
				{ accountId, errorKind: err.kind, error: err.message },
				"SMTP auth rejected during send; marking account reauth_required",
			);
			const settled = await updateConnectionState(
				ports.account,
				accountId,
				refreshTokenHash,
				"reauth_required",
				err.message,
			).then(
				() => blockedOnReauth,
				async (error: unknown) => {
					if (!(error instanceof AccountOvertakenError)) throw error;
					// The server refused the login, so nothing left, and this delivery goes
					// on with the new sign-in. Not when another delivery ended the job.
					const queued = await settleClaim({
						status: OutboxMessageStatus.queued,
					});
					if (queued) throw error;
					return {
						status: OutboxMessageStatus.failed,
						lastError: FAILED_BEFORE_SENDING,
					};
				},
			);
			await settleClaim(settled);
			return; // ACK — do not retry
		}
		// Once the whole message is written the server may hold a copy, so a
		// redelivery or a Retry could deliver it twice.
		if (err instanceof SmtpConnectionError) {
			const canPassLater =
				!err.afterData && !(err instanceof StartTlsMissingError);
			if (canPassLater && (await giveBack())) throw err;
			const settled = err.afterData
				? {
						status: OutboxMessageStatus.unfiled,
						lastError: UNFILED_CONNECTION_LOST,
					}
				: {
						status: OutboxMessageStatus.failed,
						lastError: connectionFailureReason(err),
					};
			await settleClaim(settled);
			// Terminal and never re-thrown, so the handler-outcome series
			// records this record as a success. Counted here or it is invisible.
			ctx.recordSmtpFailure(err.kind);
			log.error(
				{
					outboxMessageId,
					errorKind: err.kind,
					error: err.message,
					receiveCount,
					status: settled.status,
				},
				"SMTP connection failed; settling the row",
			);
			return; // ACK — settled terminal, no more retries
		}
		// The claim could not be read, so the end of the message never went out.
		if (await giveBack()) throw err;
		await settleClaim({
			status: OutboxMessageStatus.failed,
			lastError: FAILED_BEFORE_SENDING,
		});
		log.error(
			{ outboxMessageId, receiveCount, error: String(err) },
			"The claim could not be read before the end of the message; settling as failed",
		);
		return;
	}

	if (result.success) {
		const accepted: AcceptedSend = {
			claimedAt,
			sentAt: Date.now(),
			smtpMessageId: result.messageId,
		};
		// The job goes first, because it carries the result. A send that is cut off
		// after this still ends as sent, by the job. The other way round a cut-off
		// would leave the row at `sent`, which the Outbox hides, without a copy in
		// Sent. When the queue takes no job, this write is the only one that knows.
		const isQueued = await emitAppendSentMessage(
			ctx,
			accountId,
			outboxMessageId,
			accepted,
			content?.digest(),
		).then(
			() => true,
			(error: unknown) => {
				log.error(
					{ outboxMessageId, error: String(error) },
					filesCopy
						? "Failed to enqueue the search for the copy in Sent; the row stays sent"
						: "Failed to enqueue APPEND_SENT_MESSAGE; settling the row as unfiled",
				);
				return false;
			},
		);
		const sent = sentResult(accepted, filesCopy);
		await settleClaim(
			isQueued || filesCopy
				? sent
				: {
						...sent,
						status: OutboxMessageStatus.unfiled,
						lastError: UNFILED_NOT_QUEUED,
					},
		);
		log.info(
			{ outboxMessageId, smtpMessageId: result.messageId },
			"Message sent successfully",
		);

		await writeEngagementCounters(
			outbox,
			{ accountConfigId, accountId: account.accountId },
			engagementDeps(ports),
			log,
		).catch((error: unknown) => {
			log.warn(
				{ outboxMessageId, error: String(error) },
				"Failed to write engagement counters (best-effort)",
			);
		});
		return;
	}

	if (result.isTransient) {
		// A 4xx from the server is retried on SQS redelivery the same way a
		// connection failure is above; once the queue's own budget runs out
		// this settles the row at `failed` rather than leaving it at `queued`
		// forever once the record dead-letters (issue #951).
		if (await giveBack()) {
			log.warn(
				{
					outboxMessageId,
					smtpCode: result.smtpCode,
					error: result.error?.message,
				},
				"Transient failure, will retry",
			);
			throw new Error(`SMTP transient error: ${result.error?.message}`);
		}

		await settleClaim({
			status: OutboxMessageStatus.failed,
			lastError: refusalReason(result),
			lastSmtpCode: result.smtpCode,
		});
		// Terminal and never re-thrown, so the handler-outcome series records
		// this record as a success. Counted here or it is invisible.
		ctx.recordSmtpFailure("other");
		log.error(
			{
				outboxMessageId,
				smtpCode: result.smtpCode,
				error: result.error?.message,
				receiveCount,
			},
			"Transient failure retry exhausted; settling as failed",
		);
		return;
	}

	// Permanent failure - mark as failed, don't throw (no retry)
	await settleClaim({
		status: OutboxMessageStatus.failed,
		lastError: refusalReason(result),
		lastSmtpCode: result.smtpCode,
	});
	log.error(
		{
			outboxMessageId,
			smtpCode: result.smtpCode,
			error: result.error?.message,
		},
		"Permanent failure",
	);
};
