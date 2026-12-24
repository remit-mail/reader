import type { AccountMail } from "@remit/data-ports";
import type { CascadeServices } from "./cascade.js";

/** A whole number of purge batches. */
const PAGE_SIZE = 1000;

/** All mail of these accounts, page by page, also what arrives meanwhile. */
export async function* mailPagesOf(
	{ messageService }: Pick<CascadeServices, "messageService">,
	accountIds: readonly string[],
): AsyncGenerator<AccountMail[]> {
	let continuationToken: string | undefined;
	do {
		const page = await messageService.listByAccounts(accountIds, {
			limit: PAGE_SIZE,
			continuationToken,
		});
		if (page.items.length > 0) yield page.items;
		continuationToken = page.continuationToken;
	} while (continuationToken !== undefined);
}
