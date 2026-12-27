import type {
	AccountItem,
	IMessageRepository,
	MessageItem,
} from "@remit/data-ports";
import { ENVELOPES_PER_FETCH } from "./find-mail.js";
import {
	canBeMailOf,
	isSameEnvelopeAndSize,
	sightedMailOf,
} from "./mail-identity.js";
import type { IImapConnection } from "./types.js";

/**
 * What the server shows at the UIDs of these rows of the open folder. Read before
 * an erase, because after it there is nothing left to compare.
 *
 * - `recognised`: the very mail that the only row at that UID describes, which a
 *   caller has to know before it says `Gone`.
 * - `unproven`: no mail that one of the rows at that UID can be. The folder is read
 *   again first.
 */
export const recognisedUids = async (
	messageService: Pick<IMessageRepository, "listIdentityCandidates">,
	{
		accountConfigId,
		accountId,
	}: Pick<AccountItem, "accountConfigId" | "accountId">,
	connection: Pick<IImapConnection, "fetchEnvelopeSnapshots">,
	rows: readonly Pick<MessageItem, "messageId" | "uid">[],
): Promise<{ recognised: Set<number>; unproven: Set<number> }> => {
	const rowsAt = Map.groupBy(rows, ({ uid }) => uid);
	const uids = [...rowsAt.keys()].filter((uid) => uid > 0);
	const recognised = new Set<number>();
	const unproven = new Set<number>();
	for (let start = 0; start < uids.length; start += ENVELOPES_PER_FETCH) {
		const asked = uids.slice(start, start + ENVELOPES_PER_FETCH);
		const served = await connection.fetchEnvelopeSnapshots(asked);
		const mailAt = new Map(
			served
				.filter(({ envelope }) => envelope)
				.map((mail) => [mail.uid, sightedMailOf(mail)]),
		);
		const stored = Map.groupBy(
			await messageService.listIdentityCandidates(
				accountConfigId,
				accountId,
				[],
				asked.flatMap((uid) =>
					(rowsAt.get(uid) ?? []).map(({ messageId }) => messageId),
				),
			),
			({ uid }) => uid,
		);
		for (const uid of asked) {
			const mail = mailAt.get(uid);
			const here = stored.get(uid) ?? [];
			if (!mail || !here.some((row) => canBeMailOf(row, mail))) {
				unproven.add(uid);
				continue;
			}
			const [only, ...others] = here;
			if (only && others.length === 0 && isSameEnvelopeAndSize(mail, only)) {
				recognised.add(uid);
			}
		}
	}
	return { recognised, unproven };
};
