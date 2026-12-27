import { createHash } from "node:crypto";
import { v5 as uuidv5 } from "uuid";
import type { CalendarObjectItem, SyncWarningItem } from "./types.js";

export const base36FromUUID = (uuid: string): string =>
	BigInt(`0x${uuid.replace(/-/g, "")}`)
		.toString(36)
		.padStart(25, "0");

export const base36uuid = (): string =>
	base36FromUUID(globalThis.crypto.randomUUID());

export const base36uuidv5 = (name: string, namespace: string): string =>
	base36FromUUID(uuidv5(name, namespace));

export const REMIT_NAMESPACE = "9e89694d-214b-4d9b-99f5-214b4d9b99f5";

export const deriveAccountConfigId = (userId: string): string =>
	base36uuidv5(`account:${userId}`, REMIT_NAMESPACE);

export const deriveAddressId = (
	accountConfigId: string,
	email: string,
): string =>
	base36uuidv5(
		`address:${accountConfigId}:${email.toLowerCase()}`,
		REMIT_NAMESPACE,
	);

/**
 * The id an account gets when it is imported while a removed one still holds the
 * id in the file. Derived, so a preview and two imports at once agree on it.
 */
export const deriveNextAccountId = (removedAccountId: string): string =>
	base36uuidv5(`accountafter:${removedAccountId}`, REMIT_NAMESPACE);

/**
 * The stored form of a calendar's URL segment (issue #15). A DAV path segment
 * is matched case-insensitively by the clients that bookmark one, so the folded
 * form is what both the derived id and the stored column are built from — the
 * id derivation folding on its own would let `findByUrlSegment` and a `get` by
 * derived id disagree about the same path.
 */
export const normalizeCalendarUrlSegment = (urlSegment: string): string =>
	urlSegment.trim().toLowerCase();

/**
 * Identity of a calendar collection (issue #15). Derived from the account
 * config and the collection's URL segment, so the CalDAV path a client
 * bookmarks resolves to a row with no lookup table, and provisioning the
 * default collection twice — two concurrent first uses of the same account —
 * writes the same row rather than a second, unreachable one.
 */
export const deriveCalendarId = (
	accountConfigId: string,
	urlSegment: string,
): string =>
	base36uuidv5(
		`calendar:${accountConfigId}:${normalizeCalendarUrlSegment(urlSegment)}`,
		REMIT_NAMESPACE,
	);

/**
 * URL segment of a calendar at a provider. Derived from the account and the
 * provider's own id of it, so listing the calendars of an account twice finds
 * the same collection and never makes a second one.
 */
export const connectedCalendarUrlSegment = (
	accountId: string,
	remoteCalendarId: string,
): string =>
	base36uuidv5(
		`connectedcalendar:${accountId}:${remoteCalendarId}`,
		REMIT_NAMESPACE,
	);

/**
 * Identity of a calendar's feed address (issue #1067). Derived from the
 * collection, so one calendar holds one active token by construction: rotating
 * rewrites the row it already has instead of leaving a second live address
 * nobody can see to revoke.
 */
export const deriveCalendarFeedTokenId = (calendarId: string): string =>
	base36uuidv5(`calendarfeedtoken:${calendarId}`, REMIT_NAMESPACE);

/**
 * Identity of a request to a provider to report changes in a calendar. The same
 * for a whole day of one sign-in, and a provider refuses an id that it knows. So
 * two jobs at once don't make the provider report each change twice, and neither
 * does one that stopped before it stored the answer, on the same day. The first
 * read on the next day asks again, and until the first reports end that costs a
 * second read for each change.
 */
export const deriveCalendarWatchId = (
	calendarId: string,
	refreshTokenHash: string,
	now: number,
): string =>
	base36uuidv5(
		`calendarwatch:${calendarId}:${refreshTokenHash}:${new Date(now).toISOString().slice(0, 10)}`,
		REMIT_NAMESPACE,
	);

