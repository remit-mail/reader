import type { RemitClient } from "@remit/backend/client";
import { SEND_CLAIM_DEAD_AFTER_MILLIS } from "@remit/data-ports/send-claim";
import { OutboxMessageStatus } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";

const UNFILED_SEND_STOPPED =
	"Sending stopped before the result was stored, so this message may already have been delivered. Check with the recipient before sending it again.";

/**
 * Settle the messages whose worker stopped while it held the claim. Only this
 * tick can: no delivery of the job knows whether another worker is still
 * sending, and after the last delivery nothing comes back at all.
 */
export const settleStoppedSends = async (
	deps: { client: Pick<RemitClient, "outboxMessage">; log: Logger },
	now: number,
): Promise<number> => {
	const { client, log } = deps;
	const stopped = await client.outboxMessage.listClaimed(
		now - SEND_CLAIM_DEAD_AFTER_MILLIS,
	);
	let settled = 0;
	for (const claim of stopped) {
		const row = await client.outboxMessage.updateIfUnchanged(
			claim.accountConfigId,
			claim,
			{ status: OutboxMessageStatus.unfiled, lastError: UNFILED_SEND_STOPPED },
		);
		if (!row) continue;
		settled += 1;
		log.warn(
			{
				metric: "stopped_send_settled",
				accountId: claim.accountId,
				outboxMessageId: claim.outboxMessageId,
			},
			"A send stopped without a result; the message may have been delivered",
		);
	}
	return settled;
};
