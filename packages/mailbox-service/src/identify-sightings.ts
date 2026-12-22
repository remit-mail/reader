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
import { contentHashOf, contentHashOfStream } from "./content-hash.js";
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
} from "./mail-identity.js";
import { AnswerTooLargeError, type IImapConnection } from "./types.js";

/** A stored mail whose content can be held against that of a mail on the server. */
export type StoredMail = MailFacts &
	Pick<MessageItem, "messageId" | "contentHash" | "bodyStorageKey">;

export interface ContentComparisonDeps {
	messageService: Pick<IMessageRepository, "update">;
	storageService: Pick<StorageService, "retrieve">;
	log: ExternalMoveLogger;
}

export const storedBodyOf = async (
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
	readBody = () => storedBodyOf(deps, row),
): Promise<string | undefined> => {
	if (row.contentHash !== undefined) return row.contentHash;
	const raw = await readBody();
	if (raw === undefined) return undefined;
	const contentHash = contentHashOf(raw);
	await deps.messageService.update(row.messageId, { contentHash });
	row.contentHash = contentHash;
	return contentHash;
};

export type ServedHash =
	| { kind: "Hash"; hash: string }
	/** The server sent more than the piece it was asked for, so nothing was compared. */
	| { kind: "Unreadable" }
	/** The server no longer holds the mail. */
	| { kind: "MailGone" };

/** The content hash of a mail in the open folder, taken while the mail arrives. */
export const servedHashOf = async (
	connection: Pick<IImapConnection, "streamMessageBody">,
	uid: number,
): Promise<ServedHash> => {
	try {
		const body = await connection.streamMessageBody(uid);
		if (body === null) return { kind: "MailGone" };
		return { kind: "Hash", hash: await contentHashOfStream(body) };
	} catch (error) {
		if (error instanceof AnswerTooLargeError) return { kind: "Unreadable" };
		throw error;
	}
};

export type ContentMatch<T extends StoredMail> =
	| { kind: "Same"; row: T }
	| { kind: "Different" }
	/** The content could not be read, so any of the rows may hold this mail. */
	| { kind: "Undecided" }
	/** The server no longer holds the mail that was to be compared. */
	| { kind: "MailGone" };

/**
 * Which of these rows holds the same content as the mail on the server. The body
 * is downloaded only when a row has a hash to hold it against. A row that has
 * neither a hash nor a stored body is the same mail when the envelopes and sizes
 * are equal.
 */
export const matchContent = async <T extends StoredMail>(
	deps: ContentComparisonDeps,
	mail: MailFacts,
	rows: readonly T[],
	readServedHash: () => Promise<ServedHash>,
): Promise<ContentMatch<T>> => {
	const hashes = new Map<string, string>();
	for (const row of rows) {
		const hash = await storedHashOf(deps, row);
		if (hash !== undefined) hashes.set(row.messageId, hash);
	}

	if (hashes.size > 0) {
		const served = await readServedHash();
		if (served.kind === "MailGone") return served;
		if (served.kind === "Unreadable") {
			deps.log.warn(
				{ messageIds: [...hashes.keys()] },
				"The server sent more of a mail than it was asked for, so it was not compared with these rows",
			);
			return { kind: "Undecided" };
		}
		const same = rows.find((row) => hashes.get(row.messageId) === served.hash);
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
	| { kind: "Known"; rows: MessageItem[] }
	| { kind: "ListedElsewhere"; messageId: string }
	| { kind: "Moved"; row: IdentityCandidate }
	| { kind: "NewMail"; messageId: string }
	| { kind: "Left" }
	| { kind: "NotYet" };

export interface IdentifySightingsDeps {
	connection: Pick<IImapConnection, "openBox" | "search" | "streamMessageBody">;
	mailboxService: Pick<IMailboxRepository, "get">;
	messageService: Pick<
		IMessageRepository,
		"listByUids" | "listIdentityCandidates" | "update"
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

const groupByUid = (rows: MessageItem[]): Map<number, MessageItem[]> => {
	const byUid = new Map<number, MessageItem[]>();
	for (const row of rows) {
		byUid.set(row.uid, [...(byUid.get(row.uid) ?? []), row]);
	}
	return byUid;
};

/**
 * Tell which stored mail each fetched one is, for a whole batch at once: two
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
	const knownIds = new Set(
		[...known.values()].flat().map((row) => row.messageId),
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
				unlisted.some((mail) => couldBeSameMail(mail, row)),
		),
	);

	let departures: Departures = { departed: new Set(), held: new Set() };
	if (open.size > 0 && !folder.holdsEverything) {
		departures = await confirmDepartures(deps, accountId, mailbox, [...open]);
	}
	if (open.size > 0) {
		const contested = unlisted
			.filter((mail) => [...open].some((row) => couldBeSameMail(mail, row)))
			.map((mail) => mail.uid);
		const held = await stillHeld(deps.connection, mailbox, contested);
		for (const uid of contested) {
			if (!held.has(uid)) identities.set(uid, { kind: "Left" });
		}
	}
	const unknown = unlisted.filter((mail) => !identities.has(mail.uid));

	let bodiesDownloaded = 0;
	const readServedHash = (uid: number) => async () => {
		bodiesDownloaded += 1;
		return servedHashOf(deps.connection, uid);
	};

	// A row is one mail: once a sighting took it, no other one can. A view of
	// everything takes no row, it only shows it.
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
					return {
						kind: "ListedElsewhere",
						messageId: verdict.row.messageId,
					};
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
						readServedHash(mail.uid),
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
	);
	for (const [uid, messageId] of ids) {
		identities.set(uid, { kind: "NewMail", messageId });
	}
	return { identities, bodiesDownloaded };
};
