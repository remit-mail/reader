import type {
	AccountItem,
	OutboxMessageItem,
	QueueProducer,
	UpdateOutboxMessageInput,
} from "@remit/data-ports";
import { APPENDED_UID_BY_SERVER } from "@remit/data-ports";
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
	isClientRefused,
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
	filedContentHash?: string,
): Promise<void> =>
	ctx.messageManagement.send({
		body: {
			type: "APPEND_SENT_MESSAGE",
			accountId,
			outboxMessageId,
			...(filedContentHash && { filedContentHash }),
			eventId: crypto.randomUUID(),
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
	"Sent, but not filed: the copy for the Sent folder could not be queued.";

/**
 * Every re-auth branch settles the row with this, because the row is the only
 * place the user learns the send stopped: `blocked` shows its reason and offers
 * no Retry, and a retry cannot succeed until the account is reconnected.
 */
const REAUTH_REQUIRED =
	"This account needs to be reconnected before it can send. Open Settings → Accounts and choose Reconnect, then send this message again.";

const UNFILED_CONNECTION_LOST =
	"The connection to the outgoing server dropped during the send, so this message may already have been delivered. Check with the recipient before sending it again.";

/**
 * Why a message stopped at its files, in words the Outbox can show. A `failed`
 * row can be edited, sent again and discarded (#933), so the sentence names
 * the file and what to do about it.
 */
const attachmentFailureReason = (error: unknown): string =>
	error instanceof OutboxAttachmentUnavailableError
		? `${error.answer}, so this message was not sent. Remove "${error.filename}", attach it again, and send.`
		: `The files on this message could not be read (${error instanceof Error ? error.message : String(error)}), so it was not sent. Send it again.`;

const UNFILED_SEND_STOPPED =
	"Sending stopped before the result was stored, so this message may already have been delivered. Check with the recipient before sending it again.";

const FAILED_BEFORE_SENDING =
	"Something went wrong before this message could be sent, so it was not sent. Send it again.";

/**
 * Settle a send that ended without a result. Only inside the message's turn:
 * there a row at `sending` means that its worker stopped, and only the person
 * can find out whether the message arrived.
 */
const settleAsMaybeSent = async (
	{ ports }: Pick<SendMessageContext, "ports">,
	outbox: OutboxMessageItem,
): Promise<void> => {
	await ports.outboxMessage.updateIfUnchanged(outbox.accountConfigId, outbox, {
		status: OutboxMessageStatus.unfiled,
		lastError: UNFILED_SEND_STOPPED,
	});
	log.warn(
		{ outboxMessageId: outbox.outboxMessageId },
		"Sending stopped without a result; the message may have been delivered",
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
		await ports.outboxMessage.updateIfUnchanged(
			account.accountConfigId,
			outbox,
			{ status: OutboxMessageStatus.failed, lastError: FAILED_BEFORE_SENDING },
		);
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

	const settleBlockedOnReauth = async (
		read: OutboxMessageItem = outbox,
	): Promise<void> => {
		await ports.outboxMessage.updateIfUnchanged(accountConfigId, read, {
			status: OutboxMessageStatus.blocked,
			lastError: REAUTH_REQUIRED,
		});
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
		await settleBlockedOnReauth();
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
				await settleBlockedOnReauth();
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
			await settleBlockedOnReauth();
			return; // ACK — do not retry
		}
		if (isClientRefused(err)) {
			log.error(
				{
					alert: "sign_in_client_refused",
					accountId,
					errorCode: err.error.code,
				},
				"The provider refuses this instance's sign-in client; the sign-in stays",
			);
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
			await settleBlockedOnReauth();
			return; // ACK — do not retry
		}
		throw err;
	}
	const resolved = await resolveSmtpConfig(account, ctx.secrets, credentials);
	if (!resolved.ok) {
		// `blocked` is distinct from `failed`: no auto-retry — the user has to
		// reconfigure the account first (issue #192).
		const blocked = await ports.outboxMessage.updateIfUnchanged(
			accountConfigId,
			outbox,
			{ status: OutboxMessageStatus.blocked, lastError: resolved.reason },
		);
		log.error({ accountId, reason: resolved.reason }, "SMTP not configured");
		if (!blocked || resolved.reason !== PASSWORD_NEEDED_TO_SEND) return;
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
		await ports.outboxMessage.updateIfUnchanged(accountConfigId, outbox, {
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
	// for the row this message was built from, so one delivery wins it. From here
	// on the row is this worker's: every settle names the claim, and only a
	// message that certainly did not leave gives it back.
	const claim = await ports.outboxMessage.updateIfUnchanged(
		accountConfigId,
		outbox,
		{ status: OutboxMessageStatus.sending },
	);
	if (!claim) {
		throw new Error(
			`Outbox message ${outboxMessageId} changed while its send was prepared`,
		);
	}
	const settleClaim = (
		input: UpdateOutboxMessageInput,
	): Promise<OutboxMessageItem | null> =>
		ports.outboxMessage.updateIfUnchanged(accountConfigId, claim, input);
	// Below the budget the queue still owes this job a delivery.
	const isOfferedAgain = receiveCount < ctx.maxAttempts;

	log.info(
		{ outboxMessageId, to: outbox.toAddresses, subject: outbox.subject },
		"Sending message via SMTP",
	);
	let result: SendResult;
	try {
		result = await sendMail(smtpConfig, message, content?.add);
	} catch (err) {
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
			await updateConnectionState(
				ports.account,
				accountId,
				refreshTokenHash,
				"reauth_required",
				err.message,
			).catch(async (error: unknown) => {
				// The server refused the login, so the message is still here for the
				// sign-in that the account has now.
				if (error instanceof AccountOvertakenError) {
					await settleClaim({ status: OutboxMessageStatus.queued });
				}
				throw error;
			});
			await settleBlockedOnReauth(claim);
			return; // ACK — do not retry
		}
		// Once the whole message is written the server may hold a copy, so a
		// redelivery or a Retry could deliver it twice.
		if (err instanceof SmtpConnectionError) {
			if (!err.afterData && isOfferedAgain) {
				await settleClaim({ status: OutboxMessageStatus.queued });
				throw err;
			}
			const settled = err.afterData
				? {
						status: OutboxMessageStatus.unfiled,
						lastError: `${UNFILED_CONNECTION_LOST} (${err.message})`,
					}
				: { status: OutboxMessageStatus.failed, lastError: err.message };
			await settleClaim(settled);
			// Terminal and never re-thrown, so the handler-outcome series
			// records this record as a success. Counted here or it is invisible.
			ctx.recordSmtpFailure(err.kind);
			log.error(
				{
					outboxMessageId,
					errorKind: err.kind,
					receiveCount,
					status: settled.status,
				},
				"SMTP connection failed; settling the row",
			);
			return; // ACK — settled terminal, no more retries
		}
		throw err;
	}

	if (result.success) {
		const sent = await settleClaim({
			status: OutboxMessageStatus.sent,
			sentAt: Date.now(),
			smtpMessageId: result.messageId,
			lastError: null,
			lastSmtpCode: null,
			...(filesCopy && { appendedUid: APPENDED_UID_BY_SERVER }),
		});
		if (!sent) {
			log.warn(
				{ outboxMessageId, smtpMessageId: result.messageId },
				"Message sent, but its row was settled in the meantime",
			);
			return;
		}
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

		// The filing is what deletes this row, so an enqueue that never lands
		// leaves it at `sent` — a delivered message the Outbox hides and no Sent
		// folder holds. Settle it here instead: the send itself is done, so
		// throwing would only redeliver an event that cannot re-send. When the
		// server files the copy itself nothing is missing, and the row stays sent.
		await emitAppendSentMessage(
			ctx,
			accountId,
			outboxMessageId,
			content?.digest(),
		).catch(async (error: unknown) => {
			log.error(
				{ outboxMessageId, error: String(error) },
				filesCopy
					? "Failed to enqueue the search for the copy in Sent; the row stays sent"
					: "Failed to enqueue APPEND_SENT_MESSAGE; settling the row as unfiled",
			);
			if (filesCopy) return;
			await ports.outboxMessage.updateIfUnchanged(accountConfigId, sent, {
				status: OutboxMessageStatus.unfiled,
				lastError: UNFILED_NOT_QUEUED,
			});
		});
		return;
	}

	if (result.isTransient) {
		// A 4xx from the server is retried on SQS redelivery the same way a
		// connection failure is above; once the queue's own budget runs out
		// this settles the row at `failed` rather than leaving it at `queued`
		// forever once the record dead-letters (issue #951).
		if (isOfferedAgain) {
			log.warn(
				{
					outboxMessageId,
					smtpCode: result.smtpCode,
					error: result.error?.message,
				},
				"Transient failure, will retry",
			);
			await settleClaim({ status: OutboxMessageStatus.queued });
			throw new Error(`SMTP transient error: ${result.error?.message}`);
		}

		await settleClaim({
			status: OutboxMessageStatus.failed,
			lastError: result.error?.message,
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
		lastError: result.error?.message,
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
