import { randomUUID } from "node:crypto";
import {
	type FifoQueueProducer,
	type IMailboxRepository,
	type IMessageRepository,
	QUEUE_BATCH_LIMIT,
} from "@remit/data-ports";
import type {
	EraseMailEvent,
	MoveMailEvent,
} from "@remit/data-ports/mutation-events";

export interface ChangeMailDeps {
	message: IMessageRepository;
	mailbox: Pick<IMailboxRepository, "get">;
	queue: FifoQueueProducer<MoveMailEvent | EraseMailEvent>;
}

const eventOf = (accountId: string) => ({
	accountId,
	eventId: randomUUID(),
	timestamp: Date.now(),
});

/**
 * Lists mails in another folder and has the server follow. The only way that Remit
 * moves a mail: for a person, to Trash, by a filter, and an undo.
 *
 * With `from`, a mail that this folder doesn't list any more is left alone. Resolves
 * with the ids of the mails that `to` lists now.
 */
export const moveMails = async (
	{ message, queue }: ChangeMailDeps,
	accountId: string,
	messageIds: readonly string[],
	to: string,
	from?: string,
): Promise<string[]> => {
	const moved: string[] = [];
	const jobs: string[] = [];
	for (const place of await message.placesOf(messageIds)) {
		const { messageId, listedIn } = place;
		if (listedIn === to) {
			// An earlier call can have stopped before it sent the job. Two do no harm.
			if (place.mailboxId === to) moved.push(messageId);
			else jobs.push(messageId);
			continue;
		}
		if (from !== undefined && listedIn !== from) continue;
		if (await message.listIn(messageId, listedIn, to)) jobs.push(messageId);
	}
	for (let at = 0; at < jobs.length; at += QUEUE_BATCH_LIMIT) {
		const batch = jobs.slice(at, at + QUEUE_BATCH_LIMIT);
		const { refused } = await queue
			.sendBatch(
				batch.map((messageId) => {
					const body: MoveMailEvent = {
						...eventOf(accountId),
						type: "MOVE_MAIL",
						messageId,
					};
					return { body, groupId: accountId, deduplicationId: body.eventId };
				}),
			)
			.catch(() => ({ refused: new Set(batch.keys()) }));
		for (const [index, messageId] of batch.entries()) {
			if (refused.has(index)) await message.listBack(messageId, to, "none");
			else moved.push(messageId);
		}
	}
	return moved;
};

/**
 * Erases mails that a person confirmed, from the folder that lists them. A mail that
 * is still on its way there is not one of them. Resolves with the ids of the others.
 */
export const eraseMails = async (
	{ message, mailbox, queue }: ChangeMailDeps,
	accountId: string,
	mailboxId: string,
	messageIds: readonly string[],
): Promise<string[]> => {
	const { uidValidity } = await mailbox.get(accountId, mailboxId);
	const hidden = await message.hide(mailboxId, messageIds);
	if (hidden.length === 0) return [];
	const body: EraseMailEvent = {
		...eventOf(accountId),
		type: "ERASE_MAIL",
		mailboxId,
		uidValidity,
	};
	await queue
		.send({ body, groupId: accountId, deduplicationId: body.eventId })
		.catch(async (fault: unknown) => {
			for (const messageId of hidden) {
				await message.listBack(messageId, mailboxId, "none");
			}
			throw fault;
		});
	return hidden;
};
