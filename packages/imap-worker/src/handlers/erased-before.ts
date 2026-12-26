import type { AccountItem, MessageItem } from "@remit/data-ports";
import { MessageStatus } from "@remit/domain-enums";
import { couldBeSameMail } from "@remit/mailbox-service";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import { requestSearch } from "./departed-message.js";

/**
 * Has every folder asked for mail that Empty Trash may have erased. These rows are
 * given back as not deleted, and the search removes each whose mail is nowhere.
 *
 * One search is for all of them, because each asks the whole account. It keeps a
 * row with labels while another row lists a copy, unless it is about that very
 * mail. So each such mail gets a search of its own.
 */
export const requestSearchForErased = async (
	ctx: ProcessContext,
	account: AccountItem,
	rows: readonly Pick<MessageItem, "messageId">[],
): Promise<void> => {
	const [first] = rows;
	if (!first) return;
	const labelled = await labelledWithCopy(
		ctx,
		account,
		rows.map(({ messageId }) => messageId),
	);
	for (const messageId of new Set([first.messageId, ...labelled])) {
		await requestSearch(emitFrom(ctx), account, messageId, { isErase: true });
	}
};

const labelledWithCopy = async (
	{ client }: ProcessContext,
	{ accountConfigId, accountId }: AccountItem,
	messageIds: string[],
): Promise<string[]> => {
	const labels = await client.messageLabel.listByMessageIds(messageIds);
	if (labels.length === 0) return [];
	const labelled = new Set(labels.map(({ messageId }) => messageId));
	const candidates = (dates: number[], ids: string[]) =>
		client.message.listIdentityCandidates(
			accountConfigId,
			accountId,
			dates,
			ids,
		);
	const own = await candidates([], [...labelled]);
	const alike = Map.groupBy(
		await candidates(
			own.flatMap(({ sentDate }) => sentDate ?? []),
			[],
		),
		({ sentDate }) => sentDate,
	);
	return own
		.filter((mail) =>
			alike
				.get(mail.sentDate)
				?.some(
					(other) =>
						other.messageId !== mail.messageId &&
						other.status !== MessageStatus.deleted &&
						couldBeSameMail(other, mail),
				),
		)
		.map(({ messageId }) => messageId);
};
