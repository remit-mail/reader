import type { AccountItem } from "@remit/data-ports";
import { CUT_OFF, type IImapConnection } from "@remit/mailbox-service";
import type { ProcessContext } from "./context.js";
import { onConnection } from "./on-connection.js";
import { withOAuthLifecycle } from "./with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "./with-oauth-lifecycle-deps.js";

/**
 * Makes a change of a person on the mail server. Whatever it throws is the end of the
 * change: the caller shows what the server has, with one message, and nothing tries it
 * again later. Resolves with false when the account has to sign in again.
 *
 * A job that comes a second time was cut off, so it only ends its change.
 */
export const makeChange = async (
	{ client, oauth, pool, log }: ProcessContext,
	account: AccountItem,
	receiveCount: number,
	work: (connection: IImapConnection) => Promise<void>,
): Promise<boolean> => {
	if (receiveCount > 1) throw new Error(CUT_OFF);
	return withOAuthLifecycle(
		buildLifecycleDeps(client.secrets, client.account, oauth),
		account,
		log,
		(credentials) => onConnection(pool.borrow(account, credentials), work),
	);
};
