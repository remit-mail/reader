import type {
	AccountFanoutEvent,
	IAccountRepository,
	IAddressRepository,
	IMailboxSpecialUseRepository,
	IMessageRepository,
	QueueProducer,
	SenderNeverSpamBackApplyEvent,
} from "@remit/data-ports";
import { FromPlacement, PlacementReason } from "@remit/domain-enums";
import {
	type PlacementDecision,
	placementVerdictRecord,
} from "./heuristics/classifyPlacement.js";
import type { PlacementMoveService } from "./placement-move.js";
import { outcomesOf } from "./side-by-side.js";

const NEVER_SPAM_BACKAPPLY_LIMIT = 500;

export interface NeverSpamBackApplyDeps {
	accountService: Pick<IAccountRepository, "listMailSourcesByAccountConfig">;
	addressService: Pick<IAddressRepository, "getAddress">;
	mailboxSpecialUseService: Pick<
		IMailboxSpecialUseRepository,
		"findJunkMailbox" | "findInboxMailbox"
	>;
	messageService: Pick<IMessageRepository, "listSenderJunk">;
	placementMoveService: Pick<
		PlacementMoveService,
		"finishStartedMoves" | "moveSideBySide"
	>;
	fanoutQueue: Pick<QueueProducer<AccountFanoutEvent>, "send">;
}

export interface NeverSpamBackApplyResult {
	outcome: "Done" | "Continued" | "FlagCleared";
	moved: number;
	skipped: number;
}

const neverSpamStands = async (
	deps: NeverSpamBackApplyDeps,
	event: SenderNeverSpamBackApplyEvent,
): Promise<boolean> => {
	const [address] = await deps.addressService.getAddress(
		event.accountConfigId,
		[event.addressId],
	);
	return address?.flags?.neverSpam?.value === true;
};

const NEVER_SPAM_DECISION: PlacementDecision = {
	verdict: {
		action: "move-to-inbox",
		confidence: "confident",
		reasons: [PlacementReason.SenderNeverSpam],
	},
	destination: "inbox",
};

/**
 * Wait, not reconcile (imap-mutations R2/R3): the selection skips rows a user
 * move or a spam report has placed, and the move binds to the settled row
 * still in Junk, so a user move that lands after the selection wins and the
 * message is counted as skipped. A redelivery re-selects what is still in
 * Junk, so the verdict is stored with the move, and a move that had already
 * started is finished first. A message that fails doesn't stop the others; the
 * delivery fails for it once they are done.
 */
export const backApplyNeverSpam = async (
	deps: NeverSpamBackApplyDeps,
	event: SenderNeverSpamBackApplyEvent,
	now: number,
): Promise<NeverSpamBackApplyResult> => {
	const result: NeverSpamBackApplyResult = {
		outcome: "Done",
		moved: 0,
		skipped: 0,
	};
	const accounts = await deps.accountService.listMailSourcesByAccountConfig(
		event.accountConfigId,
	);
	await deps.placementMoveService.finishStartedMoves(
		accounts.map(({ accountId }) => accountId),
	);
	if (!(await neverSpamStands(deps, event))) {
		return { ...result, outcome: "FlagCleared" };
	}

	const verdict = {
		placementDecidedAt: now,
		placementVerdict: placementVerdictRecord(
			NEVER_SPAM_DECISION,
			FromPlacement.Junk,
			now,
		),
		movedByRemit: true,
	};
	const mails: Array<{
		messageId: string;
		accountId: string;
		junkMailboxId: string;
		inboxMailboxId: string;
	}> = [];
	let limitReached = false;
	for (const { accountId } of accounts) {
		const junk = await deps.mailboxSpecialUseService.findJunkMailbox(accountId);
		const inbox =
			await deps.mailboxSpecialUseService.findInboxMailbox(accountId);
		if (!junk || !inbox) continue;
		const messages = await deps.messageService.listSenderJunk(
			junk.mailboxId,
			event.normalizedEmail,
			NEVER_SPAM_BACKAPPLY_LIMIT,
		);
		if (messages.length === NEVER_SPAM_BACKAPPLY_LIMIT) limitReached = true;
		for (const { messageId } of messages) {
			mails.push({
				messageId,
				accountId,
				junkMailboxId: junk.mailboxId,
				inboxMailboxId: inbox.mailboxId,
			});
		}
	}
	const outcomes = outcomesOf(
		await deps.placementMoveService.moveSideBySide(
			event.accountConfigId,
			mails,
			(mail, move) =>
				move(
					mail.messageId,
					mail.inboxMailboxId,
					mail.accountId,
					mail.junkMailboxId,
					verdict,
				),
		),
	);
	result.moved = outcomes.filter((outcome) => outcome === "filed").length;
	result.skipped = outcomes.length - result.moved;
	// A next round only after one that moved something, so the rounds end.
	if (!limitReached || result.moved === 0) return result;
	await deps.fanoutQueue.send({ body: event });
	return { ...result, outcome: "Continued" };
};
