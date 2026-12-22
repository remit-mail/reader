import { createHash } from "node:crypto";
import type {
	IJunkRescueRepository,
	IMailboxSpecialUseRepository,
	MessageItem,
	UpdateMessageInput,
} from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import { PlacementReason } from "@remit/domain-enums";
import type { ParsedMail } from "mailparser";
import type { FolderRoleMailboxes } from "./folder-placement.js";
import {
	decidePlacement,
	type FolderPlacement,
	type JunkExit,
	placementVerdictRecord,
} from "./heuristics/classifyPlacement.js";
import type { PlacementMoveService } from "./placement-move.js";
import type { SenderPlacement } from "./sender-placement.js";

export interface PlaceMessageDeps {
	mailboxSpecialUseService: Pick<
		IMailboxSpecialUseRepository,
		"findArchiveMailbox"
	>;
	placementMoveService: Pick<PlacementMoveService, "moveMessage">;
	junkRescueService: IJunkRescueRepository;
	log: { info(obj: Record<string, unknown>, msg: string): void };
}

export interface PlaceMessageInput {
	account: { accountId: string; accountConfigId: string };
	message: MessageItem;
	parsed: ParsedMail;
	raw: Buffer;
	placement: FolderPlacement;
	roles: FolderRoleMailboxes;
	sender: SenderPlacement;
	junk: boolean;
	move: boolean;
	junkExit: JunkExit;
	now: number;
}

export type PlacementUpdate = Pick<
	UpdateMessageInput,
	"placementDecidedAt" | "placementVerdict" | "movedByRemit"
>;

export type PlaceMessageResult =
	| { state: "Skipped" }
	| { state: "Decided"; update: PlacementUpdate };

const IDENTITY_HEADERS = ["date", "from", "subject"];
const BLANK_LINE = /\r?\n\r?\n/;

/**
 * What stays the same about a message when something puts it back in Junk: its
 * Message-ID header, or a hash of its content when it has none. The hash reads
 * the header lines as sent, because mailparser answers the current time for a
 * date it cannot read, and skips the other headers, because a server may add
 * its own when it files the mail.
 */
const rescueIdentityOf = (parsed: ParsedMail, raw: Buffer): string => {
	const { messageId, headerLines } = parsed;
	if (messageId && isValidMessageId(messageId)) return messageId;

	const hash = createHash("sha256");
	for (const { key, line } of headerLines) {
		if (IDENTITY_HEADERS.includes(key)) hash.update(`${line}\r\n`);
	}
	const bodyStart = raw.toString("latin1").search(BLANK_LINE);
	if (bodyStart !== -1) hash.update(raw.subarray(bodyStart));
	return `sha256:${hash.digest("hex")}`;
};

/**
 * Moves a message where {@link decidePlacement} says. Once Remit has recorded
 * that it rescued a message from Junk, it leaves that mail there when something
 * else puts it back. The rescue is recorded after its move is filed,
 * so a move that was not filed is tried again. Suppression is therefore
 * eventual: copies of one message that arrive at the same time can each move
 * before the first record lands, and later arrivals stay.
 *
 * A sender marked Never in Spam is the owner's standing rule, so that mail
 * leaves Junk on every arrival.
 */
export const placeMessage = async (
	deps: PlaceMessageDeps,
	input: PlaceMessageInput,
): Promise<PlaceMessageResult> => {
	const { account, message, placement, roles, sender, junk, now } = input;
	const archiveMailbox = sender.autoArchive
		? await deps.mailboxSpecialUseService.findArchiveMailbox(account.accountId)
		: null;
	const decision = decidePlacement(
		message,
		placement,
		sender.senderTrust,
		sender.senderOverride,
		junk,
		archiveMailbox !== null,
		input.junkExit,
	);
	const record = placementVerdictRecord(decision, placement, now);
	const decided: PlacementUpdate = {
		placementDecidedAt: now,
		...(record ? { placementVerdict: record } : {}),
	};

	const { verdict, destination } = decision;
	const target =
		destination === undefined
			? null
			: {
					inbox: roles.inboxMailbox,
					junk: roles.junkMailbox,
					archive: archiveMailbox,
				}[destination];
	if (!input.move || !target || target.mailboxId === message.mailboxId) {
		return { state: "Decided", update: decided };
	}

	const rescueIdentity =
		verdict.action === "move-to-inbox" &&
		!verdict.reasons.includes(PlacementReason.SenderNeverSpam)
			? rescueIdentityOf(input.parsed, input.raw)
			: undefined;
	if (
		rescueIdentity &&
		(await deps.junkRescueService.isRecorded(account.accountId, rescueIdentity))
	) {
		deps.log.info(
			{ messageId: message.messageId, accountId: account.accountId },
			"Left in Junk: Remit already moved this message out once",
		);
		return { state: "Decided", update: { placementDecidedAt: now } };
	}

	deps.log.info(
		{
			messageId: message.messageId,
			accountId: account.accountId,
			placement,
			action: verdict.action,
			confidence: verdict.confidence,
			reasons: verdict.reasons,
			destination,
			destinationMailboxId: target.mailboxId,
		},
		"Placement verdict",
	);
	const outcome = await deps.placementMoveService.moveMessage(
		account.accountConfigId,
		message.messageId,
		target.mailboxId,
		account.accountId,
		message.mailboxId,
	);
	if (outcome !== "filed") return { state: "Skipped" };
	if (rescueIdentity) {
		await deps.junkRescueService.record(account.accountId, rescueIdentity);
	}
	return { state: "Decided", update: { ...decided, movedByRemit: true } };
};
