import "@kattebak/typespec-drizzle-orm-generator";
import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";

import "../enums/AuthResultVerdict.tsp";
import "../enums/ClassificationLabel.tsp";
import "../enums/LabelAction.tsp";
import "../enums/MessageCategory.tsp";
import "../enums/MessageClassificationState.tsp";
import "../enums/MessageFlag.tsp";
import "../enums/MessageMutation.tsp";
import "../enums/MessageStatus.tsp";
import "../enums/MessageSyncStatus.tsp";
import "../enums/FromPlacement.tsp";
import "../enums/PlacementAction.tsp";
import "../enums/PlacementConfidence.tsp";
import "../enums/PlacementReason.tsp";
import "../enums/SenderTrust.tsp";
import "../enums/StarColor.tsp";
import "../scalars/string.tsp";
import "./Label.tsp";
import "./Spam.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("Structured sender-authenticity signal, derived from headers at classification time. Absent for messages classified before this field was introduced — clients should treat absence as no-signal.")
model MessageAuthenticity {
  @doc("Domain of the From header address")
  fromDomain: string;

  @doc("Retired: the unchecked `d=` of the DKIM-Signature header. Only mail judged before `signerDomain` was written carries it.")
  dkimDomain?: string;

  @doc("True when `signerDomain` does not match the From domain.")
  dkimMismatch: boolean;

  @doc("Domain of a DKIM signature that the receiving server checked and passed: one that matches the From domain when there is one, else the first. Absent on mail judged before this was written.")
  signerDomain?: string;

  @doc("SPF-checked envelope-from domain (`smtp.mailfrom`, falling back to `smtp.helo`) from the trusted Authentication-Results. Absent when the trusted header carried no SPF clause, or for messages classified before the field existed.")
  envelopeDomain?: string;

  @doc("Messages this account had already seen for the sender's standing key when this message arrived. A snapshot frozen at derivation time, deliberately not a live read — a message classified when the key stood at 340 always reads 340. Absent for messages classified before the field existed.")
  signerMessageCount?: int32;

  @doc("Epoch milliseconds this account first saw the sender's standing key, snapshotted at derivation time alongside `signerMessageCount`. Absent for messages classified before the field existed.")
  @unixTime("milliseconds")
  signerFirstSeenAt?: int64;
}

@doc("Which mail server gave the stored body of a message, and which bytes it gave.")
model MessageBodyOrigin {
  @doc("IMAP host of the connection that fetched the body.")
  imapHost: string;

  @doc("SHA-256 of the bytes that host gave. The host says nothing about a stored body with another checksum.")
  checksumSha256: string;
}

@doc("Provider authentication-results verdict, parsed from the Authentication-Results header at body-sync time. Absent for messages synced before this field was introduced.")
model MessageAuthResult {
  @doc("DMARC verdict (dmarc=)")
  dmarc?: AuthResultVerdict;

  @doc("SPF verdict (spf=)")
  spf?: AuthResultVerdict;

  @doc("DKIM verdict (dkim=)")
  dkim?: AuthResultVerdict;

  @doc("Where the stored body came from. It decides whose results count when the message is checked again. Absent on mail fetched before this was written, where no pass counts.")
  bodyOrigin?: MessageBodyOrigin;
}

@doc("One label the classification provider scored for a message, as body sync stored it.")
model ClassifierScore {
  @doc("The label the provider scored.")
  label: ClassificationLabel;

  @doc("The provider's confidence in `label`, between 0 and 1.")
  @minValue(0)
  @maxValue(1)
  confidence: float64;

  @doc("True when `confidence` reached the threshold for the provider's kind of confidence when body sync stored it: 0.7 for a calibrated provider, 0.8 for an advisory one.")
  confident: boolean;
}

@doc("Provider spam-filter signal, parsed from X-SpamExperts-Class / X-Spam-Status / X-HalOne-Spam-Probability at body-sync time. Absent for messages synced before this field was introduced.")
model MessageProviderSpam {
  @doc("True when the provider's filter classified this message as spam.")
  classified: boolean;

  @doc("Raw spam score string from the header, when present.")
  score?: string;

  @doc("Header name the signal was read from, for diagnostics.")
  source?: string;
}