/**
 * Identity of a calendar resource (issue #15). Derived from its collection and
 * its resource name — the last path segment of the resource's URL — so a
 * repeated PUT of the same resource rewrites its own row instead of forking a
 * duplicate the collection can never reach.
 *
 * The resource name, not the iCalendar UID, is the name: CalDAV addresses a
 * resource by URL, and a client is free to store the same UID under a second
 * name (RFC 4791 4.1). Keying on the UID would make those two resources one
 * row and silently lose the second.
 */
export const deriveCalendarObjectId = (
	calendarId: string,
	resourceName: string,
): string =>
	base36uuidv5(`calendarobject:${calendarId}:${resourceName}`, REMIT_NAMESPACE);

/**
 * What the UID of the later part of a series ends with. Derived, so the same
 * change of this and following, made again, makes the same later part. Every
 * write of the event gives it a higher `syncSequence`, and an `etag` can come
 * back, so a later change never gets the id of an earlier one.
 */
export const deriveLaterPartId = (
	{
		calendarObjectId,
		syncSequence,
	}: Pick<CalendarObjectItem, "calendarObjectId" | "syncSequence">,
	recurrenceId: string,
): string =>
	base36uuidv5(
		`calendarlaterpart:${calendarObjectId}:${syncSequence}:${Date.parse(recurrenceId)}`,
		REMIT_NAMESPACE,
	);

/** What the name of the later part of a series ends with, derived from its UID. */
export const deriveLaterPartName = (icalUid: string): string =>
	base36uuidv5(`calendarlaterpartname:${icalUid}`, REMIT_NAMESPACE);

/**
 * Name of the event that takes the place of one the provider deleted, when the
 * person keeps their version. Derived, so the same answer makes it once, also
 * after the database was put back. 32 hex digits, which every provider takes.
 */
export const deriveRemadeEventName = (
	calendarObjectId: string,
	icalData: string,
): string =>
	uuidv5(
		`calendarremade:${calendarObjectId}:${icalData}`,
		REMIT_NAMESPACE,
	).replaceAll("-", "");

/**
 * Identity of one write of a change to the provider, which leaves it on the
 * event. Derived from the change and from what the write says, so remit knows
 * its own write also when the database was put back to a moment before it.
 */
export const deriveCalendarWriteId = (
	changeId: string,
	icalData: string,
): string =>
	base36uuidv5(`calendarwrite:${changeId}:${icalData}`, REMIT_NAMESPACE);

/**
 * How an account signs its writes on an event at the provider. Others who use
 * remit can write to a shared calendar too, and everybody there can read this,
 * so it isn't the id of the account.
 */
export const deriveCalendarWriter = (accountId: string): string =>
	base36uuidv5(`calendarwriter:${accountId}`, REMIT_NAMESPACE);

/** Identity of a task, derived from its collection and resource name. */
export const deriveCalendarTaskId = (
	calendarId: string,
	resourceName: string,
): string =>
	base36uuidv5(`calendartask:${calendarId}:${resourceName}`, REMIT_NAMESPACE);

/**
 * Identity of a suggestion read out of a message (issue #1033). Derived from
 * the message, the MIME part the bytes came from and the event's iCalendar
 * UID, so re-reading the same message converges on the row it already wrote
 * instead of stacking a second card on the message every pass.
 *
 * All three parts are needed. The message alone would merge two invitations
 * sent in one mail; the part alone is not stable enough to key on across a
 * re-parse; and the UID keeps two events sent as one part apart.
 *
 * The message is in the seed, so identity is per message, not per event: a
 * later message carrying the same UID derives its own id, and the earlier
 * suggestion survives beside it as `Superseded`. The user can see which
 * revision they are being asked about, and the older message still has a card.
 * The same holds for a plain resend — a redelivered copy is a new message and
 * so a new card, which the SEQUENCE comparison then declines to supersede
 * anything for.
 */
