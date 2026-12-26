import type {
	AccountItem,
	IMessageRepository,
	MessageItem,
} from "@remit/data-ports";
import { ENVELOPES_PER_FETCH } from "./find-mail.js";
import { isSameEnvelopeAndSize, sightedMailOf } from "./mail-identity.js";
import type { IImapConnection } from "./types.js";

/**
 * The UIDs of the open folder where the server shows the very mail that the only
 * row at that UID describes. It is what a caller has to know before it erases a
 * mail and says `Gone`. It never allows an erase, and a UID that is left out only
 * means that nothing was proven.
 */
export const recognisedUids = async (
	messageService: Pick<IMessageRepository, "listIdentityCandidates">,
	{
		accountConfigId,
		accountId,
	}: Pick<AccountItem, "accountConfigId" | "accountId">,
	connection: Pick<IImapConnection, "fetchEnvelopeSnapshots">,
	rows: readonly Pick<MessageItem, "messageId" | "uid">[],
): Promise<Set<number>> => {
	const rowsAt = Map.groupBy(rows, ({ uid }) => uid);
	const lone = rows.filter(({ uid }) => rowsAt.get(uid)?.length === 1);
	const recognised = new Set<number>();
	for (let start = 0; start < lone.length; start += ENVELOPES_PER_FETCH) {
		const asked = lone.slice(start, start + ENVELOPES_PER_FETCH);
		const served = await connection.fetchEnvelopeSnapshots(
			asked.map(({ uid }) => uid),
		);
		const mailAt = new Map(
			served.map((mail) => [mail.uid, sightedMailOf(mail)]),
		);
		const stored = await messageService.listIdentityCandidates(
			accountConfigId,
			accountId,
			[],
			asked.map(({ messageId }) => messageId),
		);
		for (const row of stored) {
			const mail = mailAt.get(row.uid);
			if (mail && isSameEnvelopeAndSize(mail, row)) recognised.add(row.uid);
		}
	}
	return recognised;
};
