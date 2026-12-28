import type { AccountItem } from "@remit/data-ports";
import {
	type IImapConnection,
	MessageSyncService,
	readSyncChoice,
	SyncWarningService,
} from "@remit/mailbox-service";
import { buildFilterConfig } from "@remit/mailbox-service/filter-config";
import { stopWhenOff } from "./account-check.js";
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
		stopWhenOff(client.account, account),
		log,
		client.flagPush,
		client.messageFlag,
		() => readSyncChoice(client.accountSetting, account),
		buildFilterConfig({
			filterService: client.filter,
			messageLabelService: client.messageLabel,
			mailboxService: client.mailbox,
			labelMailboxService: client.labelMailbox,
			moveMails: client.moveMails,
		}),
	);
