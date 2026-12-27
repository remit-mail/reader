import { createHash } from "node:crypto";
import type {
	IMailboxSpecialUseRepository,
	MailPlace,
} from "@remit/data-ports";
import {
	ConflictError,
	FolderRoleUnresolvedError,
} from "@remit/data-ports/errors";
import {
	type FolderRoleUnresolvedReason,
	NO_TRASH_FOLDER_REASON,
	type RoleResolution,
	STALE_TRASH_FOLDER_REASON,
	type TrashAssuranceLevel,
	trashMailboxAt,
	UNCONFIRMED_TRASH_FOLDER_REASON,
} from "@remit/data-ports/folder-role";
import { CanonicalMailboxRole } from "@remit/domain-enums";
import { type ChangeMailDeps, eraseMails, moveMails } from "./change-mail.js";
import type { MovedMessage } from "./message-move.js";

/**
 * The account resolves no Trash folder, so a move-to-Trash delete has nowhere
 * to put the mail and an Empty Trash has nothing it may empty. A designed,
 * user-facing outcome carrying its own text and a 409 the backend returns
 * verbatim: the absence of a Trash folder is a blocker the user resolves by
 * appointing one, never a licence to expunge.
 */
export class NoTrashMailboxError extends FolderRoleUnresolvedError {
	name = "NoTrashMailboxError";

	constructor(accountId: string) {
		super(
			NO_TRASH_FOLDER_REASON,
			CanonicalMailboxRole.Trash,
			"none",
			accountId,
		);
	}
}

/**
 * The folder the user appointed as Trash is gone from the server. Distinct from
 * having no Trash at all: there is a decision on file, and the repair is to
 * point it at a folder that exists — not to let reader pick one instead.
 */
export class StaleTrashAppointmentError extends FolderRoleUnresolvedError {
	name = "StaleTrashAppointmentError";

	constructor(accountId: string) {
		super(
			STALE_TRASH_FOLDER_REASON,
			CanonicalMailboxRole.Trash,
			"stale",
			accountId,
		);
	}
}

/**
 * A folder resolves as Trash by its name alone. Enough to move mail into,
 * never enough to empty — raised by Empty Trash.
 */
export class UnconfirmedTrashMailboxError extends FolderRoleUnresolvedError {
	name = "UnconfirmedTrashMailboxError";

	constructor(accountId: string) {
		super(
			UNCONFIRMED_TRASH_FOLDER_REASON,
			CanonicalMailboxRole.Trash,
			"unconfirmed",
			accountId,
		);
	}
}

/**
 * The person agreed to erase other messages than Trash holds now. Nothing was
 * erased, and the caller puts the question again.
 */
export class TrashChangedError extends ConflictError {
	name = "TrashChangedError";

	constructor() {
		super(
			"Trash holds other messages than the ones that were confirmed, so nothing was erased",
		);
		this.publicApiError = { code: "trash_changed" };
	}
}

const REFUSAL_BY_REASON: Record<
	FolderRoleUnresolvedReason,
	new (
		accountId: string,
	) => FolderRoleUnresolvedError
> = {
	none: NoTrashMailboxError,
	stale: StaleTrashAppointmentError,
	unconfirmed: UnconfirmedTrashMailboxError,
};

/** The coded 409 for one refusal reason. The only place a reason becomes an error. */
const trashRefusal = (
	reason: FolderRoleUnresolvedReason,
	accountId: string,
): FolderRoleUnresolvedError => new REFUSAL_BY_REASON[reason](accountId);

/**
 * The Trash folder a verb may act on at the assurance it demands, or the coded
 * refusal naming which of the three reasons stopped it. Every Trash gate goes
 * through here — the delete and the expunge — so no two of them can tell a
 * user different things about the same account.
 */
export const requireTrashMailbox = <T>(
	resolution: RoleResolution<T>,
	level: TrashAssuranceLevel,
	accountId: string,
): T => {
	const outcome = trashMailboxAt(resolution, level);
	if (outcome.allowed) return outcome.mailbox;
	throw trashRefusal(outcome.reason, accountId);
};

/** What an Empty Trash would erase now. */
export interface TrashContents {
	trashMailboxId: string;
	messageCount: number;
	/** Stands for exactly the counted messages. */
	confirmation: string;
	/** Messages on their way into Trash. Empty Trash leaves them. */
	arrivingCount: number;
}

/**
 * Stands for exactly these messages, so that a yes about three messages never
 * erases three others. Its length does not grow with their number.
 */
export const confirmationOf = (messageIds: readonly string[]): string => {
	const hash = createHash("sha256").update([...messageIds].sort().join(" "));
	return `${messageIds.length}-${hash.digest("hex").slice(0, 16)}`;
};

export interface TrashDeps extends ChangeMailDeps {
	mailboxSpecialUse: Pick<IMailboxSpecialUseRepository, "resolveTrashRole">;
}