@doc("Remit's placement decision for a message, recorded at body-sync time. Present only when Remit decided to act (action != leave); absent when the message was left in place or synced before placement rolled out. Also written when the message was judged junk and kept out of the Junk folder (`dryRun`).")
model MessagePlacementVerdict {
  @doc("The direction Remit decided to move the message.")
  action: PlacementAction;

  @doc("Confidence of the verdict. A Junk arrival not judged junk moves to the Inbox at either confidence, and one judged junk stays in Junk. Outside Junk only a `Confident` verdict moves the message.")
  confidence: PlacementConfidence;

  @doc("The folder the message was in when the verdict was made: inbox | junk | other.")
  fromPlacement: FromPlacement;

  @doc("Deterministic signals the verdict was based on, for diagnostics.")
  reasons: PlacementReason[];

  @doc("True when the message was judged junk and stays where it is, because the mail server empties its Junk folder by itself or because the text came long after the message. False otherwise.")
  dryRun: boolean;

  @doc("Body-sync timestamp the verdict was decided at (epoch millis).")
  @unixTime("milliseconds")
  decidedAt: int64;
}

@doc("Recorded when a standing filter (RFC 034) moved this message at body-sync time. Present only for a real, index-time filter move, so the client can render the badge naming the destination, offer an undo back to the source folder, and link to the filter in Settings. A retroactive back-apply move attributes to no filter and never writes this (RFC 034 Decision 3.3).")
model MessageFilterMove {
  @doc("The standing filter that moved the message — lets the client link the badge to Settings › Filters.")
  filterId: UUID;

  @doc("The mailbox the message was in before the filter moved it. The undo target: undo returns the message here and does not disable the filter.")
  sourceMailboxId: UUID;

  @doc("The mailbox the filter moved the message into. The move is still in effect while the message sits here; any move away (undo or manual) clears the badge.")
  destinationMailboxId: UUID;

  @doc("Body-sync timestamp the move was decided at (epoch millis).")
  decidedAt: int64;
}

@doc("Recorded when the user reported this message as spam via `POST /messages/report-spam`. Present means the report stands; absent means never reported, or reported and then undone via `POST /messages/not-spam` (which clears it). Backs the \"Reported as spam · Undo\" affordance independent of the message's current folder — the underlying move can settle, fail, or no-op (already in Junk) without changing whether the report itself is shown.")
model MessageSpamReport {
  @doc("Timestamp (epoch millis) the report was made.")
  @unixTime("milliseconds")
  reportedAt: int64;
}

@doc("Present only when Remit auto-moved this message on body-sync. Two shapes share this model: a classifier placement move carries `action` + `fromPlacement` (Inbox/Junk direction); a standing-filter move carries `fromMailboxId` + `destinationMailboxId` + `filterId` (an arbitrary destination folder). Absent means the message was not auto-moved by Remit — clients treat absence as no indicator.")
model AutoMovedInfo {
  @doc("Classifier move only: direction Remit moved the message — MoveToInbox | MoveToJunk. Absent for a standing-filter move, which names its destination via `destinationMailboxId` instead.")
  action?: PlacementAction;

  @doc("Classifier move only: folder role the message was moved from — inbox | junk | other. Used to render \"moved from Junk\" and to resolve the undo target via MailboxRole. Absent for a standing-filter move, which names its source via `fromMailboxId`.")
  fromPlacement?: FromPlacement;

  @doc("Standing-filter move only: the mailbox the message was moved out of. The undo target — the client resolves its display name for the badge and moves the message back here.")
  fromMailboxId?: UUID;

  @doc("Standing-filter move only: the mailbox the filter moved the message into. The move is still in effect while the message sits here.")
  destinationMailboxId?: UUID;

  @doc("Standing-filter move only: the filter that moved the message, for the Settings › Filters link. Undo does not disable it.")
  filterId?: UUID;
}

