import "@kattebak/typespec-drizzle-orm-generator";
import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";

import "../enums/MailboxAttribute.tsp";
import "../enums/MailboxCursorState.tsp";
import "../enums/MailboxSpecialUse.tsp";
import "../enums/MailboxSyncStatus.tsp";
import "../enums/MessageFlag.tsp";
import "../enums/NamespaceType.tsp";
import "../scalars/string.tsp";
import "./Address.tsp";
import "../util.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("Represents an IMAP mailbox (folder). Contains IMAP-specific identifiers for message synchronization.")
@entity("mailbox", "remit")
@index(
  "Mailbox",
  {
    pk: [Mailbox.mailboxId],
    sk: [],
  }
)
@index(
  "byAccountId",
  {
    collection: "account",
    index: "gsi0",
    pk: [Mailbox.accountId],
    sk: [],
  }
)
@index(
  "byMailboxId",
  {
    collection: "mailbox",
    index: "gsi1",
    pk: [Mailbox.mailboxId],
    sk: [],
  }
)
@Drizzle.indexDef(
  "mailbox_by_account_full_path",
  [Mailbox.accountId, Mailbox.fullPath],
  true
)
model Mailbox {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  mailboxId: UUID;

  @doc("Reference to the owning account")
  @visibility(Lifecycle.Read)
  accountId: UUID;

  @doc("Namespace type: personal, other_users, or shared")
  @visibility(Lifecycle.Create, Lifecycle.Read)
  namespaceType: NamespaceType = NamespaceType.Personal;

  @doc("Namespace prefix (e.g., '', '~', '#shared/')")
  @visibility(Lifecycle.Read)
  namespacePrefix: string;

  @doc("Character used to separate hierarchy levels (typically '/' or '.')")
  @visibility(Lifecycle.Read)
  @minLength(1)
  @maxLength(1)
  hierarchyDelimiter: string;

  @doc("Complete mailbox path including hierarchy")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  @minLength(1)
  fullPath: String512;

  @doc("32-bit value that changes when UIDs are invalidated (RFC 9051 Section 2.3.1.1)")
  @visibility(Lifecycle.Read)
  @minValue(1)
  uidValidity: int64;

  @doc("The server's next UID when message sync last applied everything below it. A cursor, like `highestModseq`: the mailbox sweep compares it with the server's answer and never writes it.")
  @visibility(Lifecycle.Read)
  @minValue(1)
  uidNext: int64;

  @doc("Highest modification sequence number (CONDSTORE, RFC 7162) as decimal digits. A modseq is an unsigned 64-bit integer that exceeds both a signed int64 column and JS Number precision, so it is stored as a string and parsed to BigInt only at the point of comparison.")
  @visibility(Lifecycle.Read)
  highestModseq: String32;

  @doc("Total message count in mailbox")
  @visibility(Lifecycle.Read)
  @minValue(0)
  messageCount: int32;

  @doc("Count of unseen messages")
  @visibility(Lifecycle.Read)
  @minValue(0)
  unseenCount: int32;

  @doc("Count of messages marked for deletion")
  @visibility(Lifecycle.Read)
  @minValue(0)
  deletedCount: int32;

  @doc("Total size of all messages in octets")
  @visibility(Lifecycle.Read)
  @minValue(0)
  totalSize: int64;

  @doc("The lowest UID that has been successfully synced (tracks downward progress)")
  @visibility(Lifecycle.Read)
  lastSyncUid: int64;

  @doc("The highest UID ever seen/synced (used to detect new messages)")
  @visibility(Lifecycle.Read)
  highWaterMarkUid: int64;

  @doc("When a sync round last read this mailbox from the server: a message sync, or a mailbox sweep that found nothing new in it")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds", "never")
  lastMessageSyncAt: int64;

  @doc("Timestamp set when a message sync drained this mailbox (no more messages to fetch). A sync is complete when this is >= lastMessageSyncAt; a later batch write moves lastMessageSyncAt past it, flipping the mailbox back to syncing.")
  @visibility(Lifecycle.Read)
  initialSyncCompletedAt?: int64;

  @doc("Reference to parent mailbox for hierarchy. Total per RFC 032 Tier 3: a root mailbox carries the named sentinel `None` rather than an empty field, so the value is never absent. Any other value is a parent mailboxId.")
  @visibility(Lifecycle.Read)
  parentMailboxId: string = "None";

  @doc("Which folder mutation is outstanding, read as a pair with `pendingPath` (docs/architecture/folder-rename-and-delete.md D1, D3). Total: a row written without one is `synced`, because a folder the server just told us about is confirmed. Four values carry six states — `pending` covers a create and a rename in flight, `failed` covers a failed rename and a failed delete — so every guard and every transition predicate names the pair, never this field alone.")
  @visibility(Lifecycle.Read)
  syncStatus: MailboxSyncStatus = MailboxSyncStatus.synced;

  @doc("The path a recorded rename is moving this folder to. Absent unless a rename is in flight or has just failed, which is what tells a create in flight from a rename in flight (D2, D3). `fullPath` stays the path the server holds throughout, so a failed rename is this field cleared rather than a subtree of paths restored. Invariant: non-null only while `syncStatus` is `pending` or `failed`.")
  @visibility(Lifecycle.Read)
  pendingPath?: String512;

  @doc("What the mail server said when it refused the last folder mutation, verbatim, so a folder in `failed` can say why. Total: the empty string whenever `syncStatus` is not `failed`, and on a failure the server gave no text for.")
  @visibility(Lifecycle.Read)
  syncFailureReason: string = "";

  @doc("Whether the mail server refused STATUS on this folder at the last mailbox sync. A folder the user can LIST but not read, such as a shared folder without read rights, is skipped by message sync while this holds, and the rest of the account keeps syncing. Total: false for a folder whose STATUS answered.")
  @visibility(Lifecycle.Read)
  statusRefused: boolean = false;

  @doc("Cursor integrity state machine for stored UIDs (epic #1281 invariant 5, issue #1272). Total per RFC 032: defaults to `normal` rather than being absent. A row written before this field existed reads back as `normal` (unset DynamoDB/Postgres attribute deserializes to the schema default).")
  @visibility(Lifecycle.Read)
  cursorState: MailboxCursorState = MailboxCursorState.normal;

  @doc("Denormalized list of IMAP SPECIAL-USE designations (RFC 6154). Populated from the same `\\Sent`, `\\Drafts`, etc. attributes the server reports during LIST. Stored on the row to avoid an N+1 join when listing mailboxes.")
  @visibility(Lifecycle.Read)
  specialUse?: MailboxSpecialUse[];

  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;
}

