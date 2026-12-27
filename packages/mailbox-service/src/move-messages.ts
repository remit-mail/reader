import type {
	IAccountRepository,
	ILabelMailboxRepository,
	ILabelRepository,
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	IMessageLabelRepository,
	IMessageRepository,
} from "@remit/data-ports";
import type { Move, MovedMail, MoveMails } from "./change-mail.js";
import {
	folderInAccount,
	ownedMessagesByAccount,
	settledFolder,
	withinOneAccount,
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
	message: Pick<IMessageRepository, "placesOf">;
	account: Pick<IAccountRepository, "listAllByAccountConfig">;
	mailboxSpecialUse: Pick<IMailboxSpecialUseRepository, "findTrashMailbox">;
	moveMails: MoveMails;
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
	/** The Trash folder, when that is where they went. */
	trashMailboxId?: string;
	moved: MovedMail[];
	/** The label the move put on `messageIds`, which did not carry it before. */
	newLabel?: { labelId: string; messageIds: string[] };
}

// A destination binds only to a folder of the account itself that the mail
// server has confirmed: a message can't go to a folder that may never exist
// (imap-mutations R2: wait).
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
	const owned = await ownedMessagesByAccount(
		deps,
		messageIds,
		accountConfigId,
		"act",
	);
	if (!owned.ok || "labelId" in target) return owned;
	return withinOneAccount(owned.value);
};

const applyNewLabel = async (
	deps: Pick<MoveMessagesDeps, "messageLabel">,
	accountConfigId: string,
	labelId: string,
	messageIds: string[],
): Promise<MovedGroup["newLabel"]> => {
	const labelled = new Set(
		(await deps.messageLabel.listByMessageIds(messageIds))
			.filter((row) => row.labelId === labelId)
			.map((row) => row.messageId),
	);
	for (const messageId of messageIds) {
		await deps.messageLabel.apply({ accountConfigId, messageId, labelId });
	}
	return { labelId, messageIds: messageIds.filter((id) => !labelled.has(id)) };
};

/** Moves each account's messages in turn. After a failure the same call finishes it. */
export const movePlanned = async (
	deps: Pick<
		MoveMessagesDeps,
		"mailboxSpecialUse" | "messageLabel" | "moveMails"
	>,
	accountConfigId: string,
	planned: readonly PlannedMove[],
	{ from }: Pick<Move, "from"> = {},
): Promise<MovedGroup[]> => {
	const groups: MovedGroup[] = [];
	for (const { accountId, messageIds, destination } of planned) {
		const to = destination.mailboxId;
		const trash = await deps.mailboxSpecialUse.findTrashMailbox(accountId);
		const moved = await deps.moveMails(accountId, messageIds, { to, from });
		groups.push({
			accountId,
			destinationMailboxId: to,
			trashMailboxId: trash?.mailboxId === to ? to : undefined,
			moved,
			newLabel:
				destination.kind === "Label"
					? await applyNewLabel(
							deps,
							accountConfigId,
							destination.labelId,
							moved.map(({ messageId }) => messageId),
						)
					: undefined,
		});
	}
	return groups;
};

// A folder belongs to one account, so a folder move takes one account's
// messages. A label has a folder in every account, so a label move files each
// account's messages into that account's folder. Every destination resolves
// before the first move is written, so a refusal lands before any part of the
// batch has committed. A message that is gone is in no group, and the others move.
export const moveMessagesTo = async (
	deps: MoveMessagesDeps,
	accountConfigId: string,
	messageIds: string[],
	target: MoveTarget,
	options: Pick<Move, "from"> = {},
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
