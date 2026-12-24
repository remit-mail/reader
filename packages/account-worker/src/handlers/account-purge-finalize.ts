import type { AccountItem } from "@remit/data-ports";
import type { Logger } from "@remit/logger";
import { sideBySide } from "@remit/mailbox-service";
import {
	type CascadeEntity,
	type CascadeServices,
	collectMessageChildEntities,
} from "../cascade.js";
import type { DeletionCapabilities } from "../deletion-port.js";
import type { AccountDataPurgeFinalizeEvent } from "../events.js";
import { SUBTREE_BATCH_SIZE } from "./account-purge.js";

export interface PurgeFinalizeDeps {
	capabilities: DeletionCapabilities;
	services: CascadeServices;
}

/**
 * Destructive phase of the per-account purge. Consumes the stream the fanout
 * producer emits (#1069): every `subtrees` batch, and one `container` leftover.
 * There is NO self-re-enqueue — the producer enqueues all the work; this worker
 * only ever consumes.
 *
 * The container does not count on the batches before it. A queue without an
 * order can deliver it first, and every queue moves on past a batch that
 * failed for good, so it deletes the mail that is still there itself.
 *
 * Idempotency: the cascade on a missing key is a no-op, so a redelivered batch
 * (or container) no-ops on already-gone rows.
 */
export const processAccountDataPurgeFinalize = async (
	event: AccountDataPurgeFinalizeEvent,
	log: Logger,
	deps: PurgeFinalizeDeps,
): Promise<void> => {
	if (event.kind === "subtrees") {
		await deletePurgedMail(event, event.items, log, deps);
		return;
	}
	await processPurgeContainer(event, log, deps);
};

/**
 * The account's row, or `undefined` once the purge has deleted it. Throws for an
 * account without the mark. A mailbox that is imported again after its removal
 * gets the account id and the mail ids of the removed one, so the mark is all
 * that tells them apart. It throws and does not skip, because the purge is
 * queued before the mark is written: the queue delivers the job again.
 */
const readRemovedAccount = async (
	accountId: string,
	{ services }: PurgeFinalizeDeps,
): Promise<AccountItem | undefined> => {
	const [account] = await services.accountService.get([accountId]);
	if (account && account.deletedAt === undefined) {
		throw new Error(`Account ${accountId} is not marked as removed`);
	}
	return account;
};

/**
 * Delete a batch of message subtrees. The listing row is deleted
 * UNCONDITIONALLY — there are ghost ThreadMessages whose Message is already gone
 * — and the Message + its child entities are deleted only when `describe()`
 * resolves. A `describe()` 404 means the subtree is already gone: skip the
 * children, still drop the listing row.
 */
const deletePurgedMail = async (
	{ accountId, accountConfigId }: AccountDataPurgeFinalizeEvent,
	items: readonly { messageId: string; threadMessageId?: string }[],
	log: Logger,
	deps: PurgeFinalizeDeps,
): Promise<void> => {
	const { capabilities, services } = deps;
	await readRemovedAccount(accountId, deps);

	const subtrees = await sideBySide(
		items,
		async ({ threadMessageId, messageId }) => {
			const entities: CascadeEntity[] = [];
			if (threadMessageId !== undefined) {
				entities.push({
					entityType: "ThreadMessage",
					key: { accountConfigId, threadMessageId },
				});
			}
			try {
				const messageData = await services.messageService.describe(messageId);
				entities.push({
					entityType: "Message",
					key: { accountConfigId, messageId },
				});
				collectMessageChildEntities(entities, messageData);
			} catch (error) {
				if ((error as { name?: string })?.name === "NotFoundError") {
					log.info(
						{ accountConfigId, accountId, messageId },
						"Message subtree already gone — deleting manifest row only",
					);
					return entities;
				}
				throw error;
			}
			return entities;
		},
	);

	await capabilities.cascadeDelete(subtrees.flat(), log);
	log.info(
		{ accountConfigId, accountId, count: items.length },
		"Per-account purge subtree batch deleted",
	);
};

/**
 * The first batch of the mail that is still in a folder, read again after each
 * delete, so a retry goes on where the last try stopped. The listing is written
 * after the message, so a sync that stopped between the two left a message that
 * is not listed.
 */