@doc("Core message entity. The combination of Mailbox.uidValidity + Message.uid uniquely identifies a message forever per RFC 9051 Section 2.3.1.1.")
@entity("message", "remit")
@index(
  "Message",
  {
    pk: [MessageRecord.messageId],
    sk: [],
  }
)
@index(
  "byMailboxId",
  {
    collection: "message",
    index: "gsi0",
    pk: [MessageRecord.mailboxId],
    sk: [MessageRecord.uid],
  }
)
@index(
  "byMailboxInternalDate",
  {
    index: "gsi1",
    pk: [MessageRecord.mailboxId],
    sk: [MessageRecord.internalDate],
  }
)
@index(
  "byMessageId",
  {
    collection: "messageData",
    index: "gsi2",
    pk: [MessageRecord.messageId],
    sk: [],
  }
)
@Drizzle.indexDef("message_by_body_storage_key", [MessageRecord.bodyStorageKey])
@Drizzle.indexDef(
  "message_by_pending_placement",
  [MessageRecord.updatedAt],
  false,
  "status IN ('moving', 'deleting')"
)
model MessageRecord {
  @doc("Primary identifier (internal UUID)")
  @visibility(Lifecycle.Read)
  messageId: UUID;

  @doc("Reference to parent mailbox")
  @visibility(Lifecycle.Read)
  mailboxId: UUID;

  @doc("IMAP UID - unique within mailbox, strictly ascending, never reused under same UIDVALIDITY")
  @visibility(Lifecycle.Read)
  @minValue(1)
  uid: int64;

  @doc("Relative position (1-based), changes on EXPUNGE")
  @visibility(Lifecycle.Read)
  @minValue(1)
  sequenceNumber: int32;

  @doc("Message size in octets in RFC 5322 format")
  @visibility(Lifecycle.Read)
  @minValue(0)
  rfc822Size: int64;

  @doc("Server receipt timestamp (INTERNALDATE)")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  internalDate: int64;

  @doc("Reference to parsed envelope data")
  @visibility(Lifecycle.Read)
  envelopeId: UUID;

  @doc("Reference to root body part for BODYSTRUCTURE")
  @visibility(Lifecycle.Read)
  rootBodyPartId: UUID;

  @doc("Storage URI for the message body (set when body has been fetched and stored)")
  @visibility(Lifecycle.Read)
  bodyStorageKey?: string;

  @doc("Content hash that identifies this mail across folders and UIDs: `sha256:` and the SHA-256 of the Date, From, Subject and Message-ID lines as sent plus the raw body. Absent until the body is stored, and on older rows until a comparison needs it. Persistence-only: no response model exposes it.")
  @visibility(Lifecycle.Read)
  contentHash?: string;

  @doc("Message lifecycle status for move/delete operations. Defaults to `active` (normal, visible).")
  @visibility(Lifecycle.Read)
  status: MessageStatus = MessageStatus.active;

  @doc("Sync status for move/delete operations, read as a pair with `status` (imap-mutations R3). The `synced` column default only applies to a row written without the field: the repository always supplies one, and an ordinary inbound sync writes `pending`, which nothing later promotes. So `pending` here does not mean an outstanding move or delete — `status` names that. `failed` marks an attempt about to be redelivered, or on an `active` row a mutation that gave up while no search has an answer yet, and `abandoned` marks one whose search ended in doubt. A refused one is `pending`, with its name in `abandonedMutation`.")
  @visibility(Lifecycle.Read)
  syncStatus: MessageSyncStatus = MessageSyncStatus.synced;

  @doc("Which mutation gave up on this message. A give-up only on an `active` row whose `syncStatus` isn't `synced`. `copy` counts on every `active` row: a copy of this message was not made. On a `deleting` row `delete` marks a permanent delete of its own and `none` marks Empty Trash. On an `active` and `synced` row `delete` marks a mail that a cut-off erase may have taken. It is `none` everywhere else, so the absent state is a named value rather than a missing attribute. Written by the same transition that gives the row back, because a hand-back sets `status` back to `active` and that is the field which named the mutation.")
  @visibility(Lifecycle.Read)
  abandonedMutation: MessageMutation = MessageMutation.none;

  @doc("Original mailbox ID before move (for restore from trash)")
  @visibility(Lifecycle.Read)
  originalMailboxId?: UUID;

  @doc("Original UID before move (for debugging/audit)")
  @visibility(Lifecycle.Read)
  originalUid?: int64;

  @doc("Header-derived category. Defaults to `uncategorized`, a named value rather than absence. It covers two states — metadata-synced but not yet classified, and classified with nothing to say — and `classificationState` is what tells them apart.")
  @visibility(Lifecycle.Read)
  category: MessageCategory = MessageCategory.uncategorized;

  @doc("Whether the header classifier has examined this message's body. Defaults to `NotExamined`, the named pending state every message written before this field existed carries. A field of its own rather than a reading of `category` or of `bodyStorageKey`: `uncategorized` is both the pending value and the classifier's own \"nothing to say\", and key presence is the storage fact, not the derivation's. Persistence-only — no response model exposes it — and it is what a later backfill selects the never-examined cohort by.")
  @visibility(Lifecycle.Read)
  classificationState: MessageClassificationState = MessageClassificationState.NotExamined;

  @doc("Structured sender-authenticity signal from a DKIM signature the receiving server checked. Absent when it reported none that passed — absence means no signal.")
  @visibility(Lifecycle.Read)
  authenticity?: MessageAuthenticity;

  @doc("Provider authentication-results signal parsed from Authentication-Results header. Absent for messages synced before this field was introduced.")
  @visibility(Lifecycle.Read)
  authResult?: MessageAuthResult;

  @doc("Provider spam-filter signal from X-Spam-* / X-SpamExperts-Class headers. Absent for messages synced before this field was introduced.")
  @visibility(Lifecycle.Read)
  providerSpam?: MessageProviderSpam;

  @doc("True when a List-Unsubscribe header is present, indicating a bulk/mailing-list sender. Defaults to false.")
  @visibility(Lifecycle.Read)
  hasListUnsubscribe: boolean = false;

  @doc("Set to true when Remit auto-moved this message out of Junk via the rescue heuristic. Guards against re-rescue loops. Defaults to false.")
  @visibility(Lifecycle.Read)
  movedByRemit: boolean = false;

  @doc("Remit's placement verdict, recorded when Remit decided to act (action != leave). Absent means left-in-place or synced before placement rolled out. Recorded in dry-run too, so the dark-ship distribution is queryable.")
  @visibility(Lifecycle.Read)
  placementVerdict?: MessagePlacementVerdict;

  @doc("Recorded when a standing filter moved this message at body-sync time (RFC 034). Absent means no filter moved it — a classifier move records `placementVerdict` instead, and a retroactive back-apply records neither. Drives the arbitrary-destination auto-moved badge and its undo.")
  @visibility(Lifecycle.Read)
  filterMove?: MessageFilterMove;

  @doc("Body-sync timestamp (epoch millis) the classifier's placement verdict was first decided, whether the verdict was to move the message or to leave it in place. Absent means placement has never been evaluated for this message. Guards `computePlacement` against a re-entrant body-sync pass (`fetchAndGetBody`'s `NoSuchKey` fallback, `syncBodies(..., force: true)`) re-deciding — and possibly reversing — a placement a user has since overridden by hand. `movedByRemit` remains the guard for a message that was placement-decided before this field existed.")
  @visibility(Lifecycle.Read)
  placementDecidedAt?: int64;

  @doc("Every score the classification provider gave this message at body sync. Empty when the provider was not asked or gave no answer, and for every message synced before scores were stored. Persistence-only: no response model exposes it.")
  @visibility(Lifecycle.Read)
  classifierScores: ClassifierScore[] = #[];

  @doc("Recorded when the user reported this message as spam. Absent means never reported, or reported and then undone (`POST /messages/not-spam` clears it). Independent of the message's current folder — deliberately not derived from \"sits in Junk\", which is also true of a message Remit moved on its own.")
  @visibility(Lifecycle.Read)
  spamReport?: MessageSpamReport;

  @doc("The spam outcome for this message (RFC 041). Defaults to `NotChecked`; body sync records `ScreenedOut` when stage 1 let the message through, or the spam service's answer.")
  @visibility(Lifecycle.Read)
  spamVerdict: MessageSpamVerdict = #{ state: "NotChecked" };

  @doc("True once the owner marked this message Not spam, until they report it as spam again. A cleared message carries no Spam or Phishing label, and a rescan records its verdict without labelling or moving it, so clients read this before `spamVerdict` and raise no warning while it is true.")
  @visibility(Lifecycle.Read)
  spamCleared: boolean = false;

  @visibility(Lifecycle.Read)
  @createdAt
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  updatedAt: int64;
}

