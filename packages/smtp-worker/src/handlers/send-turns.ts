/**
 * The deliveries this process is working on, by outbox message. One map for
 * everything that sends the same person's mail: the worker process, or on
 * Cloudflare the tenant's Durable Object. Two of them would each take the
 * other's live claim for dead.
 */
export type SendTurns = Map<string, Promise<void>>;

/** Run `work` once every earlier delivery of the same message has ended. */
export const inTurn = async (
	turns: SendTurns,
	outboxMessageId: string,
	work: () => Promise<void>,
): Promise<void> => {
	const turn = Promise.allSettled([turns.get(outboxMessageId)]).then(work);
	turns.set(outboxMessageId, turn);
	await turn.finally(() => {
		if (turns.get(outboxMessageId) === turn) turns.delete(outboxMessageId);
	});
};
