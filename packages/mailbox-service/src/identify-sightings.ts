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
} from "./external-move.js";
import {
	canonicalRowId,
	couldBeSameMail,
	isSameEnvelope,
	type MailFacts,
	newRowIds,
	resolveSighting,
	type SightedMail,
} from "./mail-identity.js";
import type { IImapConnection } from "./types.js";

export interface ContentComparisonDeps {
	messageService: Pick<IMessageRepository, "update">;
	storageService: Pick<StorageService, "retrieve">;
	log: ExternalMoveLogger;
}

/**
 * The content hash of a stored mail. A row from before the hash existed has its
 * stored body hashed once, and keeps the result; one with no stored body has none.
 */
export const storedHashOf = async (
	deps: ContentComparisonDeps,
	row: IdentityCandidate,
): Promise<string | undefined> => {
	if (row.contentHash !== undefined || row.bodyStorageKey === undefined) {
		return row.contentHash;
	}
	const raw = await deps.storageService
		.retrieve(row.bodyStorageKey)
		.catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return undefined;
			throw error;
		});
	if (raw === undefined) return undefined;
	const contentHash = contentHashOf(raw);
	await deps.messageService.update(row.messageId, { contentHash });
	return contentHash;
};

export type ContentMatch =
	| { kind: "Same"; row: IdentityCandidate }
	| { kind: "Different" }
	/** The server no longer holds the mail that was to be compared. */
	| { kind: "MailGone" };

/**
 * Which of these rows holds the same content as the mail on the server. The body
 * is downloaded only when a row has a hash to hold it against. A row that has
 * neither a hash nor a stored body is the same mail when the sizes are equal.
 */
export const matchContent = async (
	deps: ContentComparisonDeps,
	mail: MailFacts,
	rows: readonly IdentityCandidate[],
	download: () => Promise<Buffer | null>,
): Promise<ContentMatch> => {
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

	const sameSize = rows.find(
		(row) => !hashes.has(row.messageId) && row.rfc822Size === mail.rfc822Size,
	);
	if (sameSize) return { kind: "Same", row: sameSize };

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
 * - `Arriving`: a move of our own brings the row here and writes the UID.
 * - `NewMail`: no row holds it; it takes this id.
 * - `NotYet`: the UID waits for the next round.
 */
export type SightingIdentity =
	| { kind: "Known"; rows: MessageItem[] }
	| { kind: "ListedElsewhere"; messageId: string }
	| { kind: "Moved"; row: IdentityCandidate }
	| { kind: "Arriving" }
	| { kind: "NewMail"; messageId: string }
	| { kind: "NotYet" };

export interface IdentifySightingsDeps {
	connection: Pick<IImapConnection, "openBox" | "search" | "fetchMessageBody">;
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
 * mutation in flight is stepped over or left for the next round.
 *
 * It runs between the batch FETCH and the save, in that position on purpose: it
 * SELECTs other folders on the one connection this sync has, and opens this one
 * again before it returns.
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
	const unknown = batch
		.filter((mail) => !known.has(mail.uid))
		.sort((a, b) => b.uid - a.uid);
	if (unknown.length === 0) return { identities, bodiesDownloaded: 0 };

	const candidates = await deps.messageService.listIdentityCandidates(
		accountConfigId,
		accountId,
		unknown.map((mail) => mail.sentDate),
		unknown.flatMap((mail) => canonicalRowId(accountId, mail) ?? []),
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
				unknown.some((mail) => couldBeSameMail(mail, row)),
		),
	);

	let departures: Departures = { departed: new Set(), held: new Set() };
	if (open.size > 0 && !folder.holdsEverything) {
		departures = await confirmDepartures(deps, accountId, mailbox, [...open]);
		await deps.connection.openBox(mailbox.fullPath);
	}

	let bodiesDownloaded = 0;
	const download = (uid: number) => async () => {
		bodiesDownloaded += 1;
		return deps.connection.fetchMessageBody(uid);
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
				case "Arriving":
					open.delete(verdict.row);
					return { kind: "Arriving" };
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
		const identity = await settle(mail).catch(
			(error: unknown): SightingIdentity => {
				deps.log.warn(
					{
						mailboxId,
						uid: mail.uid,
						error: error instanceof Error ? error.message : String(error),
					},
					"Could not compare a mail with its stored row; it waits for the next round",
				);
				return { kind: "NotYet" };
			},
		);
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
