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

export interface MovedMail {
	messageId: string;
	/** The folder that listed it before. */
	from: string;
}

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
 * mails that `to` lists now, and the folder that listed each of them before.
 */
export const moveMails = async (
	deps: ChangeMailDeps,
	accountId: string,
	messageIds: readonly string[],
	{ to, from, reason }: Move,
): Promise<MovedMail[]> => {
	const moved: MovedMail[] = [];
	const waiting: MailPlace[] = [];
	const before = new Map<string, string>();
	for (const place of await deps.message.placesOf(messageIds)) {
		const { messageId, listedIn } = place;
		before.set(messageId, listedIn === to ? place.mailboxId : listedIn);
		if (listedIn === to) {
			// An earlier call can have stopped before it sent the job. Two do no harm.
			if (place.mailboxId === to) moved.push({ messageId, from: to });
			else waiting.push(place);
			continue;
		}
		if (from !== undefined && listedIn !== from) continue;
		if (await deps.message.listIn(messageId, listedIn, to, reason)) {
			waiting.push({ ...place, listedIn: to });
		}
	}
	for (const messageId of await sendMoves(deps, accountId, waiting)) {
		moved.push({ messageId, from: before.get(messageId) ?? to });
	}
	return moved;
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
 * Ends the changes of these folders that nothing was heard of after `since`, because
 * their job was lost. A move goes out again. An erase doesn't: its mail is listed again
 * as not deleted. Resolves with the number of those.
 */
export const endLostChanges = async (
	deps: ChangeMailDeps,
	accountId: string,
	mailboxIds: readonly string[],
	since: number,
): Promise<number> => {
	const waiting = await deps.message.takeWaiting(mailboxIds, since);
	const erases = waiting.filter(({ isHidden }) => isHidden);
	for (const { messageId, listedIn } of erases) {
		await deps.message.listBack(messageId, listedIn, "delete");
	}
	await sendMoves(
		deps,
		accountId,
		waiting.filter(({ isHidden }) => !isHidden),
	);
	return erases.length;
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
