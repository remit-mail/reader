import {
	APPENDED_UID_NONE,
	APPENDED_UID_UNREPORTED,
	type IOutboxMessageRepository,
	isSentCopyFiled,
	type OutboxMessageItem,
	sentResult,
} from "@remit/data-ports";
import { signInProviderOf } from "@remit/data-ports/account-sign-in";
import { isNotFoundError } from "@remit/data-ports/errors";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { providerByKey } from "@remit/mail-oauth-service";
import { serverResponseText } from "@remit/mailbox-service/imapflow-connection";
import { OutboxAttachmentUnavailableError } from "@remit/mailbox-service/outbox-attachment-content";
import {
	type IImapConnection,
	MailConnectionError,
	RefusedForNowError,
} from "@remit/mailbox-service/types";
import {
	buildMailMessage,
	renderRawMessage,
} from "@remit/smtp-service/message-builder";
import { isAccountDeleted } from "../account-check.js";
import type { ProcessContext } from "../context.js";
import type { AppendSentMessageEvent } from "../events.js";
import { byContent, byIdHeader, findSentCopy } from "../sent-copy.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";

const UNFILED_NO_SENT_MAILBOX =
	"This message was sent, but remit found no Sent folder in this account for the copy. Choose one in Settings for your next messages.";

const UNFILED_SIGNED_OUT =
	"This message was sent, but remit couldn't store a copy in Sent, because this account has to sign in again. Do that in Settings → Accounts for your next messages.";

const ROW_SURVIVED_ITS_DELETE =
	"Sent message was filed but its outbox row survived its delete and stays hidden";

const unfiledNotStored = (fullPath: string, error: unknown): string => {
	const sent = `This message was sent, but remit couldn't store a copy in ${fullPath}`;
	if (error instanceof OutboxAttachmentUnavailableError) {
		return `${sent}, because "${error.filename}" could not be read. You don't need to send it again.`;
	}
	const response = error instanceof Error ? serverResponseText(error) : "";
	const said = response && ` The server said: ${response}`;
	return error instanceof MailConnectionError && error.kind === "auth"
		? `${sent}, because the mail server refused the sign-in. Check the password of this account in Settings for your next messages.${said}`
		: `${sent}. You don't need to send it again.${said}`;
};

type WithConnection = <T>(
	work: (connection: IImapConnection) => Promise<T>,
) => Promise<T>;

/** One of the two ways that a copy gets to be in Sent. */
interface Filing {
	/** Ends when the copy is there, with its UID. */
	run: (withConnection: WithConnection) => Promise<number>;
	/** After the last attempt. Without an error the account has to sign in again. */
	giveUp: (error?: unknown) => Promise<void>;
}

/**
 * The row at `sent` that a job for Sent is about, or null when there is nothing
 * left to file.
 *
 * The job is queued before the row says `sent`, and the send can be cut off in
 * between. So the job carries the result, and writes it as long as the row is of
 * that send and has none. The person can have edited the mail since, or sent it
 * again. Then the job is about another mail than the row, and does nothing.
 *
 * The row can also be gone: an earlier delivery deleted it. Then the work is done.
 */
export const readSentMessage = async (
	outboxMessage: Pick<IOutboxMessageRepository, "get" | "updateIfClaimed">,
	accountConfigId: string,
	{
		outboxMessageId,
		accepted,
		filedContentHash,
	}: Pick<
		AppendSentMessageEvent,
		"outboxMessageId" | "accepted" | "filedContentHash"
	>,
): Promise<OutboxMessageItem | null> => {
	const stored =
		accepted &&
		(await outboxMessage.updateIfClaimed(
			accountConfigId,
			outboxMessageId,
			accepted.claimedAt,
			sentResult(accepted, filedContentHash !== undefined),
		));
	if (stored) return stored;
	const row = await outboxMessage
		.get(accountConfigId, outboxMessageId)
		.catch((error: unknown) => {
			if (isNotFoundError(error)) return null;
			throw error;
		});
	if (row?.status !== OutboxMessageStatus.sent) return null;
	return accepted && row.claimedAt !== accepted.claimedAt ? null : row;
};

