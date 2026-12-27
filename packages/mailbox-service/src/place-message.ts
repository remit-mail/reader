import type {
	IJunkRescueRepository,
	IMailboxSpecialUseRepository,
	MessageItem,
	UpdateMessageInput,
} from "@remit/data-ports";
import { ROLE_SPECIAL_USE } from "@remit/data-ports/folder-role";
import { isValidMessageId } from "@remit/data-ports/id";
import { PlacementReason } from "@remit/domain-enums";
import type { FolderRole } from "@remit/mail-oauth-service";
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
		"findArchiveMailbox" | "listByMailboxId"
	>;
	placementMoveService: Pick<PlacementMoveService, "moveMessage">;
	junkRescueService: IJunkRescueRepository;
	log: { info(obj: Record<string, unknown>, msg: string): void };
}

export interface PlaceMessageInput {
	account: { accountId: string; accountConfigId: string };
	message: MessageItem;
	/** The folder that lists it. */
	listedIn: string;
	parsed: ParsedMail;
	contentHash: string;
	placement: FolderPlacement;
	roles: FolderRoleMailboxes;
	sender: SenderPlacement;
	junk: boolean;
	move: boolean;
	/** The person can have seen the mail where it is, so nothing moves it. */
	textIsLate: boolean;
	junkExit: JunkExit;
	/** Where the spam check may not put mail of this account. */
	spamCheckKeepsOutOf: () => Promise<readonly FolderRole[]>;
	now: number;
}

export type PlacementUpdate = Pick<
	UpdateMessageInput,
	"placementDecidedAt" | "placementVerdict" | "movedByRemit"
>;

export type PlaceMessageResult =
	| { state: "Skipped" }
	/** Judged junk, and left where it is: the server empties Junk, or the text came late. */
	| { state: "KeptFromJunk"; update: PlacementUpdate }
	| { state: "Decided"; update: PlacementUpdate };

/** A rescue is recorded by content hash; older records hold the Message-ID header. */
const recordedIdentitiesOf = (
	contentHash: string,
	{ messageId }: ParsedMail,
): string[] =>
	messageId && isValidMessageId(messageId)
		? [contentHash, messageId]
		: [contentHash];

/** Asks the server's own flag, because a person can appoint any folder as Junk. */
const mayNotMoveTo = async (
	deps: PlaceMessageDeps,
	{ spamCheckKeepsOutOf }: PlaceMessageInput,
	mailboxId: string,
): Promise<boolean> => {
	const roles = await spamCheckKeepsOutOf();
	if (roles.length === 0) return false;
	const flags = await deps.mailboxSpecialUseService.listByMailboxId(mailboxId);
	return flags.some(({ specialUse }) =>
		roles.some((role) => ROLE_SPECIAL_USE[role] === specialUse),
	);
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
 *
 * Junk mail stays where it is when the mail server empties the Junk folder, or a
 * wrong answer would cost the person that mail. A mail whose text came late stays
 * where it is whatever is decided.
 */
export const placeMessage = async (
	deps: PlaceMessageDeps,
	input: PlaceMessageInput,
): Promise<PlaceMessageResult> => {
	const { account, message, listedIn, placement, roles, sender, junk, now } =
		input;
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
	if (!input.move || !target || target.mailboxId === listedIn) {
		return { state: "Decided", update: decided };
	}

	if (
		destination === "junk" &&
		(input.textIsLate || (await mayNotMoveTo(deps, input, target.mailboxId)))
	) {
		return {
			state: "KeptFromJunk",
			update: {
				...decided,
				...(record ? { placementVerdict: { ...record, dryRun: true } } : {}),
			},
		};
	}

	if (input.textIsLate) {
		return { state: "Decided", update: { placementDecidedAt: now } };
	}

	const isRescue =
		verdict.action === "move-to-inbox" &&
		!verdict.reasons.includes(PlacementReason.SenderNeverSpam);
	if (
		isRescue &&
		(await deps.junkRescueService.isRecorded(
			account.accountId,
			recordedIdentitiesOf(input.contentHash, input.parsed),
		))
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
		listedIn,
	);
	if (outcome !== "filed") return { state: "Skipped" };
	if (isRescue) {
		await deps.junkRescueService.record(account.accountId, input.contentHash);
	}
	return { state: "Decided", update: { ...decided, movedByRemit: true } };
};
