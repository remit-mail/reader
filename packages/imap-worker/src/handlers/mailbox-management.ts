import { refreshFolderAppointmentLabels } from "@remit/backend/folder-role-labels";
import type {
	AccountItem,
	IAccountSettingRepository,
	IMailboxRepository,
	IMessageRepository,
} from "@remit/data-ports";
import { AccountRemovedError, isNotFoundError } from "@remit/data-ports/errors";
import { MailboxSyncStatus } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	CUT_OFF,
	FolderCreateSettleError,
	FolderDeleteSettleError,
	FolderGoneUpstreamError,
	FolderKeptError,
	FolderRenameSettleError,
	type IImapConnection,
	isMailboxRefusedUpstream,
	MailboxManagementService,
	MoveBrokenOffError,
	type RenamedFolder,
	upstreamFailureReason,
} from "@remit/mailbox-service";
import { isAccountDeleted, stopWhenRemoved } from "../account-check.js";
import type { DeliveryLimit, ProcessContext } from "../context.js";
import type {
	MailboxCreateEvent,
	MailboxDeleteEvent,
	MailboxManagementEvent,
	MailboxRenameEvent,
} from "../events.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";

/**
 * The outcome of a create, written against the state a create in flight is:
 * `pending` with no recorded rename target (D3, D10). Without the absence
 * check, a create redelivered after a lost acknowledgement settles a row a
 * rename has since claimed and kills the rename silently. A row that is gone or
 * that moved on is left as it is: there is no create left to record.
 *
 * Exported for a host whose dead-letter consumer settles a create that was cut
 * off before it could record its own outcome.
 */
export const recordCreateOutcome = async (
	mailboxService: Pick<IMailboxRepository, "transition">,
	accountId: string,
	mailboxId: string,
	to: (typeof MailboxSyncStatus)[keyof typeof MailboxSyncStatus],
	syncFailureReason = "",
): Promise<void> => {
	await mailboxService.transition(accountId, mailboxId, {
		from: [MailboxSyncStatus.pending],
		wherePendingPath: null,
		to,
		set: { syncFailureReason },
	});
};

/**
 * Settles a rename or a delete whose job was given up before it could record its
 * own outcome, as `failed`. The person sees that and can ask again. It is only
 * about the change the event was sent for: a folder that waits for a later one,
 * or is gone, is left as it is, however late this comes.
 *
 * It waits for nothing. A rename that did happen on the server is reconciled by
 * the next folder sync, which gives the row its new path.
 *
 * Exported for a host whose dead-letter consumer settles such a job.
 */
export const recordGivenUpChange = (
	client: { mailbox: IMailboxRepository; message: IMessageRepository },
	event: MailboxRenameEvent | MailboxDeleteEvent,
	log?: Logger,
): Promise<void> => {
	const { type, accountId, mailboxId } = event;
	const service = new MailboxManagementService(
		client.mailbox,
		client.message,
		log,
	);
	return type === "MAILBOX_RENAME"
		? service.failRename(accountId, mailboxId, event, CUT_OFF)
		: service.failDelete(accountId, mailboxId, event, CUT_OFF);
};

/**
 * The path recorded beside each role appointment (#887) moves with the settle,
 * because under D2 that is the first moment the new path is one the server holds.
 *
 * A label is display-only and this runs after the server rename landed, so
 * letting it fail would take the job down the failure path and mark a completed
 * rename refused. Logged and dropped; the next appointment write records the
 * folder's current path anyway.
 */
export const moveAppointmentLabels = (
	accountSetting: IAccountSettingRepository,
	account: AccountItem,
	renamed: RenamedFolder,
	log: Logger,
): Promise<void> =>
	refreshFolderAppointmentLabels(
		accountSetting,
		account.accountConfigId,
		account,
		renamed,
		renamed.delimiter,
	).catch((error: unknown) => {
		log.error(
			{ accountId: account.accountId, ...renamed, error },
			"Renamed folder settled, but its role-appointment labels did not move",
		);
	});

const SIGN_IN_NEEDED = "The account has to sign in to its mail server again";

