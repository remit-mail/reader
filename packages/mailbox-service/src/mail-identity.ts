import type { IdentityCandidate } from "@remit/data-ports";
import {
	bareMessageId,
	deriveCopyMessageId,
	deriveMessageId,
	deriveSightedMessageId,
	isValidMessageId,
} from "@remit/data-ports/id";
import { MessageStatus } from "@remit/domain-enums";
import type { Departures } from "./external-move.js";
import {
	carriesForeignUid,
	isPlacementUnsettled,
} from "./placement-settled.js";
import type { ImapAddress, ImapEnvelope, ImapMessage } from "./types.js";

// Some IMAP servers (e.g. Hostnet) emit these literal placeholders in the
// ENVELOPE when they cannot parse a From header, instead of leaving the
// address parts empty.
const HOSTNET_MISSING_MAILBOX = "missing_mailbox";
const HOSTNET_MISSING_DOMAIN = "missing_domain";

/**
 * A From address is only usable when it looks like a real mailbox: both parts
 * present, neither is a known "could not parse" sentinel, and the host carries
 * an actual domain (at least one dot). Detect this structurally so a fabricated
 * string like `missing_mailbox@missing_domain` is never persisted as a sender.
 */
export const isParseableEmailAddress = (
	address: ImapAddress | undefined,
): boolean => {
	if (!address) return false;
	const mailbox = address.mailbox?.trim();
	const host = address.host?.trim();
	if (!mailbox || !host) return false;
	if (mailbox === HOSTNET_MISSING_MAILBOX || host === HOSTNET_MISSING_DOMAIN) {
		return false;
	}
	return host.includes(".");
};

/** The sender address a mail is listed under; absent when the server could not parse one. */
export const senderOf = (
	envelope: ImapEnvelope | undefined,
): string | undefined => {
	const from = envelope?.from?.[0];
	return isParseableEmailAddress(from)
		? `${from?.mailbox}@${from?.host}`.toLowerCase()
		: undefined;
};

/**
 * Parse an external `Date:` header into an epoch-millisecond integer.
 *
 * The IMAP envelope `date` is a raw RFC 2822 header copied verbatim from the
 * message. It can be missing, malformed, or in a format `Date` cannot parse —
 * `new Date(raw).getTime()` then yields `NaN`. `NaN` is not a valid integer
 * and ElectroDB rejects it, which previously threw on the envelope upsert and
 * (because the batch aborted on the first rejection) stalled the whole mailbox.
 *
 * When the header is unparseable we fall back to `fallbackMs` — the IMAP
 * server's own INTERNALDATE receive time, always a valid integer. The raw
 * header is preserved separately in `dateRaw`, so nothing is lost.
 */
export const parseHeaderDate = (
	raw: string | undefined,
	fallbackMs: number,
): { value: number; usedFallback: boolean } => {
	if (raw !== undefined && raw !== "") {
		const parsed = new Date(raw).getTime();
		if (Number.isFinite(parsed)) {
			return { value: parsed, usedFallback: false };
		}
	}
	return { value: fallbackMs, usedFallback: true };
};

/** What a FETCH and a stored row both say about a mail, in the form the row holds it. */
export type MailFacts = Pick<
	IdentityCandidate,
	"messageIdHeader" | "sentDate" | "fromEmail" | "subject" | "rfc822Size"
>;

export interface SightedMail extends MailFacts {
	uid: number;
	sentDate: number;
}

export const sightedMailOf = ({
	uid,
	envelope,
	internalDate,
	size,
}: Pick<
	ImapMessage,
	"uid" | "envelope" | "internalDate" | "size"
>): SightedMail => ({
	uid,
	messageIdHeader: envelope?.messageId,
	sentDate: parseHeaderDate(envelope?.date, internalDate.getTime()).value,
	fromEmail: senderOf(envelope),
	subject: envelope?.subject,
	rfc822Size: size ?? 0,
});

const sameText = (a: string | undefined, b: string | undefined): boolean =>
	(a ?? "") === (b ?? "");

const sameMessageId = (a: MailFacts, b: MailFacts): boolean =>
	bareMessageId(a.messageIdHeader ?? "") ===
	bareMessageId(b.messageIdHeader ?? "");

export const isSameEnvelope = (a: MailFacts, b: MailFacts): boolean =>
	sameMessageId(a, b) &&
	a.sentDate === b.sentDate &&
	sameText(a.fromEmail, b.fromEmail) &&
	sameText(a.subject, b.subject);

export const isSameEnvelopeAndSize = (a: MailFacts, b: MailFacts): boolean =>
	isSameEnvelope(a, b) && a.rfc822Size === b.rfc822Size;

/**
 * Whether two mails could be the same one: the same Message-ID and Date, or,
 * when neither has a usable Message-ID, the same Date, From and Subject.
 */
export const couldBeSameMail = (a: MailFacts, b: MailFacts): boolean =>
	isValidMessageId(a.messageIdHeader)
		? sameMessageId(a, b) && a.sentDate === b.sentDate
		: isSameEnvelope(a, b);