export const deriveCalendarSuggestionId = (
	messageId: string,
	bodyPartId: string,
	icalUid: string,
): string =>
	base36uuidv5(
		`calendarsuggestion:${messageId}:${bodyPartId}:${icalUid}`,
		REMIT_NAMESPACE,
	);

export const bareMessageId = (value: string): string =>
	value.replace(/^[\s<]+|[\s>]+$/g, "");

export const wireMessageId = (value: string): string =>
	`<${bareMessageId(value)}>`;

export const isValidMessageId = (messageId: string | undefined): boolean =>
	messageId !== undefined && bareMessageId(messageId) !== "";

export const deriveMessageId = (
	accountId: string,
	messageIdHeader: string,
): string =>
	base36uuidv5(`message:${accountId}:${messageIdHeader}`, REMIT_NAMESPACE);

/**
 * Identity of a mail whose Message-ID cannot name its row: it has none, or
 * another row holds the id that one derives. Named after the place the server
 * first showed it, which no other mail ever takes (RFC 9051 section 2.3.1.1), so a
 * round that repeats its save lands on the same row.
 */
export const deriveSightedMessageId = (
	accountId: string,
	mailboxId: string,
	uidValidity: number,
	uid: number,
): string =>
	base36uuidv5(
		`messagesighted:${accountId}:${mailboxId}:${uidValidity}:${uid}`,
		REMIT_NAMESPACE,
	);

/**
 * Identity of a message copied into another folder (issue #75). Derived from
 * the source message and the destination mailbox so a copy is deterministic:
 * copying the same mail into the same folder twice — a replayed COPY event or a
 * repeated user copy — resolves to one row instead of a fresh unreachable
 * duplicate each time, for as long as the copy is in that folder
 * (`deriveCopyMessageIds`). A random id, which is what the copy path used before,
 * gave every attempt a new identity that no later sync or delete could reach.
 *
 * The destination mailbox is part of the name so a copy of one mail into two
 * folders is two rows, one per folder. It also keeps this id apart from the
 * ones sync gives a new row, so the copy row can never collide with, or be
 * overwritten by, a synced row.
 */
export const deriveCopyMessageId = (
	sourceMessageId: string,
	destinationMailboxId: string,
): string =>
	base36uuidv5(
		`messagecopy:${sourceMessageId}:${destinationMailboxId}`,
		REMIT_NAMESPACE,
	);

/** How many copies of one mail, made in the same folder, Remit can tell apart. */
const COPIES_PER_FOLDER = 10;

/**
 * Every id a copy of this mail in this folder can have. A copy keeps its id when it
 * moves on to another folder, so the next one takes the first id that is free. The
 * list is fixed, so the id of a copy still says which mail it is made from, also
 * when the copies before it are gone.
 *
 * They differ only in their last digit, so one hash gives all of them: an erase asks
 * for the ids of every mail it takes. The other 24 digits still tell two mails apart.
 */
export const deriveCopyMessageIds = (
	sourceMessageId: string,
	destinationMailboxId: string,
): string[] => {
	const first = deriveCopyMessageId(sourceMessageId, destinationMailboxId);
	const shared = first.slice(0, -1);
	const digit = Number.parseInt(first.slice(-1), 36);
	return Array.from(
		{ length: COPIES_PER_FOLDER },
		(_, at) => shared + ((digit + at) % 36).toString(36),
	);
};

/**
 * Identity of a conversation (issue #1017). Keyed on the account config, not on
 * the account: two mailboxes connected to one config hold the same conversation,
 * and keying on the account gave each of them its own thread rooted at the same
 * header — so a reply sent from the second account opened a conversation of one
 * beside the one it answered.
 *
 * Messages stay per account (`deriveMessageId`). Each account keeps its own copy
 * of a mail, and the copies meet in one thread through the shared root header.
 */