export const handleAppendSentMessage = async (
	event: AppendSentMessageEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, config } = ctx;
	const {
		account: accountService,
		outboxMessage: outboxMessageService,
		outboxAttachment: outboxAttachmentService,
		outboxSchedulingPart: schedulingPartService,
		mailboxSpecialUse: mailboxSpecialUseService,
		secrets,
	} = ctx.client;

	const { accountId, outboxMessageId, filedContentHash } = event;

	log.info({ event: event.type, accountId, outboxMessageId }, "Handling event");

	const account = await accountService.get(accountId);
	if (isAccountDeleted(account, log)) {
		return;
	}

	const outbox = await readSentMessage(
		outboxMessageService,
		account.accountConfigId,
		event,
	);
	if (!outbox) {
		log.info(
			{ accountId, outboxMessageId },
			"Skipping APPEND_SENT_MESSAGE: the outbox row is gone, or no longer of this send",
		);
		return;
	}

	// The message left over SMTP; only the filing can still fail. Settling the
	// row as `unfiled` keeps it in the Outbox list rather than deleting it, so a
	// delivered message stays readable somewhere. Every path out of this handler
	// that is not a confirmed APPEND ends here.
	const settleUnfiled = async (
		reason: string,
		logged = reason,
	): Promise<void> => {
		log.error(
			{ accountId, outboxMessageId, reason: logged },
			"Sent message could not be filed, settling the outbox row as unfiled",
		);
		await outboxMessageService.update(
			account.accountConfigId,
			outboxMessageId,
			{
				status: OutboxMessageStatus.unfiled,
				lastError: reason,
			},
		);
	};

	// The copy is in Sent, so the row is a leftover and deleting it is all that
	// is left to do. Both steps are idempotent against a row that is already
	// gone, so nothing here needs to know how far the last attempt got.
	//
	// Files first, row second, the same order outbox-queue.ts discards a draft
	// in. Nothing but this row points at those objects: a row that outlives its
	// files is hidden, while files that outlive their row name a message nothing
	// can reach and are vouched for forever.
	const dropOutboxRow = async (): Promise<void> => {
		await outboxAttachmentService.discardAll(
			account.accountConfigId,
			accountId,
			outboxMessageId,
		);
		await outboxMessageService.delete(account.accountConfigId, outboxMessageId);
		log.info(
			{ outboxMessageId },
			"Deleted outbox row after successful APPEND to Sent",
		);
	};

	// Everything this recovers from happened after the copy reached Sent, so
	// re-appending is off the table and the delete is the only step left to
	// retry. Below the redrive budget that retry is worth having; at it the
	// record would dead-letter, so the row is left at `sent`, which every view hides.
	const retryDropWithinBudget = (error: unknown): void => {
		if (receiveCount < config.attempts.appendSent) throw error;
		log.error({ accountId, outboxMessageId, error }, ROW_SURVIVED_ITS_DELETE);
	};

	// A redelivery of an event whose APPEND already landed. The copy is in the
	// user's Sent folder and the only step still owed is the delete that failed
	// last time; starting from the top would file a second copy of a message the
	// user sent once (#858). Ahead of the Sent-mailbox lookup on purpose — a
	// message that is already filed does not need one, and an account that lost
	// its Sent appointment in between must not settle as unfiled.
	if (isSentCopyFiled(outbox)) {
		log.info(
			{ outboxMessageId, appendedUid: outbox.appendedUid },
			"Sent copy was already filed by an earlier attempt, skipping the APPEND",
		);
		await dropOutboxRow().catch(retryDropWithinBudget);
		return;
	}

	const storeCopy = async (): Promise<Filing | null> => {
		const mailbox = await mailboxSpecialUseService.findSentMailbox(accountId);
		if (!mailbox) return null;
		const { fullPath } = mailbox;
		return {
			giveUp: (error) =>
				error === undefined
					? settleUnfiled(UNFILED_SIGNED_OUT)
					: settleUnfiled(
							unfiledNotStored(fullPath, error),
							`${fullPath}: ${String(error)}`,
						),
			run: async (withConnection) => {
				// Inside the retried unit: a file that cannot be read is retried below
				// the budget and settles `unfiled` at it, rather than dead-lettering a
				// delivered message out of every view.
				const attachments = await outboxAttachmentService.contentsFor(
					account.accountConfigId,
					accountId,
					outboxMessageId,
				);
				return withConnection(async (connection) => {
					const rawMessage = await renderRawMessage(
						buildMailMessage(
							outbox,
							attachments,
							await schedulingPartService.find(outboxMessageId),
						),
					);
					const { uid, uidValidity } = await connection.append(
						fullPath,
						rawMessage,
						["\\Seen"],
					);
					log.info(
						{ outboxMessageId, sentMailbox: fullPath, uid, uidValidity },
						"Appended sent message to Sent mailbox",
					);
					// A server without UIDPLUS files the copy and names no uid for
					// it, which is still a filed copy and has to read as one.
					return uid > 0 ? uid : APPENDED_UID_UNREPORTED;
				});
			},
		};
	};

	const findCopy = (contentHash: string): Filing => ({
		// The server took the mail, so it is sent, whether its copy shows or not. The
		// row stays at `sent`, which the Outbox hides, and keeps the text.
		giveUp: async (error) => {
			log.warn(
				{
					accountId,
					outboxMessageId,
					reason:
						error === undefined
							? "the account has to sign in again"
							: String(error),
				},
				"Didn't find the copy that the server files in Sent, so the sent outbox row stays",
			);
		},
		run: async (withConnection) => {
			const key = signInProviderOf(account);
			const idHeader =
				key &&
				(await providerByKey(ctx.client.providers, key)).provider.mail
					?.sentCopyIdHeader;
			const finder = idHeader
				? byIdHeader(idHeader, outbox.claimedAt ?? 0)
				: byContent(contentHash);
			return withConnection((connection) =>
				findSentCopy(connection, outbox.messageIdValue, finder),
			);
		},
	});

	const filing = filedContentHash
		? findCopy(filedContentHash)
		: await storeCopy();
	if (!filing) {
		await settleUnfiled(UNFILED_NO_SENT_MAILBOX);
		return;
	}

	let appendedUid = APPENDED_UID_NONE;

	const failure = await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			appendedUid = await filing.run(async (work) => {
				const scope = pool.borrow(account, credentials);
				return scope
					.getConnection()
					.then(work)
					.finally(() => scope.release());
			});

			// The idempotency key, and the only reason a redelivery is safe. It is
			// written before the delete and never after it: from here on every step
			// can fail and be retried without the user gaining a second copy, and
			// the one window that still can is this single row update.
			await outboxMessageService.update(
				account.accountConfigId,
				outboxMessageId,
				{ appendedUid },
			);

			// The message now lives in the IMAP Sent folder. Drop the outbox row so
			// the user does not see it twice in the UI (Outbox + Sent). Issue #178.
			await dropOutboxRow();
		},
	).then(
		() => null,
		(error: unknown) => {
			// Below the redrive budget this is an ordinary retry — connections
			// drop, servers go away, and the row is still `sent` for the next
			// attempt to pick up. At the budget the record would dead-letter, and a
			// dead-lettered APPEND is exactly how a delivered message goes missing.
			//
			// The budget still binds after a landed APPEND, though no longer to
			// hold off a duplicate: the recorded uid does that, and the retries
			// the budget allows re-drive the delete alone.
			if (
				error instanceof RefusedForNowError ||
				receiveCount < config.attempts.appendSent
			) {
				throw error;
			}
			return error;
		},
	);

	// The APPEND landed: the copy is in Sent whatever failed after it, so there
	// is nothing to settle as unfiled. A row that outlives its delete holds
	// `sent`, which every view hides.
	if (isSentCopyFiled({ appendedUid })) {
		if (failure) {
			log.error(
				{ accountId, outboxMessageId, reason: String(failure) },
				ROW_SURVIVED_ITS_DELETE,
			);
		}
		return;
	}

	// A terminal auth failure returns here without throwing — withOAuthLifecycle
	// flips the account to reauth_required and ACKs the record, which without
	// this would leave the row at `sent` and the message nowhere.
	await filing.giveUp(failure ?? undefined);
};