@doc("Mailbox attributes as defined in RFC 9051 Section 7.3.1")
@entity("mailboxAttributeEntry", "remit")
@index(
  "MailboxAttributeEntry",
  {
    pk: [MailboxAttributeEntry.mailboxAttributeId],
    sk: [],
  }
)
@index(
  "byMailboxId",
  {
    collection: "mailbox",
    index: "gsi1",
    pk: [MailboxAttributeEntry.mailboxId],
    sk: [MailboxAttributeEntry.mailboxAttributeId],
  }
)
model MailboxAttributeEntry {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  mailboxAttributeId: UUID;

  @doc("Reference to parent mailbox")
  @visibility(Lifecycle.Read)
  mailboxId: UUID;

  @doc("The attribute")
  @visibility(Lifecycle.Read)
  attributeName: MailboxAttribute;
}

@doc("Mailbox special-use attributes indicating mailbox role (RFC 6154, RFC 9051 Section 7.3.1)")
@entity("mailboxSpecialUseEntry", "remit")
@index(
  "MailboxSpecialUseEntry",
  {
    pk: [MailboxSpecialUseEntry.mailboxSpecialUseId],
    sk: [],
  }
)
@index(
  "byMailboxId",
  {
    collection: "mailbox",
    index: "gsi1",
    pk: [MailboxSpecialUseEntry.mailboxId],
    sk: [MailboxSpecialUseEntry.mailboxSpecialUseId],
  }
)
model MailboxSpecialUseEntry {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  mailboxSpecialUseId: UUID;

  @doc("Reference to parent mailbox")
  @visibility(Lifecycle.Read)
  mailboxId: UUID;

  @doc("The special-use designation")
  @visibility(Lifecycle.Read)
  specialUse: MailboxSpecialUse;
}