export interface SightingFolder {
	mailboxId: string;
	/** All Mail, Starred and Important: a view of mail filed elsewhere. */
	holdsEverything: boolean;
	/** The account files mail by label, so one mail in two folders is one mail. */
	foldersAreLabels: boolean;
}

/**
 * What a sighting of a mail is, judged against the rows it could be.
 *
 * - `ThisRow`: the row is this mail and stays where it stands.
 * - `Moved`: the row's old folder let go of the mail, and this is it.
 * - `Arriving`: a move of our own is bringing the row here and writes the UID.
 * - `InDoubt`: the old folder let go of these rows, and only a comparison of
 *   the content says whether one of them is this mail.
 * - `NotYet`: a mutation in flight or a folder that could not be asked leaves
 *   it open, so the UID waits for the next round.
 */
export type SightingVerdict =
	| { kind: "ThisRow"; row: IdentityCandidate }
	| { kind: "Moved"; row: IdentityCandidate }
	| { kind: "Arriving"; row: IdentityCandidate }
	| { kind: "InDoubt"; rows: IdentityCandidate[] }
	| { kind: "NewMail" }
	| { kind: "NotYet" };

export const resolveSighting = (
	mail: SightedMail,
	rows: readonly IdentityCandidate[],
	folder: SightingFolder,
	departures: Departures,
): SightingVerdict => {
	const candidates = rows.filter(
		(row) => row.status !== MessageStatus.deleted && couldBeSameMail(mail, row),
	);

	const leaving = candidates.find(
		(row) =>
			carriesForeignUid(row) &&
			row.originalMailboxId === folder.mailboxId &&
			row.uid === mail.uid,
	);
	if (leaving) return { kind: "ThisRow", row: leaving };

	const sameSize = (row: IdentityCandidate) =>
		row.rfc822Size === mail.rfc822Size;

	if (folder.holdsEverything) {
		const [known] = isValidMessageId(mail.messageIdHeader)
			? [...candidates.filter(sameSize), ...candidates]
			: candidates.filter(sameSize);
		return known ? { kind: "ThisRow", row: known } : { kind: "NewMail" };
	}

	const inFlight = candidates.filter(isPlacementUnsettled);
	const standing = candidates.filter((row) => !isPlacementUnsettled(row));
	const departed = standing.filter((row) =>
		departures.departed.has(row.messageId),
	);
	const held = standing.filter((row) => departures.held.has(row.messageId));

	const arriving = inFlight.find(
		(row) =>
			row.mailboxId === folder.mailboxId && isSameEnvelopeAndSize(mail, row),
	);
	if (arriving && departed.length === 0) {
		return { kind: "Arriving", row: arriving };
	}

	const moved =
		!arriving && isValidMessageId(mail.messageIdHeader)
			? departed.find((row) => isSameEnvelopeAndSize(mail, row))
			: undefined;
	if (moved) return { kind: "Moved", row: moved };

	if (inFlight.length > 0 || departed.length + held.length < standing.length) {
		return { kind: "NotYet" };
	}
	if (departed.length > 0) return { kind: "InDoubt", rows: departed };

	// A label is the same mail filed twice. Anything else the server still holds
	// elsewhere is a second copy, and a second copy in this very folder is listed
	// beside the first: the list matches the server, and a delete removes the copy
	// that was clicked.
	const listedAlready = held.find(
		(row) =>
			folder.foldersAreLabels &&
			row.mailboxId !== folder.mailboxId &&
			sameSize(row),
	);
	return listedAlready
		? { kind: "ThisRow", row: listedAlready }
		: { kind: "NewMail" };
};

/**
 * The ids of a batch's new rows, given out together so no two mails claim one.
 *
 * A mail takes the id its Message-ID derives, by which replies and sent mail
 * find their parent, unless a row holds it already. Any other mail is named
 * after the folder and UID it was first seen at. A row that kept that name
 * after leaving the folder is the same mail, and what is still here is its copy.
 */
export const newRowIds = (
	accountId: string,
	mailbox: { mailboxId: string; uidValidity: number },
	mails: readonly SightedMail[],
	takenIds: Iterable<string>,
): Map<number, string> => {
	const taken = new Set(takenIds);
	const ids = new Map<number, string>();
	for (const mail of mails) {
		const canonical = canonicalRowId(accountId, mail);
		let id =
			canonical !== undefined && !taken.has(canonical)
				? canonical
				: deriveSightedMessageId(
						accountId,
						mailbox.mailboxId,
						mailbox.uidValidity,
						mail.uid,
					);
		while (taken.has(id)) id = deriveCopyMessageId(id, mailbox.mailboxId);
		taken.add(id);
		ids.set(mail.uid, id);
	}
	return ids;
};

/** The id a mail's own Message-ID derives; none for a mail without a usable one. */
export const canonicalRowId = (
	accountId: string,
	mail: Pick<MailFacts, "messageIdHeader">,
): string | undefined =>
	mail.messageIdHeader !== undefined && isValidMessageId(mail.messageIdHeader)
		? deriveMessageId(accountId, mail.messageIdHeader)
		: undefined;
