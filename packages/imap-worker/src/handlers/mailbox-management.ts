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
	type FolderChangeDeps,
	type MailboxManagementEvent,
	type RenamedFolder,
	readSyncChoice,
	renameOnServer,
	upstreamFailureReason,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import type { ProcessContext } from "../context.js";
import { makeChange } from "../make-change.js";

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
 * Makes one folder change on the mail server and then in the app. When that fails, the
 * folder stays as the server has it and shows why. The next folder sync finds a change
 * that did happen without an answer.
 */
export const processMailboxManagement = async (
	event: MailboxManagementEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, client } = ctx;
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
			from: (await readSyncChoice(client.accountSetting, account)).from,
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

	await makeChange(ctx, account, receiveCount, attempt).then(
		(isSignedIn) =>
			isSignedIn
				? undefined
				: fail("The account has to sign in to its mail server again"),
		async (error: unknown) => {
			if (isNotFoundError(error)) {
				log.warn(context, "The folder of this change no longer exists");
				return;
			}
			log.error({ ...context, error }, "Folder change failed");
			await fail(upstreamFailureReason(error));
		},
	);
};