/** Which of the messages may be erased. */
export interface EraseOptions {
	/** The folder the caller decided it in. A message that has left it stays. */
	expectedMailboxId?: string;
	/** A message that is not in Trash stays. */
	onlyInTrash?: boolean;
}

/** Deletes mail and erases it. The callers check whose mail it is. */
export class TrashService {
	constructor(private readonly deps: TrashDeps) {}

	private trashOf = async (
		accountId: string,
		level: TrashAssuranceLevel,
	): Promise<string> => {
		const resolution =
			await this.deps.mailboxSpecialUse.resolveTrashRole(accountId);
		return requireTrashMailbox(resolution, level, accountId).mailboxId;
	};

	/**
	 * Resolves with the messages it moved. One that is in Trash already is not one of
	 * them, and never erased: the list of the caller can be older than the move.
	 */
	moveToTrash = async (
		accountId: string,
		messageIds: readonly string[],
		from?: string,
	): Promise<MovedMessage[]> => {
		const trashMailboxId = await this.trashOf(accountId, "resolved");
		const elsewhere = (await this.deps.message.placesOf(messageIds)).filter(
			({ listedIn }) => listedIn !== trashMailboxId,
		);
		const moved = await moveMails(
			this.deps,
			accountId,
			elsewhere.map(({ messageId }) => messageId),
			{ to: trashMailboxId, from },
		);
		return moved.map(({ messageId, threadId, from: mailboxId }) => ({
			messageId,
			threadId,
			mailboxId,
			trashMailboxId,
		}));
	};

	/** Resolves with the ids of the messages that are on their way out for good. */
	erase = async (
		accountId: string,
		messageIds: readonly string[],
		{ expectedMailboxId, onlyInTrash }: EraseOptions = {},
	): Promise<string[]> => {
		const trash = onlyInTrash
			? await this.trashOf(accountId, "confirmed")
			: undefined;
		const mayErase = ({ listedIn }: MailPlace) =>
			listedIn === (expectedMailboxId ?? listedIn) &&
			listedIn === (trash ?? listedIn);
		const byFolder = Map.groupBy(
			(await this.deps.message.placesOf(messageIds)).filter(mayErase),
			({ listedIn }) => listedIn,
		);
		const erased: string[] = [];
		for (const [mailboxId, places] of byFolder) {
			const ids = places.map(({ messageId }) => messageId);
			erased.push(...(await eraseMails(this.deps, accountId, mailboxId, ids)));
		}
		return erased;
	};

	private readTrash = async (accountConfigId: string, accountId: string) => {
		const trashMailboxId = await this.trashOf(accountId, "confirmed");
		const listed = await this.deps.message.placesIn(
			accountConfigId,
			trashMailboxId,
		);
		const isHere = ({ mailboxId }: MailPlace) => mailboxId === trashMailboxId;
		const idsOf = (places: MailPlace[]) =>
			places.map(({ messageId }) => messageId);
		return {
			trashMailboxId,
			shown: idsOf(listed.filter((mail) => isHere(mail) && !mail.isHidden)),
			/** Confirmed before, and not answered yet. */
			hidden: idsOf(listed.filter((mail) => isHere(mail) && mail.isHidden)),
			arriving: idsOf(listed.filter((mail) => !isHere(mail))),
		};
	};

	/** What an Empty Trash would erase now, to ask the person about it first. */
	trashContents = async (
		accountConfigId: string,
		accountId: string,
	): Promise<TrashContents> => {
		const { trashMailboxId, shown, arriving } = await this.readTrash(
			accountConfigId,
			accountId,
		);
		return {
			trashMailboxId,
			messageCount: shown.length,
			confirmation: confirmationOf(shown),
			arrivingCount: arriving.length,
		};
	};

	/**
	 * Erases what Trash holds now, with no undo. So it takes a folder that the person
	 * or the server says is Trash, and never one that only has the name.
	 *
	 * @param confirmation - From {@link trashContents}: what the person agreed to
	 *   erase. The same yes can come again when its answer was lost, and by then these
	 *   messages are hidden, or a part of them.
	 */
	emptyTrash = async (
		accountConfigId: string,
		accountId: string,
		confirmation?: string,
	): Promise<{ deletedCount: number }> => {
		const { trashMailboxId, shown, hidden } = await this.readTrash(
			accountConfigId,
			accountId,
		);
		const all = [...shown, ...hidden];
		const confirmed =
			confirmation === undefined
				? all
				: [shown, all, ...(hidden.length > 0 ? [hidden] : [])].find(
						(ids) => confirmationOf(ids) === confirmation,
					);
		if (!confirmed) throw new TrashChangedError();
		const erased = await eraseMails(
			this.deps,
			accountId,
			trashMailboxId,
			confirmed,
		);
		return { deletedCount: erased.length };
	};
}
