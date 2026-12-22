import type {
	IMailboxRepository,
	IMessageRepository,
	MailboxItem,
} from "@remit/data-ports";
import { deriveCopyMessageId, deriveMessageId } from "@remit/data-ports/id";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import type { Logger } from "@remit/logger";
import type { IImapConnection } from "@remit/mailbox-service";

export interface DepartedMessageDeps {
	connection: Pick<IImapConnection, "openBox" | "search">;
	mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
	messageService: Pick<IMessageRepository, "get">;
	log: Pick<Logger, "warn">;
}

export interface DepartedMessage {
	accountId: string;
	messageId: string;
	messageIdHeader: string;
	/** The folder the mail server no longer holds the message in. */
	leftMailboxId: string;
	/** Where it came from before that, which is where a restore puts it back. */
	originalMailboxId?: string;
}

const lookOrder = (mailbox: MailboxItem, originalMailboxId?: string): number =>
	isVirtualCopyMailbox(mailbox)
		? 2
		: mailbox.mailboxId === originalMailboxId
			? 0
			: 1;

/**
 * Ask the mail server where a message went that has left its folder, or
 * `undefined` when no folder holds it any more. A folder is skipped when it
 * cannot be opened or was renumbered since the last sync, because a uid it
 * answers with could not be stored.
 *
 * A uid that another row already has is a second copy of the same mail, not
 * this one moving.
 */
export const findDepartedMessage = async (
	deps: DepartedMessageDeps,
	message: DepartedMessage,
): Promise<{ mailboxId: string; uid: number } | undefined> => {
	const { accountId, messageId, messageIdHeader } = message;
	const syncedId = deriveMessageId(accountId, messageIdHeader);
	const mailboxes = (await deps.mailboxService.listAllByAccount(accountId))
		.filter(({ mailboxId }) => mailboxId !== message.leftMailboxId)
		.sort(
			(a, b) =>
				lookOrder(a, message.originalMailboxId) -
				lookOrder(b, message.originalMailboxId),
		);

	for (const mailbox of mailboxes) {
		const { mailboxId, fullPath, uidValidity } = mailbox;
		const uids = await deps.connection
			.openBox(fullPath, true)
			.then((box) =>
				box.uidvalidity === uidValidity
					? deps.connection.search([["HEADER", "Message-ID", messageIdHeader]])
					: [],
			)
			.catch((error: unknown): number[] => {
				deps.log.warn(
					{ accountId, messageId, mailboxId, error },
					"Could not look for a message that left its folder in this one",
				);
				return [];
			});
		if (uids.length === 0) continue;

		const rows = await deps.messageService.get([
			syncedId,
			deriveCopyMessageId(syncedId, mailboxId),
		]);
		const taken = new Set(
			rows
				.filter((row) => row.messageId !== messageId)
				.filter((row) => row.mailboxId === mailboxId)
				.map((row) => row.uid),
		);
		const free = uids.filter((uid) => !taken.has(uid));
		if (free.length > 0) return { mailboxId, uid: Math.max(...free) };
	}
	return undefined;
};
