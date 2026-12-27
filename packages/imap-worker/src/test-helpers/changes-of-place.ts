import type { MailboxItem } from "@remit/data-ports";
import { PlacementMoveService } from "@remit/mailbox-service";
import type { World } from "./test-world.js";

export type Kind = "move to Trash" | "permanent delete" | "move" | "filing";

export const KINDS: Kind[] = [
	"move to Trash",
	"permanent delete",
	"move",
	"filing",
];

/** A person, or for a filing a filter, asks for a change that a job has to carry out. */
export const askFor = async (
	kind: Kind,
	{ client, account }: World,
	messageId: string,
	source: MailboxItem,
	destination: MailboxItem,
): Promise<void> => {
	const { accountId, accountConfigId } = account;
	if (kind === "move to Trash" || kind === "permanent delete") {
		await client.messageMove.deleteMessage(
			accountConfigId,
			messageId,
			accountId,
			{ permanent: kind === "permanent delete" },
		);
		return;
	}
	const mover =
		kind === "move"
			? client.messageMove
			: new PlacementMoveService({
					messageService: client.message,
					markerService: client.placementMove,
					addressService: client.address,
					mailboxSpecialUseService: client.mailboxSpecialUse,
					mailboxService: client.mailbox,
					queue: client.queues.messageManagement,
				});
	await mover.moveMessage(
		accountConfigId,
		messageId,
		destination.mailboxId,
		accountId,
		source.mailboxId,
	);
};
