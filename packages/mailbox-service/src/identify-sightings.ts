import type {
	IdentityCandidate,
	IMailboxRepository,
	IMessageRepository,
	MailboxItem,
	MessageItem,
} from "@remit/data-ports";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import {
	isStorageNotFoundError,
	type StorageService,
} from "@remit/storage-service";
import { contentHashOf } from "./content-hash.js";
import {
	confirmDepartures,
	type Departures,
	type ExternalMoveLogger,
	stillHeld,
} from "./external-move.js";
import {
	canonicalRowId,
	couldBeSameMail,
	isSameEnvelope,
	isSameEnvelopeAndSize,
	type MailFacts,
	newRowIds,
	resolveSighting,
	type SightedMail,
	sightedRowId,
} from "./mail-identity.js";
import type { IImapConnection } from "./types.js";

/** A stored mail whose content can be held against that of a mail on the server. */
export type StoredMail = MailFacts &
	Pick<MessageItem, "messageId" | "contentHash" | "bodyStorageKey">;

export interface ContentComparisonDeps {
	messageService: Pick<IMessageRepository, "update">;
	storageService: Pick<StorageService, "retrieve">;
	log: ExternalMoveLogger;
}

const storedBodyOf = async (
	deps: Pick<ContentComparisonDeps, "storageService">,
	{ bodyStorageKey }: Pick<StoredMail, "bodyStorageKey">,
): Promise<Buffer | undefined> => {
	if (bodyStorageKey === undefined) return undefined;
	return deps.storageService
		.retrieve(bodyStorageKey)
		.catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return undefined;
			throw error;
		});
};

/**
 * The content hash of a stored mail. A row from before the hash existed has its
 * stored body hashed once, and keeps the result, in the store and on the object
 * given; one with no stored body has none.
 */
export const storedHashOf = async (
	deps: ContentComparisonDeps,
	row: StoredMail,
): Promise<string | undefined> => {
	if (row.contentHash !== undefined) return row.contentHash;
	const raw = await storedBodyOf(deps, row);
	if (raw === undefined) return undefined;
	const contentHash = contentHashOf(raw);
	await deps.messageService.update(row.messageId, { contentHash });
	row.contentHash = contentHash;
	return contentHash;
};

/**
 * The largest mail whose content is compared. It is held whole for that, and the
 * hosted worker has 128 MiB for everything it does.
 */
export const MAX_COMPARED_BYTES = 10 * 1024 * 1024;

/** By the size in the envelope. A size of 0 means that the server did not say it. */
export const isTooLargeToCompare = ({
	rfc822Size,
}: Pick<MailFacts, "rfc822Size">): boolean =>
	rfc822Size === 0 || rfc822Size > MAX_COMPARED_BYTES;

export type ContentMatch<T extends StoredMail> =
	| { kind: "Same"; row: T }
	| { kind: "Different" }
	/** The mail is too large to compare, so any of the rows may hold it. */
	| { kind: "Undecided" }
	/** The server no longer holds the mail that was to be compared. */
	| { kind: "MailGone" };

/**
 * Which of these rows holds the same content as the mail on the server. The body
 * is downloaded only when a row has a hash to hold it against. A row that has
 * neither a hash nor a stored body is the same mail when the envelopes and sizes
 * are equal.
 *
 * The size is checked before a stored body is read or the server is asked.
 */
export const matchContent = async <T extends StoredMail>(
	deps: ContentComparisonDeps,
	mail: MailFacts,
	rows: readonly T[],
	download: () => Promise<Buffer | null>,
): Promise<ContentMatch<T>> => {
	const stored = rows.filter((row) => row.contentHash ?? row.bodyStorageKey);
	if (stored.length > 0 && isTooLargeToCompare(mail)) {
		deps.log.warn(
			{ messageIds: stored.map((row) => row.messageId) },
			"A mail is too large to compare with these rows",
		);
		return { kind: "Undecided" };
	}

	const hashes = new Map<string, string>();
	for (const row of rows) {
		const hash = await storedHashOf(deps, row);
		if (hash !== undefined) hashes.set(row.messageId, hash);
	}

	if (hashes.size > 0) {
		const raw = await download();
		if (raw === null) return { kind: "MailGone" };
		const hash = contentHashOf(raw);
		const same = rows.find((row) => hashes.get(row.messageId) === hash);
		if (same) return { kind: "Same", row: same };
	}

	const unread = rows.find(
		(row) => !hashes.has(row.messageId) && isSameEnvelopeAndSize(mail, row),
	);
	if (unread) return { kind: "Same", row: unread };

	const rewritten = rows.filter(
		(row) => hashes.has(row.messageId) && isSameEnvelope(mail, row),
	);
	if (rewritten.length > 0) {
		deps.log.warn(
			{ messageIds: rewritten.map((row) => row.messageId) },
			"A mail has the envelope of these rows but other content; treating it as another mail",
		);
	}
	return { kind: "Different" };
};

