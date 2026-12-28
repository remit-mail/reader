import { refreshFolderAppointmentLabels } from "@remit/backend/folder-role-labels";
import type {
	AccountItem,
	IAccountSettingRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isNotFoundError } from "@remit/data-ports/errors";
import { MailboxSyncStatus } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	createOnServer,
	deleteOnServer,
	ExpungeRefusedError,
	type FolderChangeDeps,
	FolderChangeRefusedError,
	isMailboxRefusedUpstream,
	type MailboxManagementEvent,
	MoveBrokenOffError,
	RefusedForNowError,
	type RenamedFolder,
	readSyncChoice,
	renameOnServer,
	upstreamFailureReason,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import type { DeliveryLimit, ProcessContext } from "../context.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";

/**
 * Keeps the path right that Settings shows beside the role of a folder. The rename is
 * made by now, so a label that can't be written doesn't make it a failed one.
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
			{ accountId: account.accountId, mailboxId: renamed.mailboxId, error },
			"Renamed folder settled, but its role-appointment labels did not move",
		);
	});

/** Whether the folder still waits for exactly this change. A job can come late or twice. */
const isAwaited = (
	{ type, timestamp }: MailboxManagementEvent,
	{ syncStatus, pendingPath, updatedAt }: MailboxItem,
): boolean => {
	if (updatedAt !== timestamp) return false;
	if (type === "MAILBOX_DELETE") {
		return syncStatus === MailboxSyncStatus.deleting;
	}
	return (
		syncStatus === MailboxSyncStatus.pending &&
		(pendingPath !== undefined) === (type === "MAILBOX_RENAME")
	);
};

/**
 * Makes one folder change on the mail server and then in the app. When the server
 * refuses it or the last try fails, the folder stays as the server has it and shows
 * why. A change that did happen without an answer is found by the next folder sync.
 */
export const processMailboxManagement = async (
	event: MailboxManagementEvent,
	ctx: ProcessContext,
	receiveCount: number,
	deliveryLimit: DeliveryLimit,
): Promise<void> => {
	const { log, pool, client } = ctx;
	const { type, accountId, mailboxId } = event;
	const context = { event: type, accountId, mailboxId };

	const account = await client.account.get(accountId);
	if (isAccountDeleted(account, log)) return;

	const attempt = async (
		connection: FolderChangeDeps["connection"],
	): Promise<void> => {
		// Read after the wait for the connection, which can be long.
		const folder = await client.mailbox.get(accountId, mailboxId);
		if (!isAwaited(event, folder)) return;
		const deps: FolderChangeDeps = {
			connection,
			mailboxes: client.mailbox,
			messages: client.message,
			account,
			limit: (await readSyncChoice(client.accountSetting, account)).limit,
		};
		if (type === "MAILBOX_CREATE") {
			return createOnServer(deps, folder, event.subscribe);
		}
		if (type === "MAILBOX_DELETE") return deleteOnServer(deps, folder, event);
		const renamed = await renameOnServer(deps, folder);
		if (renamed) {
			await moveAppointmentLabels(client.accountSetting, account, renamed, log);
		}
	};
	const fail = async (syncFailureReason: string): Promise<void> => {
		await client.mailbox.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.pending, MailboxSyncStatus.deleting],
			to: MailboxSyncStatus.failed,
			set: { syncFailureReason },
		});
	};

	await withOAuthLifecycle(
		buildLifecycleDeps(client.secrets, client.account, ctx.oauth),
		account,
		log,
		(credentials) => {
			const scope = pool.borrow(account, credentials);
			return scope
				.getConnection()
				.then(attempt)
				.finally(() => scope.release());
		},
	).then(
		(isSignedIn) =>
			isSignedIn
				? undefined
				: fail("The account has to sign in to its mail server again"),
		async (error: unknown) => {
			if (isNotFoundError(error)) {
				log.warn(context, "The folder of this change no longer exists");
				return;
			}
			// A move that broke off copies mail twice when it runs again.
			const isRefused =
				isMailboxRefusedUpstream(error) ||
				error instanceof FolderChangeRefusedError ||
				error instanceof ExpungeRefusedError ||
				error instanceof MoveBrokenOffError;
			if (
				error instanceof RefusedForNowError ||
				(!isRefused && receiveCount < (await deliveryLimit()))
			) {
				throw error;
			}
			log.error({ ...context, isRefused, error }, "Folder change failed");
			await fail(upstreamFailureReason(error));
		},
	);
};
