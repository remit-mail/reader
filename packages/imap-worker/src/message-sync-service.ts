import type { AccountItem } from "@remit/data-ports";
import {
	type IImapConnection,
	MessageSyncService,
	QuarantineService,
	SyncWarningService,
} from "@remit/mailbox-service";
import { stopWhenRemoved } from "./account-check.js";
import type { ProcessContext } from "./context.js";

export const messageSyncServiceFor = (
	{ client, config, log }: Pick<ProcessContext, "client" | "config" | "log">,
	account: AccountItem,
	connection: IImapConnection,
): MessageSyncService =>
	new MessageSyncService(
		connection,
		client.mailbox,
		client.mailboxSpecialUse,
		client.message,
		client.envelope,
		client.address,
		client.threadMessage,
		new SyncWarningService(client.syncWarning),
		client.storage,
		stopWhenRemoved(client.account, account),
		log,
		client.flagPush,
		client.messageFlag,
		new QuarantineService(
			client.quarantine,
			client.mailboxSpecialUse,
			config.workerVersion,
			log,
		),
	);
