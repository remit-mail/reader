import { SyncWarningStage } from "@remit/domain-enums";
import { readSyncChoice, TEXT_IS_LATE_AFTER_MS } from "@remit/mailbox-service";
import {
	isAccountDeleted,
	isAccountReauthRequired,
	isMailSyncDisabled,
	isUnsyncableHost,
	stopWhenRemoved,
} from "../account-check.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { SyncMessageBodyEvent } from "../events.js";

const OLD_TEXTS_PENDING = "OLD_TEXTS_PENDING";

/** A text job that is not done after this is lost, and the next account sync asks again. */
const TEXT_JOB_LOST_SECONDS = 60 * 60;

/** Whether a job for old mail of this account waits or runs. */
const isAskedFor = async (
	{ client: { mailboxLock } }: ProcessContext,
	accountId: string,
): Promise<boolean> => {
	const now = Math.floor(Date.now() / 1000);
	return (await mailboxLock.listByAccount(accountId)).some(
		({ eventName, ttl }) => eventName === OLD_TEXTS_PENDING && ttl >= now,
	);
};

/**
 * Asks for the next texts that are missing, in one job of one folder. All accounts
 * share the queue of the texts, so old mail is never queued beforehand: an account has
 * one job for it, which asks for the next one when it is done. The store says which
 * texts are missing, so a job that gets lost loses none. Each account sync asks too.
 *
 * `done` is the mail of the job that asks. When some of it is still without its text,
 * nothing says why, and the next account sync asks for it.
 *
 * Mail that is too old for the account gets no text, unless somebody opens it.
 */
export const askForOldTexts = async (
	ctx: ProcessContext,
	accountId: string,
	done: readonly string[] = [],
): Promise<void> => {
	const { client, config, log } = ctx;
	if (await isAskedFor(ctx, accountId)) return;

	const account = await client.account.get(accountId);
	if (
		isAccountDeleted(account, log) ||
		isMailSyncDisabled(account, log) ||
		isUnsyncableHost(account, log) ||
		isAccountReauthRequired(account, log)
	) {
		return;
	}
	const { accountConfigId } = account;
	const { limit } = await readSyncChoice(client.accountSetting, account);
	const missing = await client.message.listWithoutText(
		{ accountConfigId, accountId },
		{
			lateAfterMs: TEXT_IS_LATE_AFTER_MS,
			ownJobLostAfterMs: TEXT_JOB_LOST_SECONDS * 1000,
			gotSince: limit?.tooOldBefore,
			limit: config.bodyBatchSize,
		},
	);
	const [first] = missing;
	if (!first || missing.some(({ messageId }) => done.includes(messageId))) {
		return;
	}

	const { mailboxId } = first;
	const mails = missing.filter((mail) => mail.mailboxId === mailboxId);
	await stopWhenRemoved(client.account, account)();
	const isFirst = await client.mailboxLock.tryAcquireLock(
		mailboxId,
		OLD_TEXTS_PENDING,
		accountId,
		first.messageId,
		TEXT_JOB_LOST_SECONDS,
	);
	if (!isFirst) return;

	const event: Omit<SyncMessageBodyEvent, "eventId" | "timestamp"> = {
		type: "SYNC_MESSAGE_BODY",
		accountId,
		mailboxId,
		messageIds: mails.map(({ messageId }) => messageId),
		messages: mails.map(({ messageId, uid }) => ({ messageId, uid })),
		isOldMail: true,
	};
	// A text that failed is left alone for a day after its warning began. So the warning
	// starts over with each request.
	const lateBefore = Date.now() - TEXT_IS_LATE_AFTER_MS;
	const late = mails.filter(({ createdAt }) => createdAt < lateBefore);
	const ask = async (): Promise<void> => {
		if (late.length > 0) {
			await client.syncWarning.claimRetry(
				late.map(({ uidValidity, uid }) => ({
					accountConfigId,
					accountId,
					mailboxId,
					uidValidity,
					uid,
					stage: SyncWarningStage.Body,
				})),
				lateBefore,
			);
		}
		await emitFrom(ctx)(event);
	};
	await ask().catch(async (error: unknown) => {
		await endOldTextsJob(ctx, event);
		throw error;
	});
	log.info(
		{ accountId, mailboxId, count: mails.length },
		"Asked for the next texts that are missing",
	);
};

/** Lets the next job for old mail be asked for. The first mail of a job tells it apart. */
export const endOldTextsJob = async (
	{ client: { mailboxLock } }: ProcessContext,
	{
		accountId,
		mailboxId,
		messageIds: [firstId],
	}: Pick<SyncMessageBodyEvent, "accountId" | "mailboxId" | "messageIds">,
): Promise<void> => {
	if (!firstId) return;
	await mailboxLock.releaseLock(
		accountId,
		mailboxId,
		OLD_TEXTS_PENDING,
		firstId,
	);
};
