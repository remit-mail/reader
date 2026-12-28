import { randomUUID } from "node:crypto";
import type {
	FifoQueueProducer,
	IMailboxRepository,
	IMessageRepository,
	MailPlace,
	MoveReason,
} from "@remit/data-ports";
import type {
	EraseMailEvent,
	MoveMailEvent,
} from "@remit/data-ports/mutation-events";
import { inGroups } from "./side-by-side.js";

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
	threadId: string;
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

export type MoveMails = (
	accountId: string,
	messageIds: readonly string[],
	move: Move,
) => Promise<MovedMail[]>;

/**
 * Lists mails in another folder and has the server follow. The only way that Remit
 * moves a mail: for a person, to Trash, by a filter, and an undo. Resolves with the
 * mails that `to` lists now, and the folder that listed each of them before.
 *
 * It throws when the queue refuses a job. The same call again finishes the rest.
 */
export const moveMails = async (
	deps: ChangeMailDeps,
	accountId: string,
	messageIds: readonly string[],
	{ to, from, reason }: Move,
): Promise<MovedMail[]> => {
	const list = async (place: MailPlace): Promise<MovedMail[]> => {
		const { messageId, threadId, mailboxId, listedIn } = place;
		// An earlier call can have stopped before it sent the job. Two do no harm.
		if (listedIn === to) return [{ messageId, threadId, from: mailboxId }];
		if (from !== undefined && listedIn !== from) return [];
		const isListed = await deps.message.listIn(messageId, listedIn, to, reason);
		return isListed ? [{ messageId, threadId, from: listedIn }] : [];
	};
	return inGroups(await deps.message.placesOf(messageIds), async (group) => {
		const moved = (await Promise.all(group.map(list))).flat();
		await sendMoves(
			deps,
			accountId,
			moved
				.filter((mail) => mail.from !== to)
				.map(({ messageId }) => ({ messageId, listedIn: to })),
		);
		return moved;
	});
};

/** Sends the jobs of at most ten mails. One that the queue refuses is listed back. */
const sendMoves = async (
	{ message, queue }: ChangeMailDeps,
	accountId: string,
	mails: readonly Pick<MailPlace, "messageId" | "listedIn">[],
): Promise<void> => {
	if (mails.length === 0) return;
	const listBack = async (refused: typeof mails): Promise<void> => {
		for (const { messageId, listedIn } of refused) {
			await message.listBack(messageId, listedIn, "none");
		}
	};
	const { refused } = await queue
		.sendBatch(
			mails.map(({ messageId }) => {
				const body: MoveMailEvent = {
					...eventOf(accountId),
					type: "MOVE_MAIL",
					messageId,
				};
				return { body, groupId: accountId, deduplicationId: body.eventId };
			}),
		)
		.catch(async (fault: unknown) => {
			await listBack(mails);
			throw fault;
		});
	if (refused.size === 0) return;
	await listBack(mails.filter((_, index) => refused.has(index)));
	throw new Error(`The queue refused the move of ${refused.size} mails`);
};

const sendAgain = async (
	deps: ChangeMailDeps,
	accountId: string,
	waiting: readonly MailPlace[],
): Promise<void> => {
	const moves = waiting.filter(({ isHidden }) => !isHidden);
	await inGroups(moves, async (group) => {
		await sendMoves(deps, accountId, group);
		return [];
	});
};

/**
 * Sends the moves of these folders that wait, for a bulk job that was cut off before
 * it had sent them. An erase is left to its own job, which can wait for hours while
 * the mail server refuses for now.
 */
export const sendWaitingMoves = async (
	deps: ChangeMailDeps,
	accountId: string,
	mailboxIds: readonly string[],
): Promise<void> =>
	sendAgain(
		deps,
		accountId,
		await deps.message.takeWaiting(mailboxIds, Date.now()),
	);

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
	await sendAgain(deps, accountId, waiting);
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