@doc("Message flags as defined in RFC 9051 Section 2.3.2")
@entity("messageFlag", "remit")
@index(
  "MessageFlag",
  {
    pk: [MessageFlag.messageFlagId],
    sk: [],
  }
)
@index(
  "byMessageId",
  {
    collection: "messageData",
    index: "gsi2",
    pk: [MessageFlag.messageId],
    sk: [MessageFlag.messageFlagId],
  }
)
model MessageFlag {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  messageFlagId: UUID;

  @doc("Reference to parent message")
  @visibility(Lifecycle.Read)
  messageId: UUID;

  @doc("Flag value: system flag, common keyword, or custom keyword")
  @visibility(Lifecycle.Read)
  flagName: MessageFlagValue;

  @doc("When the flag was set")
  @visibility(Lifecycle.Read)
  setAt: int64;

  @visibility(Lifecycle.Read)
  @createdAt
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  updatedAt: int64;
}

@doc("Core message entity as the API carries it: the stored row plus the Message-ID header, which is stored on the message's thread row.")
model Message {
  ...MessageRecord;

  @doc("Message-ID header value for quick reference")
  @visibility(Lifecycle.Read)
  messageIdHeader?: string;
}

// ============================================
// API Response Models
// ============================================

@doc("Core message metadata for API responses")
model MessageSummaryResponse {
  ...PickProperties<
    Message,
    | "messageId"
    | "mailboxId"
    | "uid"
    | "rfc822Size"
    | "internalDate"
    | "messageIdHeader"
    | "authenticity"
    | "status"
    | "syncStatus"
    | "abandonedMutation"
    | "spamVerdict"
    | "spamCleared"
  >;

  @doc("Opens this message in the app, whichever folder it moves to later. Absent while the message is in no conversation yet, because the app opens a message inside its conversation.")
  link?: string;

  @doc("Present only when Remit auto-moved this message on body-sync. Absent means the message was not auto-moved by Remit.")
  autoMoved?: AutoMovedInfo;

  @doc("Labels applied to this message — filter-, organize-, and manually-applied alike (issue #26). Absent/empty means no label is applied.")
  labels?: LabelSummaryResponse[];

  @doc("Present when the user reported this message as spam and the report has not been undone. Backs the \"Reported as spam · Undo\" affordance.")
  spamReport?: MessageSpamReport;
}