/**
 * Pinned invariant for the NotFoundError guard in `runChange`.
 *
 * A NotFoundError is terminal there (ack with a WARN, issue #289): no retry can
 * find the row, and an unacked event holds back the account's FIFO group. That is
 * only sound while the sole row a NotFoundError can refer to is the target
 * mailbox, so its absence can only mean the user deleted the folder mid-sync —
 * never an unrelated missing entity that should have been retried.
 *
 * `syncCreate` and `syncDelete` hold to that by touching nothing but the target
 * row. `syncRename` also writes every other row that recorded the same intent,
 * and keeps the invariant by treating a lost predicate as an outcome rather than
 * an error: a descendant deleted mid-settle is skipped, never raised. The
 * appointment-label refresh writes `account_setting` rows, whose reads answer
 * absent rather than throwing. A removed account takes its folders along, so it
 * ends the change too. Any sync method that reads or writes a second entity owes
 * the same, or this guard must be narrowed before a NotFoundError from elsewhere
 * is silently acked.
 */

interface FolderChange {
	/** One attempt. It settles every outcome that is not a failure. */
	attempt: (
		service: MailboxManagementService,
		getConnection: () => Promise<IImapConnection>,
		account: AccountItem,
	) => Promise<void>;
	/** Turns the rows that still wait for this change `failed`. */
	recordFailure: (reason: string) => Promise<void>;
}

const serviceOf = ({ client, log }: ProcessContext): MailboxManagementService =>
	new MailboxManagementService(client.mailbox, client.message, log);

/** False when the account has to sign in first, which acks the event. */
const runAttempt = async (
	event: MailboxManagementEvent,
	ctx: ProcessContext,
	attempt: FolderChange["attempt"],
): Promise<boolean> => {
	const { log, pool } = ctx;
	const { account: accountService, accountConfig, secrets } = ctx.client;
	const account = await accountService.get(event.accountId);
	if (isAccountDeleted(account, log)) return true;
	// The account config is read first, because its row goes last.
	const refuseRemoved = async (): Promise<void> => {
		const [config] = await accountConfig.get([account.accountConfigId]);
		if (config?.deletedAt !== undefined) {
			throw new AccountRemovedError(account.accountId);
		}
		await stopWhenRemoved(accountService, account)();
	};

	return withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			const scope = pool.borrow(account, credentials);
			// Asked after the wait for the connection, because that is the long part:
			// the account can be removed while it waits.
			const getConnection = async (): Promise<IImapConnection> => {
				const connection = await scope.getConnection();
				await refuseRemoved();
				return connection;
			};
			await attempt(serviceOf(ctx), getConnection, account).finally(() =>
				scope.release(),
			);
		},
	);
};

const isRefused = (error: unknown): boolean =>
	isMailboxRefusedUpstream(error) ||
	error instanceof FolderKeptError ||
	error instanceof MoveBrokenOffError ||
	// T9. The API refuses a delete of INBOX; this is the worker's own backstop.
	(error instanceof Error && error.message.includes("Cannot delete INBOX"));

/**
 * Whether the mail server already did its part and only the local write is
 * missing. That is not a failed change: `failed` would offer a retry of work
 * already done, or strand the mail still indexed.
 */
const hasLanded = (error: unknown): boolean =>
	error instanceof FolderCreateSettleError ||
	error instanceof FolderRenameSettleError ||
	error instanceof FolderDeleteSettleError;

/**
 * Runs one delivery of a folder change (D7).
 *
 * The row keeps waiting for as long as the queue will redeliver the event, so
 * everything that waits for the folder keeps waiting. Whatever makes an attempt
 * fail ends up here, and the row turns `failed` once nothing will try again: the
 * server refused the change, the account has to sign in, or this was the last
 * delivery.
 *
 * Once the row says `failed` the event is done and leaves the queue. The row and
 * the queue are two stores, so an event can still come again after that: the
 * guards in the service compare it with the row (D10). A change that landed waits
 * on, also after the last delivery: sending its event again finishes it, and so
 * does the next folder sync (D7).
 */