/** The row of a mail that moved, and where it stood when that was found out. */
export type MovedRow = Pick<
	IdentityCandidate,
	"messageId" | "mailboxId" | "uid"
>;

type KnownRow = Pick<MessageItem, "messageId" | "bodyStorageKey" | "updatedAt">;

/**
 * What each sighted UID of a batch is.
 *
 * - `Known`: these rows have this folder and UID. More than one when an older
 *   split left two rows for one mail.
 * - `ListedElsewhere`: the mail has its row in another folder and keeps it there.
 * - `Moved`: this row's mail is here now.
 * - `NewMail`: no row holds it; it takes this id.
 * - `Left`: the mail is no longer in this folder, so there is nothing to write.
 * - `NotYet`: the UID waits for the next round.
 */
export type SightingIdentity =
	| { kind: "Known"; rows: KnownRow[] }
	| { kind: "ListedElsewhere"; row: IdentityCandidate }
	| { kind: "Moved"; row: MovedRow }
	| { kind: "NewMail"; messageId: string }
	| { kind: "Left" }
	| { kind: "NotYet" };

export interface IdentifySightingsDeps {
	connection: Pick<IImapConnection, "openBox" | "search" | "fetchMessageBody">;
	mailboxService: Pick<IMailboxRepository, "get">;
	messageService: Pick<
		IMessageRepository,
		"listByUids" | "listIdentityCandidates" | "idsWithTraces" | "update"
	>;
	storageService: Pick<StorageService, "retrieve">;
	log: ExternalMoveLogger;
}

export interface SightingScope {
	accountId: string;
	accountConfigId: string;
	/** The open folder, with the UIDVALIDITY the server serves it on now. */
	mailbox: MailboxItem;
	foldersAreLabels: boolean;
}

export interface IdentifiedSightings {
	/** By UID, one for every mail of the batch. */
	identities: Map<number, SightingIdentity>;
	/** How many bodies it took to settle doubt. */
	bodiesDownloaded: number;
}

const groupByUid = <T extends { uid: number }>(
	rows: readonly T[],
): Map<number, T[]> => {
	const byUid = new Map<number, T[]>();
	for (const row of rows) {
		byUid.set(row.uid, [...(byUid.get(row.uid) ?? []), row]);
	}
	return byUid;
};

/**
 * Tell which stored mail each fetched one is, for a whole batch at once: three
 * database reads however many mails it holds, and the ids of all new rows given
 * out before the first is saved.
 *
 * It reconciles and never waits (imap-mutations R2): a mail whose row has a
 * mutation in flight is left for the next round.
 *
 * An error of the store, the storage or the mail server fails the batch, and the
 * queue retries it. `NotYet` is only for a mail that was looked at and is still
 * undecided.
 *
 * It runs between the batch FETCH and the save, in that position on purpose: it
 * SELECTs other folders on the one connection this sync has. This folder is
 * asked last, so it is the open one when this returns.
 */