@doc("Message envelope (header metadata)")
model EnvelopeResponse {
  @doc("Reference to parent message")
  messageId: UUID;

  @doc("Message date")
  @unixTime("milliseconds")
  date: int64;

  @doc("Message subject")
  subject?: string;

  @doc("RFC 2822 Message-ID header value")
  messageIdValue?: string;

  @doc("From addresses")
  from: EnvelopeAddressResponse[];

  @doc("To addresses")
  to: EnvelopeAddressResponse[];

  @doc("CC addresses")
  cc: EnvelopeAddressResponse[];

  @doc("BCC addresses")
  bcc: EnvelopeAddressResponse[];

  @doc("Reply-To addresses")
  replyTo: EnvelopeAddressResponse[];

  @doc("Header-derived category for the message. Always present: `Message.category` is NOT NULL with an `uncategorized` default, and `uncategorized` is a named value — no category — rather than a stand-in for absence or for `personal` (issue #45).")
  category: MessageCategory;

  @doc("Trust level for the From address, derived from AddressFlags at read time.")
  senderTrust: SenderTrust;
}

@doc("Complete message description including all related data. `body` carries the text to show; the bytes of every part are at its `BodyPartResponse.contentUrl`.")
model DescribeMessageResponse {
  @doc("Core message metadata")
  message: MessageSummaryResponse;

  @doc("Envelope data")
  envelope: EnvelopeResponse;

  @doc("The flags that the mail server has. A read or star change that is still on its way isn't in them yet.")
  flags: string[];

  @doc("The parts the mail is made of, in the order of the mail. Each part exposes `contentUrl` for fetching its bytes.")
  bodyParts: BodyPartResponse[];

  @doc("The text to show, so opening a message needs no second request. Absent when the stored text, with the pictures inside it, is larger than 768 KiB, when the request has `body=false`, and in an answer a device stored before this field existed: read the part's `contentUrl` instead.")
  body?: MessageBody;

  @doc("Message references (In-Reply-To and References headers)")
  references: MessageReferenceResponse[];
}

