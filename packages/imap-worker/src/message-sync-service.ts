import type { AccountItem } from "@remit/data-ports";
import {
	type IImapConnection,
	MessageSyncService,
	readSyncChoice,
	SyncWarningService,
} from "@remit/mailbox-service";
import { stopWhenRemoved } from "./account-check.js";
import type { ProcessContext } from "./context.js";

export const messageSyncServiceFor = (
	{ client, log }: Pick<ProcessContext, "client" | "log">,
	account: AccountItem,
	connection: IImapConnection,
): MessageSyncService =>
	new MessageSyncService(
		connection,
		client.mailbox,
		client.mailboxSpecialUse,
		client.message,
		client.address,
		client.threadMessage,
		new SyncWarningService(client.syncWarning),
		client.storage,
		stopWhenRemoved(client.account, account),
		log,
		client.flagPush,
		client.messageFlag,
		async () => (await readSyncChoice(client.accountSetting, account)).limit,
	);
