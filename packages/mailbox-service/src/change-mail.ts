import { randomUUID } from "node:crypto";
import {
	type FifoQueueProducer,
	type IMailboxRepository,
	type IMessageRepository,
	type MailPlace,
	type MoveReason,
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

/** Where mails go, from where, and why when Remit decided it. */
export interface Move {
	to: string;
	/** A mail that this folder doesn't list any more is left alone. */
	from?: string;
	reason?: MoveReason;
}

/**
 * Lists mails in another folder and has the server follow. The only way that Remit
 * moves a mail: for a person, to Trash, by a filter, and an undo. Resolves with the
 * ids of the mails that `to` lists now.
 */
export const moveMails = async (
	deps: ChangeMailDeps,
	accountId: string,
	messageIds: readonly string[],
	{ to, from, reason }: Move,
): Promise<string[]> => {
	const moved: string[] = [];
	const waiting: MailPlace[] = [];
	for (const place of await deps.message.placesOf(messageIds)) {
		const { messageId, listedIn } = place;
		if (listedIn === to) {
			// An earlier call can have stopped before it sent the job. Two do no harm.
			if (place.mailboxId === to) moved.push(messageId);
			else waiting.push(place);
			continue;
		}
		if (from !== undefined && listedIn !== from) continue;
		if (await deps.message.listIn(messageId, listedIn, to, reason)) {
			waiting.push({ ...place, listedIn: to });
		}
	}
	return [...moved, ...(await sendMoves(deps, accountId, waiting))];
};

/** Lists a mail back whose job the queue refused, and resolves with the ids of the others. */
const sendMoves = async (
	{ message, queue }: ChangeMailDeps,
	accountId: string,
	places: readonly MailPlace[],
): Promise<string[]> => {
	const sent: string[] = [];
	for (let at = 0; at < places.length; at += QUEUE_BATCH_LIMIT) {
		const batch = places.slice(at, at + QUEUE_BATCH_LIMIT);
		const { refused } = await queue
			.sendBatch(
				batch.map(({ messageId }) => {
					const body: MoveMailEvent = {
						...eventOf(accountId),
						type: "MOVE_MAIL",
						messageId,
					};
					return { body, groupId: accountId, deduplicationId: body.eventId };
				}),
			)
			.catch(() => ({ refused: new Set(batch.keys()) }));
		for (const [index, { messageId, listedIn }] of batch.entries()) {
			if (refused.has(index)) {
				await message.listBack(messageId, listedIn, "none");
			} else {
				sent.push(messageId);
			}
		}
	}
	return sent;
};

/**
 * Sends the jobs of all moves out of these folders again. A job over many mails that
 * was cut off and runs again no longer finds the mails that it listed elsewhere.
 */
export const sendWaitingMoves = async (
	deps: ChangeMailDeps,
	accountId: string,
	mailboxIds: readonly string[],
): Promise<void> => {
	const waiting = await deps.message.listWaitingMoves(mailboxIds);
	await sendMoves(deps, accountId, waiting);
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