@doc("Raw RFC822/MIME source of a message (headers and body), decoded as a string for inspection.")
model RawMessageResponse {
  @doc("The complete RFC822/MIME source of the message, headers included. Each character stands for one byte, from 0 to 255.")
  raw: string;
}

@doc("Which part of a message its text comes from. `None` when the message has no text, such as one with only attachments.")
enum MessageTextSource {
  Plain: "Plain",
  Html: "Html",
  None: "None",
}

@doc("The whole text of a message, for reading it outside a browser.")
model MessageTextResponse {
  @doc("The message the text belongs to")
  messageId: UUID;

  @doc("Opens this message in the app, whichever folder it moves to later. Absent while the message is in no conversation.")
  link?: string;

  @doc("`Plain` when the sender wrote plain text, `Html` when the text is made from the HTML.")
  source: MessageTextSource;

  @doc("The text, never cut short. Empty when `source` is `None`.")
  text: string;
}

// ============================================
// API Input Models
// ============================================

@doc("Input for updating message flags (translated to IMAP flags server-side)")
model UpdateFlagsInput {
  @doc("Mark the message as read, or with `false` as unread")
  isRead?: boolean;

  @doc("Put a star on the message, or with `false` take it off")
  isStarred?: boolean;

  @doc("The color of the star")
  starColor?: StarColor;
}

@doc("Input for bulk message operations")
model BulkMessageInput {
  @doc("The ids of the messages, at most 100")
  @minItems(1)
  @maxItems(100)
  messageIds: UUID[];
}

@doc("Input for moving messages")
model MoveMessagesInput {
  ...BulkMessageInput;

  @doc("The folder to move the messages to")
  destinationMailboxId: UUID;

  @doc("""
    The folder the messages have to be in for this move, such as the folder an undo takes them back out of. A message that is in another folder by now is left alone and counts in `failureCount`. One that is already in the destination counts as moved.
    
    Without it each message is moved from whichever folder it is in. Either way the server first waits for a move that is still running, and uses the folder the message is in after that.
    """)
  expectedMailboxId?: UUID;
}

@doc("One message a bulk call moved, with the folder it was in before.")
model BulkMessageOutcome {
  @doc("The message that moved")
  messageId: UUID;

  @doc("The folder the message was in before the call. An undo moves it back here. The destination itself when the message was there already.")
  mailboxId: UUID;

  @doc("Opens this message in the app, whichever folder it moves to later. Absent while the message is in no conversation.")
  link?: string;
}

@doc("Bulk operation result for message operations")
model MessageBulkOperationResult {
  @doc("Number of items accepted for processing")
  successCount: int32;

  @doc("Number of items rejected before processing. For `moveMessages` and `deleteMessages` this includes a message that no longer exists; the other messages still go through.")
  @failureCount
  failureCount: int32;

  @doc("The messages that `moveMessages` moved, or `deleteMessages` moved to Trash. Absent from every other call, and when messages were erased.")
  messages?: BulkMessageOutcome[];

  @doc("Messages that `moveMessages` or `deleteMessages` accepted and that the mail server only gets later: the change failed on the way out, and so did putting the message back. They count as accepted, because the server sends the change again by itself after about an hour. Absent when there are none.")
  delayedMessageIds?: UUID[];
}