export const deriveThreadId = (
	accountConfigId: string,
	rootMessageIdHeader: string,
): string =>
	base36uuidv5(
		`thread:${accountConfigId}:${rootMessageIdHeader.toLowerCase()}`,
		REMIT_NAMESPACE,
	);

export const deriveEnvelopeId = (messageId: string): string =>
	base36uuidv5(`envelope:${messageId}`, REMIT_NAMESPACE);

/**
 * Canonical IMAP path for the root MIME node. BODYSTRUCTURE leaves the
 * root's `part` blank; we assign "0" so it has a stable, unambiguous key
 * across the codebase (BodyPart row id, S3 key, seed scripts).
 */
export const ROOT_PART_PATH = "0";

export const deriveBodyPartId = (messageId: string, partPath: string): string =>
	base36uuidv5(`bodypart:${messageId}:${partPath}`, REMIT_NAMESPACE);

/**
 * Identity of a quarantined message (issue #72). Derived rather than generated
 * so re-quarantining the same message rewrites its own row: the sync path can
 * write without first checking whether an entry already exists.
 *
 * `uidValidity` is part of the name because a uid alone does not identify a
 * message — only uidValidity + uid does, forever (RFC 9051 2.3.1.1). A mailbox
 * keeps its `mailboxId` across a UIDVALIDITY bump (the sync path updates the
 * same row), so without this a stale entry would derive the same id as a later,
 * unrelated message and suppress it from a sync round.
 */
export const deriveQuarantineId = (
	accountId: string,
	mailboxId: string,
	uidValidity: number,
	uid: number,
): string =>
	base36uuidv5(
		`quarantine:${accountId}:${mailboxId}:${uidValidity}:${uid}`,
		REMIT_NAMESPACE,
	);

/**
 * The `sha256:`-prefixed Message-ID hash a quarantine record carries, or
 * undefined when the message declared no usable Message-ID.
 *
 * The sync path coerces a missing Message-ID to `""`, and hashing that would
 * give every Message-ID-less message the same hash — so the one field whose
 * purpose is correlating reports of the same message would silently correlate
 * unrelated ones. Absent is the honest value, and this is the only way the
 * value is produced, so the empty hash cannot be written by accident.
 */
export const quarantineMessageIdHash = (
	messageIdHeader: string | undefined,
): string | undefined => {
	if (!messageIdHeader || !isValidMessageId(messageIdHeader)) return undefined;
	const digest = createHash("sha256")
		.update(messageIdHeader.trim())
		.digest("hex");
	return `sha256:${digest}`;
};

/**
 * Identity of a draft that a program gave a key of its own. The same person and
 * key, asked for twice or twice at once, is one draft.
 */
export const deriveKeyedDraftId = (
	accountConfigId: string,
	draftKey: string,
): string =>
	base36uuidv5(`draft:${accountConfigId}:${draftKey}`, REMIT_NAMESPACE);

/**
 * Identity of a file copied from a mail to a draft. The same file asked for
 * twice, or twice at once, is one row and one stored object.
 */
export const deriveCopiedAttachmentId = (
	outboxMessageId: string,
	messageId: string,
	partPath: string,
): string =>
	base36uuidv5(
		`copiedattachment:${outboxMessageId}:${messageId}:${partPath}`,
		REMIT_NAMESPACE,
	);

/** Identity of a message Remit moved out of spam, the same on every sighting. */
export const deriveJunkRescueId = (
	accountId: string,
	identity: string,
): string =>
	base36uuidv5(`junkrescue:${accountId}:${identity}`, REMIT_NAMESPACE);

export const deriveSyncWarningId = (
	accountId: string,
	mailboxId: string,
	uidValidity: number,
	uid: number,
	stage: SyncWarningItem["stage"],
): string =>
	base36uuidv5(
		`syncwarning:${accountId}:${mailboxId}:${uidValidity}:${uid}:${stage}`,
		REMIT_NAMESPACE,
	);
