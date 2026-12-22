import type {
	IdentityCandidate,
	IMailboxRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import { MessageStatus } from "@remit/domain-enums";
import type { IImapConnection } from "./types.js";

export interface ExternalMoveLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * What the folders these rows point at said about them, by message id. A row in
 * neither set was not decided: its folder could not be asked.
 */
export interface Departures {
	/** The folder no longer holds the row's UID, so the mail has left it. */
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
 * repair more than any other row does.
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
		// A row carrying no uid names no placement its folder can be asked about.
		if (row.status !== MessageStatus.active || row.uid === 0) continue;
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
	| { kind: "holds"; path: string; held: Set<number> }
	| { kind: "copiesEverything"; path: string }
	| { kind: "rekeyed"; path: string; stored: number; served: number }
	| { kind: "unreachable"; reason: string };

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

	const box = await deps.connection.openBox(source.fullPath, true);

	// A source folder on a different UIDVALIDITY axis holds no uid these rows can
	// be compared against, so its message set is evidence of nothing (RFC 9051
	// 2.3.1.1). The cursor rebuild re-keys that folder; until it has, the
	// rows stay undecided and the sightings come back next round.
	if (box.uidvalidity !== source.uidValidity) {
		return {
			kind: "rekeyed",
			path: source.fullPath,
			stored: source.uidValidity,
			served: box.uidvalidity,
		};
	}

	const held = await deps.connection.search([
		"UNDELETED",
		["UID", rows.map((row) => row.uid).join(",")],
	]);
	return { kind: "holds", path: source.fullPath, held: new Set(held) };
};

const askSource = async (
	deps: DepartureProbeDeps,
	accountId: string,
	sightedIn: MailboxItem,
	sourceMailboxId: string,
	rows: IdentityCandidate[],
	departures: Departures,
): Promise<void> => {
	// A source folder reader cannot reach decides nothing, and does not fail the
	// round either. Another client renaming or deleting it between the row being
	// written and now is ordinary — reader shares its mailboxes — and the sync of
	// the unrelated folder that sighted these messages must survive it.
	const answer = await readSource(
		deps,
		accountId,
		sightedIn,
		sourceMailboxId,
		rows,
	).catch<SourceAnswer>((error: unknown) => ({
		kind: "unreachable",
		reason: error instanceof Error ? error.message : String(error),
	}));

	const observed = {
		sourceMailboxId,
		sightedMailboxId: sightedIn.mailboxId,
		asked: rows.length,
	};

	if (answer.kind === "unreachable") {
		deps.log.warn(
			{ ...observed, error: answer.reason },
			"Could not ask the source folder whether it still holds these messages; leaving them undecided this round",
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