export const identifySightings = async (
	deps: IdentifySightingsDeps,
	scope: SightingScope,
	batch: readonly SightedMail[],
): Promise<IdentifiedSightings> => {
	const { accountId, accountConfigId, mailbox } = scope;
	const { mailboxId } = mailbox;
	const identities = new Map<number, SightingIdentity>();
	if (batch.length === 0) return { identities, bodiesDownloaded: 0 };

	const known = groupByUid(
		await deps.messageService.listByUids(
			mailboxId,
			batch.map((mail) => mail.uid),
		),
	);
	for (const [uid, rows] of known) identities.set(uid, { kind: "Known", rows });

	// Newest first, so of two equal mails the one a move just brought is taken
	// for it.
	const unlisted = batch
		.filter((mail) => !known.has(mail.uid))
		.sort((a, b) => b.uid - a.uid);
	if (unlisted.length === 0) return { identities, bodiesDownloaded: 0 };

	const candidates = await deps.messageService.listIdentityCandidates(
		accountConfigId,
		accountId,
		unlisted.map((mail) => mail.sentDate),
		unlisted.flatMap((mail) => canonicalRowId(accountId, mail) ?? []),
	);
	// A move that ended after the first read gave its row the folder and UID of
	// one of these mails. That row is the mail, not another copy of it.
	const unlistedUids = new Set(unlisted.map((mail) => mail.uid));
	const arrived = groupByUid(
		candidates.filter(
			(row) => row.mailboxId === mailboxId && unlistedUids.has(row.uid),
		),
	);
	for (const [uid, rows] of arrived) {
		identities.set(uid, { kind: "Known", rows });
	}
	const stillUnlisted = unlisted.filter((mail) => !arrived.has(mail.uid));

	const knownIds = new Set(
		[...known.values(), ...arrived.values()].flat().map((row) => row.messageId),
	);
	const folder = {
		mailboxId,
		holdsEverything: isVirtualCopyMailbox(mailbox),
		foldersAreLabels: scope.foldersAreLabels,
	};
	const open = new Set(
		candidates.filter(
			(row) =>
				!knownIds.has(row.messageId) &&
				stillUnlisted.some((mail) => couldBeSameMail(mail, row)),
		),
	);

	let departures: Departures = { departed: new Set(), held: new Set() };
	const asked = [...open].filter(
		(row) => !folder.holdsEverything || row.folderIsGone,
	);
	if (asked.length > 0) {
		departures = await confirmDepartures(deps, accountId, mailbox, asked);
	}
	if (open.size > 0) {
		const contested = stillUnlisted.filter((mail) =>
			[...open].some((row) => couldBeSameMail(mail, row)),
		);
		const { held, marked } = await stillHeld(
			deps.connection,
			mailbox,
			contested.map((mail) => mail.uid),
		);
		for (const mail of contested) {
			if (held.has(mail.uid)) continue;
			// A mail marked as deleted is what a move by copy leaves behind, when a row
			// stands at the copy. Otherwise it is the mail itself, which took the mark along.
			const isLeftBehind = [...open].some(
				(row) =>
					departures.held.has(row.messageId) && couldBeSameMail(mail, row),
			);
			if (!marked.has(mail.uid) || isLeftBehind) {
				identities.set(mail.uid, { kind: "Left" });
			}
		}
	}
	const unknown = stillUnlisted.filter((mail) => !identities.has(mail.uid));

	let bodiesDownloaded = 0;
	const download = (uid: number) => async () => {
		bodiesDownloaded += 1;
		return deps.connection.fetchMessageBody(uid);
	};

	// A row is one mail: once a sighting took it, no other one can. A view of
	// everything only shows a row that stands in another folder.
	const settle = async (
		mail: SightedMail,
	): Promise<SightingIdentity | null> => {
		const rejected = new Set<IdentityCandidate>();
		for (;;) {
			const verdict = resolveSighting(
				mail,
				[...open].filter((row) => !rejected.has(row)),
				folder,
				departures,
			);
			switch (verdict.kind) {
				case "ThisRow":
					if (!folder.holdsEverything) open.delete(verdict.row);
					return { kind: "ListedElsewhere", row: verdict.row };
				case "Moved":
					open.delete(verdict.row);
					return verdict;
				case "NotYet":
					return verdict;
				case "NewMail":
					return null;
				case "InDoubt": {
					const match = await matchContent(
						deps,
						mail,
						verdict.rows,
						download(mail.uid),
					);
					if (match.kind === "MailGone") return { kind: "NotYet" };
					if (match.kind === "Same") {
						open.delete(match.row);
						return { kind: "Moved", row: match.row };
					}
					// An `Undecided` mail gets a row of its own too, and the rows it could
					// be stay as they are. No later round knows more, so `NotYet` would
					// hold the folder at this mail for good.
					for (const row of verdict.rows) rejected.add(row);
				}
			}
		}
	};

	// The mails that are certain claim their row before one in doubt can.
	const inDoubt = (mail: SightedMail) =>
		resolveSighting(mail, [...open], folder, departures).kind === "InDoubt";
	const created: SightedMail[] = [];
	for (const mail of [
		...unknown.filter((mail) => !inDoubt(mail)),
		...unknown.filter(inDoubt),
	]) {
		const identity = await settle(mail);
		if (identity === null) created.push(mail);
		else identities.set(mail.uid, identity);
	}

	const ids = newRowIds(
		accountId,
		mailbox,
		created,
		candidates.map((row) => row.messageId),
		await deps.messageService.idsWithTraces(
			accountConfigId,
			created.map(({ uid }) => sightedRowId(accountId, mailbox, uid)),
		),
	);
	for (const [uid, messageId] of ids) {
		identities.set(uid, { kind: "NewMail", messageId });
	}
	return { identities, bodiesDownloaded };
};
