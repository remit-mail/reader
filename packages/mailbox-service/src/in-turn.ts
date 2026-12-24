/**
 * Runs `work` once every earlier work under the same key has ended, well or not.
 * `turns` holds only what is running or waiting.
 */
export const inTurn = async <T>(
	turns: Map<string, Promise<unknown>>,
	key: string,
	work: () => Promise<T>,
): Promise<T> => {
	const turn = Promise.allSettled([turns.get(key)]).then(work);
	turns.set(key, turn);
	return turn.finally(() => {
		if (turns.get(key) === turn) turns.delete(key);
	});
};
