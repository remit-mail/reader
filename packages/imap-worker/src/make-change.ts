import type { AccountItem } from "@remit/data-ports";
import {
	type IImapConnection,
	MoveBrokenOffError,
	RefusedForNowError,
} from "@remit/mailbox-service";
import type { ProcessContext } from "./context.js";
import { withOAuthLifecycle } from "./with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "./with-oauth-lifecycle-deps.js";

/**
 * Makes a change of a person on the mail server. Whatever it throws is the end of the
 * change: the caller shows what the server has, with one message, and nothing tries it
 * again later. Resolves with false when the account has to sign in again.
 *
 * Only when the connection drops does the change run once more, at once. So `work`
 * reads itself what is left to do.
 */
export const makeChange = (
	{ client, oauth, pool, log }: ProcessContext,
	account: AccountItem,
	work: (connection: IImapConnection) => Promise<void>,
): Promise<boolean> =>
	withOAuthLifecycle(
		buildLifecycleDeps(client.secrets, client.account, oauth),
		account,
		log,
		async (credentials) => {
			const run = async (isAgain: boolean): Promise<void> => {
				const scope = pool.borrow(account, credentials);
				let connection: IImapConnection | undefined;
				const hasDropped = await (async () => {
					connection = await scope.getConnection();
					await work(connection);
					return false;
				})()
					.catch((error: unknown) => {
						const isAnswer =
							error instanceof RefusedForNowError ||
							error instanceof MoveBrokenOffError;
						if (isAgain || isAnswer || connection?.isConnected !== false) {
							throw error;
						}
						return true;
					})
					.finally(() => scope.release());
				if (hasDropped) await run(true);
			};
			await run(false);
		},
	);