const mailLeftIn = async (
	accountConfigId: string,
	mailboxId: string,
	{ threadMessageService, messageService }: CascadeServices,
): Promise<{ messageId: string; threadMessageId?: string }[]> => {
	const limit = SUBTREE_BATCH_SIZE;
	const listed = await threadMessageService.listByMailbox(
		accountConfigId,
		mailboxId,
		{ limit },
	);
	if (listed.items.length > 0) return listed.items;
	return (await messageService.listByMailbox(mailboxId, { limit })).items;
};

/**
 * The container leftover. Deletes the mail that is still in the account's
 * folders, the account-keyed container rows (mailboxes, outbox, locks), the
 * storage prefix `accounts/{cfg}/{acct}/`, and then the account row with the
 * account's settings. Cached content is invalidated first, the mail goes before
 * the folders that lead to it, storage after the rows, and the account row last.
 * The tenant-shared Address rows, the AccountConfig and sibling accounts are
 * kept.
 */
const processPurgeContainer = async (
	event: Extract<AccountDataPurgeFinalizeEvent, { kind: "container" }>,
	log: Logger,
	deps: PurgeFinalizeDeps,
): Promise<void> => {
	const { accountId, accountConfigId } = event;
	const { capabilities, services } = deps;

	// The account row is the purge-in-progress marker and goes last. Its absence
	// means the container leftover already ran to its end — no-op on redelivery.
	if (!(await readRemovedAccount(accountId, deps))) {
		log.info(
			{ accountConfigId, accountId },
			"Per-account purge already complete (account row gone) — no-op",
		);
		return;
	}

	// Validate every deploy-time precondition BEFORE the first destructive step.
	// Runs after the account-existence guard so a redelivery whose account row is
	// already gone still returns cleanly without needing the config present.
	await capabilities.assertReady(log);

	// Step 1: content invalidation — first, so cached body parts cannot leak
	// after the underlying objects are gone.
	log.info(
		{ accountConfigId, accountId },
		"Invalidating cached content for purged account",
	);
	await capabilities.invalidateContent(`${accountConfigId}/${accountId}`, log);

	// Step 2: the mail no `subtrees` batch deleted: one that failed or has yet to
	// run, and what a running sync stored after the fanout read the manifest.
	const mailboxes = await services.mailboxService.listAllByAccount(accountId);
	const deleteMailLeft = async (): Promise<void> => {
		for (const { mailboxId } of mailboxes) {
			let items = await mailLeftIn(accountConfigId, mailboxId, services);
			while (items.length > 0) {
				await deletePurgedMail(event, items, log, deps);
				items = await mailLeftIn(accountConfigId, mailboxId, services);
			}
		}
	};
	await deleteMailLeft();

	// Step 3: container rows — mailboxes, outbox, locks. Address is
	// tenant-shared and never deleted on a per-account purge.
	const entities: CascadeEntity[] = [];
	for (const mailbox of mailboxes) {
		entities.push({
			entityType: "Mailbox",
			key: { mailboxId: mailbox.mailboxId },
		});
	}
	const outboxMessages =
		await services.outboxMessageService.listByAccount(accountId);
	for (const outbox of outboxMessages.items) {
		entities.push({
			entityType: "OutboxMessage",
			key: { outboxMessageId: outbox.outboxMessageId },
		});
	}
	const locks = await services.mailboxLockService.listByAccount(accountId);
	for (const lock of locks) {
		entities.push({
			entityType: "MailboxLock",
			key: { mailboxId: lock.mailboxId, eventName: lock.eventName },
		});
	}
	await capabilities.cascadeDelete(entities, log);
	// A running sync could store until its folder was gone, and not after that.
	await deleteMailLeft();

	// Step 4: storage prefix cleanup scoped to this account only. The steps above
	// can take long, and a second delivery can have ended the purge meanwhile. The
	// mailbox may be back by then, so the mark is read again before each delete
	// that goes by the account id alone.
	await readRemovedAccount(accountId, deps);
	await capabilities.deleteStoragePrefix(
		`accounts/${accountConfigId}/${accountId}/`,
		log,
	);

	// Step 5: the account row and the settings that name the account.
	await readRemovedAccount(accountId, deps);
	await capabilities.cascadeDelete(
		[{ entityType: "Account", key: { accountId } }],
		log,
	);

	log.info({ accountConfigId, accountId }, "Per-account data purge complete");
};
