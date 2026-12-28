import {
	type IImapConnection,
	MoveBrokenOffError,
	RefusedForNowError,
} from "@remit/mailbox-service";
import type { BorrowedConnection } from "./connection-pool.js";

/**
 * Runs `work` on a connection of the account. Only when that connection drops does it
 * run once more, at once and on a new one. So `work` reads itself what is left to do.
 */
export const onConnection = async <T>(
	borrowed: BorrowedConnection,
	work: (connection: IImapConnection) => Promise<T>,
): Promise<T> => {
	let connection: IImapConnection | undefined;
	const run = (): Promise<T> =>
		borrowed
			.getConnection()
			.then((opened) => {
				connection = opened;
				return work(opened);
			})
			.finally(() => borrowed.release());
	return run().catch((error: unknown) => {
		const isAnswer =
			error instanceof RefusedForNowError ||
			error instanceof MoveBrokenOffError;
		if (isAnswer || connection?.isConnected !== false) throw error;
		return run();
	});
};