@doc("Defines which flags are valid for messages in this mailbox. Tracks permanent vs session-only flags.")
@entity("mailboxFlag", "remit")
@index(
  "MailboxFlag",
  {
    pk: [MailboxFlag.mailboxFlagId],
    sk: [],
  }
)
@index(
  "byMailboxId",
  {
    collection: "mailbox",
    index: "gsi1",
    pk: [MailboxFlag.mailboxId],
    sk: [MailboxFlag.mailboxFlagId],
  }
)
model MailboxFlag {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  mailboxFlagId: UUID;

  @doc("Reference to parent mailbox")
  @visibility(Lifecycle.Read)
  mailboxId: UUID;

  @doc("Flag value: system flag, common keyword, or custom keyword")
  @visibility(Lifecycle.Read)
  flagName: MessageFlagValue;

  @doc("True if flag persists across sessions (PERMANENTFLAGS)")
  @visibility(Lifecycle.Read)
  isPermanent: boolean;
}

// ============================================
// API Input Models
// ============================================

@doc("Input for creating a new mailbox")
model CreateMailboxInput is Create<Mailbox>;

@doc("Input for updating a mailbox. Rename (IMAP sync) is triggered only when `fullPath` is provided. The `muted` flag and the `displayNameOverride` override can be updated independently without triggering IMAP machinery; pass `null` to clear either. The canonical role a folder fills is appointed separately — see FolderRoleOperations.appointFolderRole (RFC 032 exclusive-folder-appointment).")
model RenameMailboxInput {
  @doc("New full path (triggers IMAP rename when present)")
  fullPath?: String512;

  @doc("Mute flag. Pass a MutedFlag object to mute; pass `null` to clear the mute.")
  muted?: MutedFlag | null;

  @doc("Sidebar display-name override. Pass a string to set; pass `null` to clear (UI falls back to the canonical/derived label). Typed as an inline nullable string with `@maxLength(256)` rather than `String256 | null`: a named scalar union renders as allOf + nullable with no sibling type, which openapi-backend's AJV rejects for a `null` value (the `$ref` re-imposes the string type), 400ing the clear path. An inline string attaches `type:string`, AJV compiles, and `null` stays valid at the wire while the 256-length cap is preserved.")
  @maxLength(256)
  displayNameOverride?: string | null;
}

// ============================================
// API Response Models
// ============================================

@doc("Mailbox item returned by list/get operations. The mute flag and the display-name override are sourced from per-mailbox AccountSetting rows (RFC 032), not the Mailbox entity, but are surfaced here so the response shape is unchanged. The canonical role a folder fills is not per-mailbox state — see AccountResponse.folderAppointments (RFC 032 exclusive-folder-appointment).")
model MailboxResponse {
  ...PickProperties<
    Mailbox,
    | "mailboxId"
    | "accountId"
    | "fullPath"
    | "namespaceType"
    | "namespacePrefix"
    | "hierarchyDelimiter"
    | "messageCount"
    | "unseenCount"
    | "deletedCount"
    | "specialUse"
    | "lastSyncUid"
    | "highWaterMarkUid"
    | "lastMessageSyncAt"
    | "syncStatus"
    | "pendingPath"
    | "syncFailureReason"
    | "statusRefused"
    | "createdAt"
    | "updatedAt"
  >;

  @doc("Mailbox-level mute flag. When set, this mailbox is hidden from unified/brief views (sync is unaffected). Sourced from a per-mailbox AccountSetting row (RFC 032).")
  muted?: MutedFlag;

  @doc("User-chosen sidebar label for this mailbox. Optional; when absent the UI uses the canonical/derived folder label. Sourced from a per-mailbox AccountSetting row (RFC 032).")
  displayNameOverride?: String256;
}

@doc("A page of an account's mailboxes.")
model MailboxListResponse is ResultList<MailboxResponse>;
