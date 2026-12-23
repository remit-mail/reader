/**
 * Start a read whose answer is awaited later, or not at all, so it runs beside
 * the reads before it. Its failure is thrown where the answer is awaited, and
 * nowhere else: unmarked, it would end the process as an unhandled rejection.
 */
export const startRead = <T>(read: Promise<T>): Promise<T> => {
	read.catch(() => undefined);
	return read;
};
