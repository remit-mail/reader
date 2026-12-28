import {
	guardConnectionCursor,
	type IImapConnection,
	MailLeftFolderError,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone, tellMailLeft } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import type { FlagPushEvent } from "../events.js";
import { makeChange } from "../make-change.js";

/**
 * Sends one read, star or spam mark to the mail server. The change is made once
 * the server shows it. When that fails, the mail goes back to how the server has it.
 */
export const handleFlagPush = async (
	{ accountId, messageId, flagName }: FlagPushEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log } = ctx;
	const {
		account: accounts,
		mailbox,
		message,
		flagPush,
		flagQueue,
	} = ctx.client;

	const change = await flagPush.find(messageId, flagName);
	if (!change) return;
	const account = await accounts.get(accountId);
	if (isAccountDeleted(account, log)) return;

	const send = async (connection: IImapConnection): Promise<void> => {
		// The row is read after the wait for the connection, because Remit's own
		// move of this mail can have had it.
		const mail = await message.get(messageId);
		const folder = await mailbox.get(accountId, mail.mailboxId);
		const guarded = guardConnectionCursor(
			connection,
			{ mailboxService: mailbox },
			accountId,
			folder,
		);
		await guarded.openBox(folder.fullPath, false);
		await guarded.changeFlag(mail.uid, flagName, change.operation);
		await flagQueue.settle(change);
	};

	let tell = tellChangeUndone;
	const isSent = await makeChange(ctx, account, receiveCount, send).catch(
		(error: unknown) => {
			log.warn(
				{ messageId, flagName, accountId, operation: change.operation, error },
				"The mail server did not take the change, so it is put back",
			);
			if (error instanceof MailLeftFolderError) tell = tellMailLeft;
			return false;
		},
	);
	if (isSent) return;
	if (await flagQueue.putBack(change)) {
		await tell(ctx.client, account);
	}
};
