import type {
	AccountItem,
	IMailboxRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import {
	type FlatMailboxInfo,
	type IImapConnection,
	isFolderClosedUpstream,
	isMessageGoneFromOpenMailbox,
	isNoSelect,
	type MailFinder,
	parseImapAttributes,
} from "@remit/mailbox-service";
import type { EmitEvent } from "../emit.js";
import type { PlacementMovePushEvent } from "../events.js";

/**
 * Has every folder asked for the mail of a row that was given back. The push job
 * does it, outside the account's line, so nothing else waits for the answer.
 */
export const requestSearch = async (
	emit: EmitEvent,
	{ accountId, accountConfigId }: AccountItem,
	messageId: string,
): Promise<void> => {
	const event: Omit<PlacementMovePushEvent, "eventId" | "timestamp"> = {
		type: "PLACEMENT_MOVE_PUSH",
		accountId,
		accountConfigId,
		messageId,
	};
	await emit(event);
};

export type AfterMove =
	| { kind: "AtSource" }
	| { kind: "Found"; uid: number }
	/** In neither folder. */
	| { kind: "Absent" }
	/** Gone from the source, and nothing proves whether the destination has it. */
	| { kind: "Unproven" };

/**
 * Where a mail is after a MOVE that the server did not confirm.
 *
 * The source first, and selected again, because an open session keeps answering
 * for a mail that has left. While it holds the mail the MOVE did not happen, and
 * every hit at the destination is an older copy of the same mail (#1122).
 *
 * Each folder comes with its own handle on the one connection: a
 * `guardConnectionCursor` wrap checks every `openBox` against the one folder it
 * was built with.
 */
export const askAfterMove = async (
	source: { connection: IImapConnection; fullPath: string; uid: number },
	destination: { connection: IImapConnection; mailbox: MailboxItem },
	findMail: MailFinder,
): Promise<AfterMove> => {
	await source.connection.openBox(source.fullPath, true, true);
	if (!(await isMessageGoneFromOpenMailbox(source.connection, source.uid))) {
		return { kind: "AtSource" };
	}
	return askDestination(destination.connection, destination.mailbox, findMail);
};

/** The second half of {@link askAfterMove}, for a mail known to have left its source. */
export const askDestination = async (
	connection: IImapConnection,
	mailbox: MailboxItem,
	findMail: MailFinder,
): Promise<Exclude<AfterMove, { kind: "AtSource" }>> => {
	const search = await findMail(connection, mailbox);
	return search.kind === "Found" || search.kind === "Absent"
		? search
		: { kind: "Unproven" };
};

/** Puts one question to the mail server, on a connection that is free for it. */
export type AskServer = <T>(
	question: (connection: IImapConnection) => Promise<T>,
) => Promise<T>;

export type Whereabouts =
	/** `mailbox` is absent for a folder that Remit has no row for yet. */
	| { kind: "Found"; fullPath: string; mailbox?: MailboxItem }
	/** A folder may hold the mail, or could not be asked. */
	| { kind: "InDoubt" }
	| { kind: "Nowhere" };

interface SearchDeps {
	mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
	findMail: MailFinder;
}

/**
 * Which folder holds a mail that is not at its uid, or that has none. A copy
 * that another row stands for is not this mail.
 *
 * Only a "no" from every folder makes the mail gone. A folder that cannot be
 * opened leaves doubt, and so does a mail that nothing can be recognised by.
 * `onDoubt` says whether the search then goes on: a later folder can still show
 * the mail, but a caller that only asks whether it is gone has its answer.
 *
 * The folders are the ones the server lists now, not the ones Remit has rows
 * for: another client can have made the folder it moved the mail to. A view such
 * as All Mail holds a second copy, so it is asked last and a real folder wins.
 *
 * The folders are asked one after the other, so a mail can move from one that is
 * still to be asked to one that has already answered. Every answer is then
 * "no", and the mail is still there. Adding a mail to a folder always changes
 * the folder's UIDNEXT (RFC 9051 2.3.1.1), so the "no" counts only when no
 * folder got any mail between its answer and the end of the search.
 */
export const whereaboutsOf = async (
	{ ask, mailboxService, findMail }: SearchDeps & { ask: AskServer },
	accountId: string,
	onDoubt: "Stop" | "GoOn",
): Promise<Whereabouts> => {
	const known = await mailboxService.listAllByAccount(accountId);
	const before = new Map<string, string>();
	let isInDoubt = false;
	for (const fullPath of await ask(foldersToAsk)) {
		const mailbox = known.find((row) => row.fullPath === fullPath);
		const { kind, arrivals } = await ask(async (connection) => {
			const arrivals = await arrivalsOf(connection, fullPath);
			const search = await findMail(connection, mailbox ?? { fullPath });
			return { kind: search.kind, arrivals };
		}).catch((error: unknown) => {
			if (!isFolderClosedUpstream(error)) throw error;
			return { kind: "Unclear" as const, arrivals: undefined };
		});
		if (kind === "Found") return { kind, fullPath, mailbox };
		if (kind !== "Absent" || arrivals === undefined) {
			if (onDoubt === "Stop") return { kind: "InDoubt" };
			isInDoubt = true;
			continue;
		}
		before.set(fullPath, arrivals);
	}
	if (isInDoubt) return { kind: "InDoubt" };

	const after = await ask(foldersToAsk);
	if (after.length !== before.size) return { kind: "InDoubt" };
	for (const fullPath of after) {
		const arrivals = await ask((connection) =>
			arrivalsOf(connection, fullPath),
		);
		if (arrivals === undefined || arrivals !== before.get(fullPath)) {
			return { kind: "InDoubt" };
		}
	}
	return { kind: "Nowhere" };
};

/** Whether the mail may still be in some folder. It answers "moved or gone", never "moved here". */
export const mayStillExist = async (
	{ connection, ...deps }: SearchDeps & { connection: IImapConnection },
	accountId: string,
): Promise<boolean> => {
	const ask: AskServer = (question) => question(connection);
	const found = await whereaboutsOf({ ask, ...deps }, accountId, "Stop");
	return found.kind !== "Nowhere";
};

/** The folders that can hold mail, views last. */
const foldersToAsk = async (connection: IImapConnection): Promise<string[]> => {
	const folders = (await connection.listMailboxes()).filter(
		({ attributes }) => !isNoSelect(attributes),
	);
	const isView = ({ fullPath, attributes }: FlatMailboxInfo): boolean =>
		isVirtualCopyMailbox({
			fullPath,
			specialUse: parseImapAttributes(attributes).specialUse,
		});
	return [
		...folders.filter((folder) => !isView(folder)),
		...folders.filter(isView),
	].map(({ fullPath }) => fullPath);
};

/**
 * What changes when a mail arrives in the folder; none when the server does not
 * say. Selected again even when it is open, because an open session need not
 * have heard of a mail that arrived.
 */
const arrivalsOf = async (
	connection: IImapConnection,
	fullPath: string,
): Promise<string | undefined> => {
	const { uidvalidity, uidnext } = await connection.openBox(
		fullPath,
		true,
		true,
	);
	return uidvalidity && uidnext ? `${uidvalidity}:${uidnext}` : undefined;
};
