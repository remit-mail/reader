import type {
	IAccountRepository,
	ILabelMailboxRepository,
	ILabelRepository,
	IMailboxRepository,
	IMessageLabelRepository,
	IMessageRepository,
} from "@remit/data-ports";
import type {
	MessageMoveService,
	MovedMessage,
	MoveOptions,
} from "./message-move.js";
import {
	folderInAccount,
	ownedMessages,
	ownedMessagesByAccount,
	settledFolder,
} from "./ownership.js";
import { accept, invalid, type Refusable } from "./refusal.js";

export type MoveTarget = { mailboxId: string } | { labelId: string };

export type MoveDestination =
	| { kind: "Folder"; mailboxId: string }
	| { kind: "Label"; mailboxId: string; labelId: string };

export interface DestinationDeps {
	mailbox: Pick<IMailboxRepository, "get">;
	label: Pick<ILabelRepository, "get">;
	labelMailbox: Pick<ILabelMailboxRepository, "get">;
}

export interface MoveMessagesDeps extends DestinationDeps {
	message: Pick<IMessageRepository, "get">;
	account: Pick<IAccountRepository, "listAllByAccountConfig">;
	messageMove: Pick<MessageMoveService, "moveMessages">;
	messageLabel: Pick<IMessageLabelRepository, "apply" | "listByMessageIds">;
}

export interface PlannedMove {
	accountId: string;
	messageIds: string[];
	destination: MoveDestination;
}

export interface MovedGroup {
	accountId: string;
	destinationMailboxId: string;
	moved: MovedMessage[];
	delayedMessageIds: string[];
	/** The label the move put on `messageIds`, which did not carry it before. */
	newLabel?: { labelId: string; messageIds: string[] };
	/** What ended the batch early, after some of it had moved. */
	fault?: unknown;
}

// A destination binds only to a folder of the account itself that the mail
// server has confirmed: the row records the destination before the move
// settles, so binding to a folder that may never exist leaves the message
// pointing at nothing (imap-mutations R2: wait).
const confirmedFolder = async (
	deps: Pick<DestinationDeps, "mailbox">,
	accountId: string,
	mailboxId: string,
): Promise<Refusable<string>> => {
	const folder = await deps.mailbox.get(accountId, mailboxId);
	const owned = folderInAccount(folder, accountId, "act");
	if (!owned.ok) return owned;
	const settled = settledFolder(folder);
	if (!settled.ok) return settled;
	return accept(folder.mailboxId);
};

// A label is a folder in each account plus a tag on the message, the way a
// label filter files new mail: its destination is the label's folder in the
// account the messages are in.
export const resolveMoveDestination = async (
	deps: DestinationDeps,
	accountConfigId: string,
	accountId: string,
	target: MoveTarget,
): Promise<Refusable<MoveDestination>> => {
	if ("mailboxId" in target) {
		const folder = await confirmedFolder(deps, accountId, target.mailboxId);
		if (!folder.ok) return folder;
		return accept({ kind: "Folder", mailboxId: folder.value });
	}
	const label = await deps.label.get(accountConfigId, target.labelId);
	const mapped = await deps.labelMailbox.get(label.labelId, accountId);
	if (!mapped) {
		return invalid(
			`Label “${label.name}” has no folder in this account yet. Create the label again to add the missing folder`,
		);
	}
	const folder = await confirmedFolder(deps, accountId, mapped.mailboxId);
	if (!folder.ok) return folder;
	return accept({
		kind: "Label",
		mailboxId: folder.value,
		labelId: label.labelId,
	});
};

const groupsFor = async (
	deps: MoveMessagesDeps,
	accountConfigId: string,
	messageIds: string[],
	target: MoveTarget,
): Promise<Refusable<Map<string, string[]>>> => {
	if ("labelId" in target) {
		return ownedMessagesByAccount(deps, messageIds, accountConfigId, "act");
	}
	const owned = await ownedMessages(deps, messageIds, accountConfigId, "act");
	if (!owned.ok) return owned;
	return accept(new Map([[owned.value, messageIds]]));
};

const applyNewLabel = async (
	deps: Pick<MoveMessagesDeps, "messageLabel">,
	accountConfigId: string,
	labelId: string,
	group: MovedGroup,
): Promise<void> => {
	const messageIds = group.moved.map(({ messageId }) => messageId);
	const labelled = new Set(
		(await deps.messageLabel.listByMessageIds(messageIds))
			.filter((row) => row.labelId === labelId)
			.map((row) => row.messageId),
	);
	const newLabel = { labelId, messageIds: [] as string[] };
	group.newLabel = newLabel;
	for (const messageId of messageIds) {
		await deps.messageLabel.apply({ accountConfigId, messageId, labelId });
		if (!labelled.has(messageId)) newLabel.messageIds.push(messageId);
	}
};

/**
 * Moves each account's messages in turn. A failure ends the batch. It throws
 * only when no message moved: otherwise the caller has to learn which ones did,
 * and where each one came from.
 */
export const movePlanned = async (
	deps: Pick<MoveMessagesDeps, "messageMove" | "messageLabel">,
	accountConfigId: string,
	planned: readonly PlannedMove[],
	options: MoveOptions = {},
): Promise<MovedGroup[]> => {
	const groups: MovedGroup[] = [];
	for (const { accountId, messageIds, destination } of planned) {
		const group: MovedGroup = {
			accountId,
			destinationMailboxId: destination.mailboxId,
			moved: [],
			delayedMessageIds: [],
		};
		groups.push(group);
		const move = async (): Promise<void> => {
			Object.assign(
				group,
				await deps.messageMove.moveMessages(
					accountConfigId,
					messageIds,
					destination.mailboxId,
					accountId,
					options,
				),
			);
			if (destination.kind === "Label") {
				await applyNewLabel(deps, accountConfigId, destination.labelId, group);
			}
		};
		await move().catch((fault: unknown) => {
			if (groups.every(({ moved }) => moved.length === 0)) throw fault;
			group.fault = fault;
		});
		if (group.fault) break;
	}
	return groups;
};

// A folder belongs to one account, so a folder move takes one account's
// messages. A label has a folder in every account, so a label move files each
// account's messages into that account's folder. Every destination resolves
// before the first move is written, so a refusal lands before any part of the
// batch has committed.
export const moveMessagesTo = async (
	deps: MoveMessagesDeps,
	accountConfigId: string,
	messageIds: string[],
	target: MoveTarget,
	options: MoveOptions = {},
): Promise<Refusable<MovedGroup[]>> => {
	const groups = await groupsFor(deps, accountConfigId, messageIds, target);
	if (!groups.ok) return groups;
	const planned: PlannedMove[] = [];
	for (const [accountId, ids] of groups.value) {
		const destination = await resolveMoveDestination(
			deps,
			accountConfigId,
			accountId,
			target,
		);
		if (!destination.ok) return destination;
		planned.push({
			accountId,
			messageIds: ids,
			destination: destination.value,
		});
	}
	return accept(await movePlanned(deps, accountConfigId, planned, options));
};
