import type {
	IdentityCandidate,
	IMailboxRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import { MessageStatus } from "@remit/domain-enums";
import { isCursorRebuildNeeded } from "./mailbox-cursor.js";
import {
	isFolderClosedUpstream,
	upstreamFailureReason,
} from "./mailbox-upstream.js";
import type { IImapConnection } from "./types.js";

export interface ExternalMoveLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * What the folders these rows point at said about them, by message id. A row in
 * neither set was not decided: its folder is closed to us or was renumbered.
 */
export interface Departures {
	/**
	 * The folder no longer holds the row's UID, so the mail has left it. A row
	 * that a cursor rebuild left without a UID stands nowhere either, and neither
	 * does one whose folder is gone.
	 */
	departed: Set<string>;
	/** The folder still holds it, so a sighting elsewhere is another copy. */
	held: Set<string>;
}

export interface DepartureProbeDeps {
	connection: Pick<IImapConnection, "openBox" | "search">;
	mailboxService: Pick<IMailboxRepository, "get">;
	log: ExternalMoveLogger;
}

/**
 * Which of these rows' mail has really left the folder the row points at
 * (#1146).
 *
 * A mail sighted at a second place has not necessarily moved. Living in two
 * folders at once is ordinary: a Gmail user label, a Sieve `fileinto` beside a
 * `keep`, a Sent copy a mailing list echoes back. Reading every such sighting as
 * a move takes the message out of the folder it is still in, and whichever
 * folder the sync round enumerates last wins — which is how a labelled message
 * disappeared from the Inbox on the next sync.
 *
 * What separates a move from a copy is the source folder: a move empties it, a
 * copy leaves it alone. So the source is asked, and only a source that no longer
 * holds the uid the row claims makes the sighting a move. A move another client
 * made is still followed — that is the case where the source really is empty —
 * and reader stops fighting a second client over mail neither of them moved. The
 * folder the sighting was made in is asked too: a mail that left and came back
 * has a new UID there.
 *
 * A row whose own mutation has not settled is not asked about: it is in flight,
 * not stale (imap-mutations R1). In flight is `status`, and `status` alone
 * (#1096, R3): a row put back by `abandonDelete` is `active`, and needs this
 * repair more than any other row does. A permanent delete in a folder that is
 * gone has no mail left to erase, so nothing waits for it.
 *
 * The question is asked with a UID SEARCH rather than a FETCH, for the reason
 * `isMessageGoneFromOpenMailbox` documents: imapflow drops rows on back-to-back
 * FETCHes (#408), and absence read off a FETCH would file live mail as departed.
 * `IImapConnection.search` throws on a failed SEARCH, so an empty answer means
 * the server matched nothing. The SEARCH names the rows' uids rather than
 * ALL: the answer needed is about those uids, and a folder's whole uid set is a
 * page of traffic per batch for an account with a large Inbox. It asks for
 * UNDELETED uids only: a client that moves by COPY plus `\Deleted` leaves the
 * original flagged until an expunge, and that original has already left.
 *
 * One SEARCH per folder per batch, and no IMAP at all when no row could match —
 * which is every round on an account whose folders do not overlap.
 */
export const confirmDepartures = async (
	deps: DepartureProbeDeps,
	accountId: string,
	sightedIn: MailboxItem,
	rows: readonly IdentityCandidate[],
): Promise<Departures> => {
	const departures: Departures = { departed: new Set(), held: new Set() };
	const bySource = new Map<string, IdentityCandidate[]>();
	for (const row of rows) {
		const erasesNothing =
			row.status === MessageStatus.deleting && row.folderIsGone;
		if (row.status !== MessageStatus.active && !erasesNothing) continue;
		if (row.uid === 0 || row.folderIsGone) {
			departures.departed.add(row.messageId);
			continue;
		}
		bySource.set(row.mailboxId, [...(bySource.get(row.mailboxId) ?? []), row]);
	}
	for (const [sourceMailboxId, group] of bySource) {
		await askSource(
			deps,
			accountId,
			sightedIn,
			sourceMailboxId,
			group,
			departures,
		);
	}
	return departures;
};

/**
 * What one source folder said about the rows pointed at it. Only `holds` decides
 * anything; the other three are the folder declining to be evidence, each for
 * its own reason and each leaving the sightings to come back next round.
 */
type SourceAnswer =
	| FolderAnswer
	| { kind: "copiesEverything"; path: string }
	| { kind: "closed"; path: string; reason: string };

type FolderAnswer =
	| { kind: "holds"; path: string; held: Set<number> }
	| { kind: "rekeyed"; path: string; stored: number; served: number };

/**
 * Which of these uids the folder holds now. It is selected again even when it is
 * open, because an open session keeps answering for mail that has left.
 *
 * A folder on a different UIDVALIDITY axis holds no uid these can be compared
 * against, so its message set is evidence of nothing (RFC 9051 2.3.1.1). Neither
 * does one whose rows still have to be compared with its mail.
 */
const askFolder = async (
	connection: DepartureProbeDeps["connection"],
	{ fullPath: path, uidValidity, cursorState }: MailboxItem,
	uids: readonly number[],
): Promise<FolderAnswer> => {
	const { uidvalidity: served } = await connection.openBox(path, true, true);
	if (served !== uidValidity || isCursorRebuildNeeded(cursorState)) {
		return { kind: "rekeyed", path, stored: uidValidity, served };
	}
	const held = await connection.search(["UNDELETED", ["UID", uids.join(",")]]);
	return { kind: "holds", path, held: new Set(held) };
};

/**
 * Which of these fetched uids are still in the folder they were fetched from.
 *
 * A move can land between a round's FETCH and its read of the rows. The row then
 * says the mail is elsewhere, and the mail in hand is not there any more. So the
 * folder is asked again after the rows were read, and it is left open.
 *
 * `folder` has the UIDVALIDITY the FETCH ran on. A folder that was recreated
 * since then says nothing about the mail in hand, and neither does any other
 * mail of the round have a uid there. The error fails the round before it writes,
 * the queue sends it again, and its cursor check starts the rebuild.
 */
export const stillHeld = async (
	connection: DepartureProbeDeps["connection"],
	folder: MailboxItem,
	uids: readonly number[],
): Promise<Set<number>> => {
	const answer = await askFolder(connection, folder, uids);
	if (answer.kind === "rekeyed") {
		throw new Error(
			`Mailbox ${folder.mailboxId} was recreated while a sync round ran: its UIDVALIDITY went from ${answer.stored} to ${answer.served}`,
		);
	}
	return answer.held;
};

const readSource = async (
	deps: DepartureProbeDeps,
	accountId: string,
	sightedIn: MailboxItem,
	sourceMailboxId: string,
	rows: IdentityCandidate[],
): Promise<SourceAnswer> => {
	const source =
		sourceMailboxId === sightedIn.mailboxId
			? sightedIn
			: await deps.mailboxService.get(accountId, sourceMailboxId);

	// A row whose source is All Mail, Starred or Important is not filed there:
	// those folders hold a copy of everything and never release anything, so
	// asking them would answer "still here" forever and freeze the row on a view.
	if (isVirtualCopyMailbox(source)) {
		return { kind: "copiesEverything", path: source.fullPath };
	}

	// Another client renaming or deleting the folder between the row being
	// written and now is ordinary — reader shares its mailboxes — and the sync of
	// the folder that sighted these messages must survive it. Any other failure
	// says nothing about the folder and fails the round, which the queue retries.
	return askFolder(
		deps.connection,
		source,
		rows.map((row) => row.uid),
	).catch((error: unknown): SourceAnswer => {
		if (!isFolderClosedUpstream(error)) throw error;
		return {
			kind: "closed",
			path: source.fullPath,
			reason: upstreamFailureReason(error),
		};
	});
};

const askSource = async (
	deps: DepartureProbeDeps,
	accountId: string,
	sightedIn: MailboxItem,
	sourceMailboxId: string,
	rows: IdentityCandidate[],
	departures: Departures,
): Promise<void> => {
	const answer = await readSource(
		deps,
		accountId,
		sightedIn,
		sourceMailboxId,
		rows,
	);

	const observed = {
		sourceMailboxId,
		sightedMailboxId: sightedIn.mailboxId,
		asked: rows.length,
	};

	if (answer.kind === "closed") {
		deps.log.warn(
			{ ...observed, sourceMailboxPath: answer.path, error: answer.reason },
			"The server does not open the source folder; leaving its messages undecided this round",
		);
		return;
	}

	if (answer.kind === "rekeyed") {
		deps.log.warn(
			{
				...observed,
				sourceMailboxPath: answer.path,
				storedUidValidity: answer.stored,
				servedUidValidity: answer.served,
			},
			"Source folder is on a different UIDVALIDITY axis; leaving these messages undecided this round",
		);
		return;
	}

	if (answer.kind === "copiesEverything") {
		for (const row of rows) departures.departed.add(row.messageId);
		deps.log.info(
			{ ...observed, sourceMailboxPath: answer.path },
			"Row points at a folder that copies every message; the sighting in a real folder is where it lives",
		);
		return;
	}

	for (const row of rows) {
		const said = answer.held.has(row.uid)
			? departures.held
			: departures.departed;
		said.add(row.messageId);
	}
};