@doc("One message's failure reason within a report-spam or not-spam bulk call.")
model SpamReportFailure {
  @doc("The message that failed")
  messageId: UUID;

  @doc("Why it failed, safe to show the user as-is. One of a small allowlisted set of user-facing messages (e.g. \"has not settled yet\" while a prior move is still in flight) — never a raw internal error, which is logged server-side instead and never returned here. Not intended to be parsed programmatically.")
  reason: string;
}

@doc("Result of a report-spam or not-spam bulk call. Extends the standard counts with a reason per failed message: a partial failure here is an expected, routine outcome (a move from a prior press still settling) the client should be able to explain, not just count.")
model SpamReportBulkResult {
  ...MessageBulkOperationResult;

  @doc("One entry per message that failed, naming why. Absent or empty when every message succeeded.")
  failures?: SpamReportFailure[];
}

// ============================================
// Bulk Flag Update
// ============================================

@doc("Input for bulk flag update operations")
model BulkUpdateFlagsInput {
  @doc("The ids of the messages, at most 100")
  @minItems(1)
  @maxItems(100)
  messageIds: UUID[];

  @doc("Mark the messages as read, or with `false` as unread")
  isRead?: boolean;

  @doc("Put a star on the messages, or with `false` take it off")
  isStarred?: boolean;

  @doc("The color of the star")
  starColor?: StarColor;
}

// ============================================
// Delete Messages (with options)
// ============================================

@doc("Input for deleting messages")
model DeleteMessagesInput {
  @doc("The ids of the messages, at most 100")
  @minItems(1)
  @maxItems(100)
  messageIds: UUID[];

  @doc("""
    Erase the messages for good instead of moving them to Trash. Default: false. With a `confirmation` only messages that are in Trash are erased, and without one a message is erased whichever folder it is in.
    
    Without it a message already in Trash stays there and counts in `failureCount`.
    """)
  @harmlessWhen(false)
  permanent?: boolean = false;

  @doc("""
    The folder the user saw the messages in when they confirmed. A message that is in another folder by now is left alone and counts in `failureCount`.
    
    Without it nothing says where the user saw them, so each message is deleted from the folder it is in when the request arrives.
    """)
  expectedMailboxId?: UUID;
}

// ============================================
// Copy Messages
// ============================================

@doc("Input for copying messages to another mailbox")
model CopyMessagesInput {
  @doc("List of message IDs to copy")
  @minItems(1)
  @maxItems(100)
  messageIds: UUID[];

  @doc("Destination mailbox ID")
  destinationMailboxId: UUID;
}

// ============================================
// Manual Label Apply/Remove (issue #26)
// ============================================

@doc("Input for a manual bulk label action — the \"just these\" scope (RFC 034 recap). `appliedByFilterId` never gets set on the resulting `MessageLabel` rows; that provenance is reserved for filter/organize applies (RFC 034 Decision 3.3).")
model UpdateMessageLabelsInput {
  ...BulkMessageInput;

  @doc("The label to put on or take off")
  labelId: UUID;

  @doc("Whether to put the label on or take it off")
  action: LabelAction;
}

// ============================================
// Trash Responses
// ============================================

@doc("What emptying Trash would erase now")
model TrashResponse {
  @doc("Number of messages that emptying Trash would erase now. It leaves out messages that an earlier request is still erasing.")
  messageCount: int32;

  @doc("Number of messages still on their way into Trash. They are not in `messageCount`, and a request with this `confirmation` leaves them.")
  arrivingCount: int32;

  @doc("Stands for exactly the messages in `messageCount`. Opaque: hand it back to `emptyTrash` as it is.")
  confirmation: string;
}

@doc("Response from emptying trash")
model EmptyTrashResponse {
  @doc("Number of messages permanently deleted")
  deletedCount: int32;
}