const runChange = async (
	event: MailboxManagementEvent,
	ctx: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
	{ attempt, recordFailure }: FolderChange,
): Promise<void> => {
	const { log } = ctx;
	const { type, eventId, accountId, mailboxId } = event;
	log.info({ event: type, accountId, mailboxId }, "Handling event");

	const lastDelivery = receiveCount >= (await deliveryLimit());
	await runAttempt(event, ctx, attempt)
		.then((ran) => (ran ? undefined : recordFailure(SIGN_IN_NEEDED)))
		.catch(async (error: unknown) => {
			if (isNotFoundError(error)) throw error;
			const refused = isRefused(error);
			if (hasLanded(error) || (!refused && !lastDelivery)) throw error;
			await recordFailure(upstreamFailureReason(error));
			log.error(
				{ event: type, accountId, mailboxId, refused, error },
				"Folder change failed",
			);
		})
		.catch((error: unknown) => {
			if (!isNotFoundError(error)) throw error;
			log.warn(
				{ event: type, accountId, mailboxId, eventId },
				"Skipping the folder change: the mailbox or its account no longer exists",
			);
		});
};

const createChange = (
	{ accountId, mailboxId, path, subscribe }: MailboxCreateEvent,
	{ client }: ProcessContext,
): FolderChange => ({
	attempt: (service, getConnection) =>
		service.syncCreate(accountId, mailboxId, path, getConnection, subscribe),
	recordFailure: (reason) =>
		recordCreateOutcome(
			client.mailbox,
			accountId,
			mailboxId,
			MailboxSyncStatus.failed,
			reason,
		),
});

const renameChange = (
	event: MailboxRenameEvent,
	ctx: ProcessContext,
): FolderChange => ({
	attempt: async (service, getConnection, account) => {
		const { log } = ctx;
		const { accountId, mailboxId, oldPath } = event;
		const renamed = await service
			.syncRename(accountId, mailboxId, event, getConnection)
			.catch(async (error: unknown) => {
				// The folder the rename was to move is confirmed gone: the server
				// refused the RENAME as non-existent and its own listing held neither
				// path. The rename decides that, once, where the evidence is. Removing
				// the root row alone is the orphaning bug: every descendant recorded
				// the same intent (D6) and would be left `pending` at a path that does
				// not exist, with its mail stranded out of every reader (D8).
				if (!(error instanceof FolderGoneUpstreamError)) throw error;
				log.info(
					{ accountId, mailboxId, oldPath, intent: "rename" },
					"Source mailbox not found, deleting local folder and its mail",
				);
				await service
					.abandonRenameSubtree(accountId, mailboxId, event)
					.catch((cause: unknown) => {
						throw new FolderDeleteSettleError(mailboxId, cause);
					});
				return undefined;
			});
		if (!renamed) return;
		await moveAppointmentLabels(
			ctx.client.accountSetting,
			account,
			renamed,
			log,
		);
	},
	// T6. Nothing is restored — `fullPath` was never written, and each
	// intent-carrying row keeps its target so the client can name what the rename
	// was aiming at and offer a retry.
	recordFailure: (reason) =>
		serviceOf(ctx).failRename(event.accountId, event.mailboxId, event, reason),
});

const deleteChange = (
	event: MailboxDeleteEvent,
	ctx: ProcessContext,
): FolderChange => {
	const { accountId, mailboxId, path } = event;
	const folder = {
		timestamp: event.timestamp,
		path,
		// An event queued before these fields existed carries neither. Without a
		// UIDVALIDITY nothing says which folder it meant, so the folder stays.
		uidValidity: event.uidValidity ?? 0,
		requireEmpty: event.requireEmpty === true,
		moveMailTo: event.moveMailTo,
		confirmedCount: event.confirmedCount,
	};
	return {
		attempt: (service, getConnection, account) =>
			service.syncDelete(account, mailboxId, folder, getConnection),
		recordFailure: (reason) =>
			serviceOf(ctx).failDelete(accountId, mailboxId, event, reason),
	};
};

const changeOf = (
	event: MailboxManagementEvent,
	ctx: ProcessContext,
): FolderChange => {
	switch (event.type) {
		case "MAILBOX_CREATE":
			return createChange(event, ctx);
		case "MAILBOX_RENAME":
			return renameChange(event, ctx);
		case "MAILBOX_DELETE":
			return deleteChange(event, ctx);
	}
};

/**
 * Process mailbox management events
 */
export const processMailboxManagement = (
	event: MailboxManagementEvent,
	ctx: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
): Promise<void> =>
	runChange(event, ctx, receiveCount, deliveryLimit, changeOf(event, ctx));
