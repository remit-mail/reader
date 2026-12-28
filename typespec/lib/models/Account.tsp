import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";
import "@kattebak/typespec-drizzle-orm-generator";
import "@typespec/http";

import "../enums/AccountAuthType.tsp";
import "../enums/AccountService.tsp";
import "../enums/AccountSignInState.tsp";
import "../enums/OutsideClassification.tsp";
import "../enums/OutsideClassificationAnswer.tsp";
import "../enums/ConnectionState.tsp";
import "../enums/AccountConfigState.tsp";
import "../enums/SyncPhase.tsp";
import "../scalars/string.tsp";
import "./Address.tsp";
import "./ConfigImport.tsp";
import "./FolderAppointment.tsp";

using Kattebak.Rust;
using TypeSpec.Http;

namespace RemitImap;

@doc("Configuration container for user accounts. Groups multiple IMAP accounts under a single user.")
@entity("accountConfig", "remit")
@index(
  "AccountConfig",
  {
    pk: [AccountConfig.accountConfigId],
    sk: [],
  }
)
@index(
  "byUserId",
  {
    index: "gsi0",
    pk: [AccountConfig.userId],
    sk: [AccountConfig.accountConfigId],
  }
)
@index(
  "byAccountConfigId",
  {
    collection: "accountConfig",
    index: "gsi1",
    pk: [AccountConfig.accountConfigId],
    sk: [],
  }
)
@index(
  "allAccountConfigs",
  {
    index: "gsi2",
    pk: [],
    sk: [AccountConfig.accountConfigId],
  }
)
model AccountConfig {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Reference to owning user (typically stored externally)")
  @visibility(Lifecycle.Read)
  userId: UUID;

  @doc("Display name for this configuration")
  @visibility(Lifecycle.Read)
  name?: string;

  @doc("Lifecycle state of this account configuration")
  @visibility(Lifecycle.Read)
  state: AccountConfigState = AccountConfigState.Active;

  @doc("Timestamp when deletion was requested (tombstone)")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  deletedAt?: int64;

  @doc("Timestamp when cascading cleanup started (idempotency fence)")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  cascadeStartedAt?: int64;

  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;
}

@doc("Represents an IMAP user account. Contains authentication credentials, server connection details, and account metadata.")
@entity("account", "remit")
@index(
  "Account",
  {
    pk: [Account.accountId],
    sk: [],
  }
)
@index(
  "byAccountConfigId",
  {
    collection: "accountConfig",
    index: "gsi1",
    pk: [Account.accountConfigId],
    sk: [Account.accountId],
  }
)
@index(
  "byAccountId",
  {
    collection: "account",
    index: "gsi0",
    pk: [Account.accountId],
    sk: [],
  }
)
@index(
  "allAccounts",
  {
    index: "gsi2",
    pk: [],
    sk: [Account.accountId],
  }
)
// Two sign-ins at once make one row: the second insert is refused.
@Drizzle.indexDef(
  "account_by_provider_account",
  [Account.accountConfigId, Account.provider, Account.providerAccountId],
  true,
  "provider_account_id <> '' AND deleted_at IS NULL"
)
model Account {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  accountId: UUID;

  @doc("Reference to parent account configuration")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Login username")
  @visibility(Lifecycle.Read)
  @minLength(1)
  username: string;

  @doc("Primary email address")
  @visibility(Lifecycle.Read)
  email: string;

  @doc("Authentication mechanism used by this account")
  @visibility(Lifecycle.Read)
  authType: AccountAuthType = AccountAuthType.Password;

  @doc("Key of the provider this account signed in with. Empty when it never did.")
  @visibility(Lifecycle.Read)
  provider: String64 = "";

  @doc("The provider's own id of the person's account, which stays the same when the address changes. Empty for an account that never signed in.")
  @visibility(Lifecycle.Read)
  providerAccountId: String256 = "";

  @doc("Services this account syncs. Never empty. A password account holds `Mail` alone, unless it also signed in with a provider for its calendar. Every account written before this field existed holds `#[AccountService.Mail]`.")
  @visibility(Lifecycle.Read)
  syncedServices: AccountService[];

  @doc("OAuth scopes the provider confirmed on the last consent, as full scope URIs. Empty on an account that never signed in with a provider. An account that signs in with a provider can only select a service these scopes cover; one that lacks it goes back through POST /accounts/oauth/{provider}/start carrying that service.")
  @visibility(Lifecycle.Read)
  grantedScopes: string[] = #[];

  @doc("Hashed password for authentication (password accounts only)")
  @visibility(Lifecycle.Read)
  @secret
  passwordHash?: string;

  @doc("Encrypted OAuth refresh token (only on an account that signed in with a provider) — same SerializedEncryptedPayload JSON format as passwordHash")
  @visibility(Lifecycle.Read)
  @secret
  oauthRefreshTokenHash?: string;

  @doc("When the person last signed in with the provider, in epoch milliseconds. A refresh token that the provider replaces keeps it, so it tells two sign-ins apart.")
  @visibility(Lifecycle.Read)
  oauthTokenUpdatedAt?: int64;

  // ============================================
  // IMAP Server Connection Settings
  // ============================================

  @doc("IMAP server hostname or IP address. Empty on an account that has only a calendar, at a provider without mail servers.")
  @visibility(Lifecycle.Read)
  imapHost: string;

  @doc("IMAP server port (typically 993 for TLS, 143 for STARTTLS)")
  @visibility(Lifecycle.Read)
  @minValue(1)
  @maxValue(65535)
  imapPort: int32;

  @doc("Whether to use TLS/SSL encryption (true for port 993)")
  @visibility(Lifecycle.Read)
  imapTls: boolean;

  @doc("Switch to encryption with STARTTLS before signing in. The account can't sign in when the server doesn't offer it. Ignored with `imapTls`. Typically for port 143.")
  @visibility(Lifecycle.Read)
  imapStartTls: boolean;

  // ============================================
  // SMTP Server Connection Settings
  // ============================================
  //
  // RFC 032 Tier 2: SMTP config is total. `smtpEnabled` is the explicit marker
  // for whether this account can send — it removes the old "disabled vs not
  // configured yet" ambiguity that was inferred from `smtpHost` being absent.
  // The config fields below always carry a concrete value (the defaults are the
  // unconfigured behaviour); `smtpPasswordHash` stays optional as a credential.

  @doc("Whether this account is configured to send mail over SMTP. The explicit marker for sending capability — never inferred from config-field presence.")
  @visibility(Lifecycle.Read)
  smtpEnabled: boolean = false;

  @doc("SMTP server hostname or IP address for sending mail")
  @visibility(Lifecycle.Read)
  smtpHost: string = "";

  @doc("SMTP server port (typically 587 for STARTTLS, 465 for TLS)")
  @visibility(Lifecycle.Read)
  @minValue(1)
  @maxValue(65535)
  smtpPort: int32 = 587;

  @doc("Whether to use TLS/SSL encryption for SMTP")
  @visibility(Lifecycle.Read)
  smtpTls: boolean = false;

  @doc("Switch to encryption with STARTTLS before signing in to send mail. The account can't sign in when the server doesn't offer it. Ignored with `smtpTls`.")
  @visibility(Lifecycle.Read)
  smtpStartTls: boolean = true;

  @doc("SMTP login username (may differ from IMAP username); empty when sending uses the IMAP username")
  @visibility(Lifecycle.Read)
  smtpUsername: string = "";

  @doc("Hashed password for SMTP authentication (may differ from IMAP)")
  @visibility(Lifecycle.Read)
  @secret
  smtpPasswordHash?: string;

  // ============================================
  // Connection State
  // ============================================

  @doc("Whether the account is active and can login")
  @visibility(Lifecycle.Read)
  isActive: boolean;

  @doc("Current connection state")
  @visibility(Lifecycle.Read)
  connectionState: ConnectionState;

  @doc("Timestamp of last successful connection")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  lastConnectedAt?: int64;

  @doc("Timestamp of last synchronization attempt")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  lastSyncAt?: int64;

  @doc("Error message from last failed connection attempt")
  @visibility(Lifecycle.Read)
  lastError?: string;

  // ============================================
  // Sync Progress
  // ============================================

  @doc("Current phase of the initial account sync lifecycle")
  @visibility(Lifecycle.Read)
  syncPhase?: SyncPhase;

  @doc("Mailbox discovery event timestamp in Unix milliseconds for the current sync round")
  @visibility(Lifecycle.Read)
  syncRequestedAt?: int64;

  @doc("Total number of mailboxes discovered during sync")
  @visibility(Lifecycle.Read)
  @minValue(0)
  mailboxCountTotal?: int32;

  @doc("Number of mailboxes whose initial message sync has completed")
  @visibility(Lifecycle.Read)
  @minValue(0)
  mailboxCountSynced?: int32;

  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;

  @doc("Timestamp when account was marked for deletion (tombstone)")
  @visibility(Lifecycle.Read)
  deletedAt?: int64;
}

// ============================================
// API Response Models
// ============================================

@doc("From which day on an account syncs its mail: the first moment of that day with the offset of the person's time zone, such as `2025-12-28T00:00:00+01:00`. Empty for all mail.")
@pattern("^(\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])T([01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(Z|[+-]([01]\\d|2[0-3]):[0-5]\\d))?$")
scalar SyncFrom extends string;

@doc("Sync trigger response")
model SyncTriggerResponse {
  @doc("Whether sync was triggered successfully")
  triggered: boolean;

  @doc("Message about sync status")
  message: string;

  @doc("Timestamp of the enqueued mailbox discovery event in Unix milliseconds")
  @unixTime("milliseconds")
  requestedAt: int64;
}

@doc("Per-mailbox progress entry in the sync-status response")
model MailboxSyncProgress {
  @doc("Mailbox identifier")
  mailboxId: UUID;

  @doc("Full IMAP path (e.g. INBOX, Sent)")
  fullPath: string;

  @doc("Sync phase for this mailbox: pending (never synced), syncing (in-progress), or complete")
  phase: string;

  @doc("Total messages in mailbox (refreshed each batch)")
  messagesTotal: int32;

  @doc("Stored unread count before adjusting for pending read marks")
  unseenCount?: int32;

  @doc("Approximate number of messages synced. Computed as highWaterMarkUid − lastSyncUid (UID-range approximation; UIDs are sparse so this may undercount). Clamped to messagesTotal.")
  messagesSynced: int32;

  @doc("The highest UID ever seen in this mailbox. An arrival is a UID above the highest one seen; a total is not, because one message in and one out nets to zero. A mailbox that has never synced carries the sentinel 0 rather than an absent field.")
  highWaterMarkUid: int64;

  @doc("Timestamp of the last successful message sync for this mailbox")
  @unixTime("milliseconds")
  lastSyncedAt?: int64;
}

@doc("Aggregate sync-status response for an account")
model AccountSyncStatusResponse {
  @doc("Account identifier")
  accountId: UUID;

  @doc("Current sync phase for the account")
  syncPhase?: SyncPhase;

  @doc("Total number of mailboxes discovered")
  mailboxCountTotal?: int32;

  @doc("Number of mailboxes whose initial message sync has completed")
  mailboxCountSynced?: int32;

  @doc("When mailbox discovery most recently succeeded, in Unix milliseconds")
  @unixTime("milliseconds")
  lastSyncAt?: int64;

  @doc("Mailbox discovery event timestamp in Unix milliseconds for the current sync round. A client can compare it with requestedAt from the trigger response to identify that round or a later one.")
  @unixTime("milliseconds")
  syncRequestedAt?: int64;

  @doc("When a change was last undone, in Unix milliseconds. For a read, unread or star change: the mail server refused it, or it didn't reach the server in time. For a move or delete: the server refused it, or another program had taken the message and the search for it has ended. It also moves when a sync misses a message that another program took, and the search for it has ended. The message is then in the folder where it was found, gone, or still in its old folder, marked as not moved or not deleted if you had moved or deleted it. By then the message and the unread count of its folder are right again. So when this time differs from the one you saw before, read again what you show of them. A change that the mail server takes doesn't move it, except in rare cases after a fault. Absent until the first time.")
  @unixTime("milliseconds")
  lastChangeUndoneAt?: int64;

  @doc("Per-mailbox sync progress")
  mailboxes: MailboxSyncProgress[];
}

@doc("A provider a person can sign in with on this instance.")
model SignInProvider {
  @doc("Goes into the route, for example `google`.")
  key: String64;

  @doc("Goes on the button, for example `Google`.")
  name: String64;

  @doc("What the operator's client offers.")
  services: AccountService[];

  look: ProviderLook;

  @doc("The IMAP servers of the provider. An account on one of them can add this sign-in.")
  imapHosts: string[];
}

@doc("How a provider looks to a person who is about to sign in.")
model ProviderLook {
  @doc("An SVG, to show as an image.")
  logo: string;

  @doc("What the provider brings, for example `Gmail and Google Calendar.`")
  description: string;

  @doc("What a person meets at the provider, in order.")
  pages: string[];

  @doc("What a person can do when `oauthError` is `mail_login_failed`.")
  mailHelp?: string;

  @doc("Where a person takes Remit off the provider's list. Absent when it has no such page.")
  connectedAppsUrl?: url;
}

@doc("The sign-in an account holds with a provider.")
model AccountSignIn {
  @doc("The provider's key, as `SignInProvider.key`.")
  provider: String64;

  @doc("The provider's name, to show.")
  name: String64;

  state: AccountSignInState;

  @doc("The services the person gave at the last sign-in.")
  grantedServices: AccountService[];

  outsideClassification: OutsideClassification;
}

@doc("Account configuration response")
model AccountConfigResponse is PickProperties<
  AccountConfig,
  | "accountConfigId"
  | "userId"
  | "name"
  | "state"
  | "deletedAt"
  | "cascadeStartedAt"
  | "createdAt"
  | "updatedAt"
>;

@doc("Account response (excluding sensitive fields). Display name, mute flag, and signatures are sourced from per-account AccountSetting rows (RFC 032), not the Account entity, but are surfaced here so the response shape is unchanged.")
model AccountResponse {
  ...PickProperties<
    Account,
    | "accountId"
    | "accountConfigId"
    | "username"
    | "email"
    | "authType"
    | "syncedServices"
    | "grantedScopes"
    | "imapHost"
    | "imapPort"
    | "imapTls"
    | "imapStartTls"
    | "smtpEnabled"
    | "smtpHost"
    | "smtpPort"
    | "smtpTls"
    | "smtpStartTls"
    | "smtpUsername"
    | "isActive"
    | "connectionState"
    | "lastConnectedAt"
    | "lastSyncAt"
    | "lastError"
    | "syncPhase"
    | "mailboxCountTotal"
    | "mailboxCountSynced"
    | "createdAt"
    | "updatedAt"
  >;

  @doc("User-chosen display name for this account. Optional; when absent the UI derives a label from the email address. Sourced from a per-account AccountSetting row (RFC 032).")
  displayName?: string;

  @doc("Account-level mute flag. When set, all mailboxes of this account are hidden from unified/brief views (sync is unaffected). Sourced from a per-account AccountSetting row (RFC 032).")
  muted?: MutedFlag;

  @doc("Plain text email signature for this account")
  signaturePlainText?: string;

  @doc("HTML email signature for this account")
  signatureHtml?: string;

  @doc("BCP 47 language tags this account writes mail in, most-used first (issue #686). The first entry is what a new message opens on; the whole list is the candidate set language detection chooses inside. Absent when the user has not configured one, and the client falls back to the browser's own languages. Sourced from a per-account AccountSetting row (RFC 032).")
  composeLanguages?: string[];

  @doc("Per-account appointment of each canonical role (Inbox, Drafts, Sent, Archive, Junk, Trash, All, Flagged) to at most one mailbox (RFC 032 exclusive-folder-appointment, issue #976). Always carries one entry per CanonicalMailboxRole member; an entry's `mailboxId` is a persisted user choice when set, or a server-proposed detection result when the user hasn't appointed that role yet. Write with PUT /accounts/{accountId}/folder-roles/{role}.")
  folderAppointments: FolderAppointment[];

  @doc("From which day on this account syncs its mail, by the time the mail server received it: the first moment of that day with the offset of the person's time zone, such as `2025-12-28T00:00:00+01:00`. Empty for all mail. The day is the date as written here. With a day, the unread number of a folder counts the mail in Remit, and its total stays that of the mail server. Always there, but an older server answers without it, so a newer client doesn't count on it.")
  syncFrom?: SyncFrom;

  @doc("The sign-in with a provider. Absent when the account never signed in with one.")
  signIn?: AccountSignIn;
}

@doc("Address response for address book entries")
model AddressResponse is PickProperties<
  Address,
  | "addressId"
  | "accountConfigId"
  | "displayName"
  | "localPart"
  | "domain"
  | "normalizedEmail"
  | "flags"
  | "inboundCount"
  | "outboundCount"
  | "replyCount"
  | "lastInboundAt"
  | "lastReplyAt"
  | "createdAt"
  | "updatedAt"
>;

@doc("Full configuration description including accounts")
model ConfigDescriptionResponse {
  @doc("The account configuration")
  accountConfig: AccountConfigResponse;

  @doc("Associated email accounts")
  @pageItems
  accounts: AccountResponse[];

  @doc("The providers a person can sign in with over `/accounts/oauth/{provider}/start`. A provider without a client that works is not in it.")
  signInProviders: SignInProvider[];

  @doc("The commit the serving build was made from, or `dev` for a build made outside CI and git")
  buildCommit: string;

  @doc("Absent unless a configuration import is still waiting on folders IMAP has not produced yet (#1021). Nothing polls a separate route for it.")
  pendingImport?: PendingConfigImport;
}

@doc("A configuration export: one versioned document carrying every user decision this instance holds, and no credential.")
model ConfigExportResponse {
  @doc("Schema version of the document below")
  schemaVersion: int32;

  @doc("The config document. Opaque here; the JSON Schema for `schemaVersion` is its contract.")
  document: Record<unknown>;
}

// ============================================
// Account Management Input Models
// ============================================

@doc("Input for creating a new email account")
model CreateAccountInput {
  @doc("Primary email address for this account")
  @minLength(1)
  email: string;

  @doc("Display name (optional)")
  displayName?: string;

  @doc("IMAP login username (defaults to email if not provided)")
  username?: string;

  @doc("How the mail of the account signs in. Defaults to `password`, and anything else is refused (400): an account that signs in with a provider is made by signing in, in the app.")
  authType?: AccountAuthType;

  @doc("What the account is for. Defaults to `Mail`, and an account with a password takes nothing else. Refused when empty.")
  syncedServices?: AccountService[];

  @doc("The password of the account, or an app password from the provider. Needed for an account with a password. It is saved encrypted.")
  @secret
  password?: string;

  @doc("IMAP server hostname")
  @minLength(1)
  imapHost: string;

  @doc("IMAP server port")
  @minValue(1)
  @maxValue(65535)
  imapPort: int32;

  @doc("Use TLS encryption")
  imapTls: boolean;

  @doc("Switch to encryption with STARTTLS before signing in. The account can't sign in when the server doesn't offer it. Ignored with `imapTls`.")
  imapStartTls: boolean;

  @doc("Whether you can send mail from this account. Left out, you can when an SMTP host is given.")
  smtpEnabled?: boolean;

  @doc("SMTP server hostname (optional)")
  smtpHost?: string;

  @doc("SMTP server port")
  @minValue(1)
  @maxValue(65535)
  smtpPort?: int32;

  @doc("Use TLS encryption for SMTP")
  smtpTls?: boolean;

  @doc("Switch to encryption with STARTTLS before signing in to send mail. The account can't sign in when the server doesn't offer it. Ignored with `smtpTls`.")
  smtpStartTls?: boolean;

  @doc("SMTP username if different from IMAP")
  smtpUsername?: string;

  @doc("SMTP password if different from IMAP")
  @secret
  smtpPassword?: string;

  @doc("Sync only the mail that the mail server received from this day on: the first moment of the day with the offset of the person's time zone, such as `2025-12-28T00:00:00+01:00`. Empty is all mail, and so is leaving it out. Older mail stays on the mail server.")
  syncFrom?: SyncFrom;
}

@doc("Input for updating an existing account")
model UpdateAccountInput {
  @doc("Display name")
  displayName?: string;

  @doc("Account password. Needed when it changes, and with another mail server: another host, port or TLS setting. Needed too when an update removes a separate login for sending that has its own saved password, see `smtpUsername`. Refused with 400 `account_password_required` without it, and then nothing is saved. A new SMTP server uses it too, unless `smtpPassword` is given or `smtpUsername` is another login. Saving it for an account that waits for its password starts a sync and sends the mail that waited. That account needs `smtpPassword` with it when `smtpUsername` is another login and no SMTP password is saved.")
  @secret
  password?: string;

  @doc("IMAP server hostname. Another server needs `password` with it. Refused with 400 on an account that signs in with a provider.")
  imapHost?: string;

  @doc("IMAP server port")
  @minValue(1)
  @maxValue(65535)
  imapPort?: int32;

  @doc("Use TLS encryption")
  imapTls?: boolean;

  @doc("Switch to encryption with STARTTLS before signing in. The account can't sign in when the server doesn't offer it. Ignored with `imapTls`.")
  imapStartTls?: boolean;

  @doc("Whether you can send mail from this account. Left out, you can when an SMTP host is given or saved.")
  smtpEnabled?: boolean;

  @doc("SMTP server hostname. Another server needs its password with it: `smtpPassword`, or `password` when `smtpUsername` is no other login. Refused with 400 on an account that signs in with a provider.")
  smtpHost?: string;

  @doc("SMTP server port")
  @minValue(1)
  @maxValue(65535)
  smtpPort?: int32;

  @doc("Use TLS encryption for SMTP")
  smtpTls?: boolean;

  @doc("Switch to encryption with STARTTLS before signing in to send mail. The account can't sign in when the server doesn't offer it. Ignored with `smtpTls`.")
  smtpStartTls?: boolean;

  @doc("SMTP username, if it is another login than the account has. An empty one, or the username of the account, removes the separate login, and sending uses the login and password of the account. When an SMTP password is saved, another login needs `smtpPassword` with it, and removing the separate login needs `password`, or `smtpPassword`. That replaces the saved SMTP password. An account that signs in with a provider, or that has no SMTP server, needs no password for it.")
  smtpUsername?: string;

  @doc("SMTP password, if it is another one than the account password. Needed when it changes. When `password` is not given, it is needed too with another SMTP server, and when the separate login in `smtpUsername` is removed while an SMTP password is saved. Another login there needs it as well, see `smtpUsername`.")
  @secret
  smtpPassword?: string;

  @doc("Enable/disable account")
  isActive?: boolean;

  @doc("What the account is for: mail, a calendar or both. This replaces what it was. Refused when empty, for anything but `Mail` on an account that never signed in with a provider, and for a service that you gave no permission for at the provider. Signing in again in the app can add that one. Without `Mail`, Remit stops fetching mail and lets go of its own copy of it, a part at a time. Everything stays on the mail server, and a change that still waits is sent there first. With `Mail` again, Remit reads the mail again. Remit keeps its copy, hidden, when it can't reach the mailbox: that is while `connectionState` isn't `authenticated` or `lastError` is set.")
  syncedServices?: AccountService[];

  @doc("Sync only the mail that the mail server received from this day on: the first moment of the day with the offset of the person's time zone, such as `2025-12-28T00:00:00+01:00`. Empty is all mail. Remit then stops fetching older mail, also while it still reads the account for the first time, and lets go of its own copy of it. Older mail stays on the mail server, and an earlier day or all mail fetches it.")
  syncFrom?: SyncFrom;

  @doc("Plain text email signature")
  signaturePlainText?: string;

  @doc("HTML email signature")
  signatureHtml?: string;

  @doc("The languages you write mail in from this account, the most used first, as BCP 47 tags such as `en` or `pt-BR`. This replaces the whole list, and an empty list clears it.")
  composeLanguages?: string[];

  @doc("Mute the account, so its mail stays out of the lists of all accounts together. Its mail is still fetched. Takes a `value` of true or false, and in `setAt` the time you set it, in milliseconds since 1970. `null` ends it.")
  muted?: MutedFlag | null;

  @doc("Whether mail of this account may go to the classification service at `outsideClassificationBaseUrl`. Only for an account whose `signIn.outsideClassification` isn't `NotNeeded`, and refused with 400 on any other. Only a person can give this answer, in the app: a program with a token and an assistant can't.")
  outsideClassification?: OutsideClassificationAnswer;

  @doc("The address of the service that the person saw in the question, as `classification.baseUrl` of the user settings. Goes with `outsideClassification`. Refused with 400 `classification_service_changed` when another service is set by now, and then nothing is saved.")
  outsideClassificationBaseUrl?: string;
}

// TODO(#471): OAuth accounts will omit password here; the worker will fetch the
//             access token from the refresh token stored in oauthRefreshTokenHash.
@doc("Input for testing connection without saving")
model TestConnectionInput {
  @doc("Account ID (optional, used to retrieve stored password if password is empty)")
  accountId?: UUID;

  @doc("IMAP login username")
  @minLength(1)
  username: string;

  @doc("Account password (optional if accountId provided - uses stored password)")
  @secret
  password?: string;

  @doc("IMAP server hostname")
  @minLength(1)
  imapHost: string;

  @doc("IMAP server port")
  @minValue(1)
  @maxValue(65535)
  imapPort: int32;

  @doc("Use TLS encryption")
  imapTls: boolean;

  @doc("Switch to encryption with STARTTLS before signing in. The account can't sign in when the server doesn't offer it. Ignored with `imapTls`.")
  imapStartTls: boolean;

  @doc("SMTP server hostname (optional)")
  smtpHost?: string;

  @doc("SMTP server port")
  @minValue(1)
  @maxValue(65535)
  smtpPort?: int32;

  @doc("Use TLS encryption for SMTP")
  smtpTls?: boolean;

  @doc("Switch to encryption with STARTTLS before signing in to send mail. The account can't sign in when the server doesn't offer it. Ignored with `smtpTls`.")
  smtpStartTls?: boolean;

  @doc("SMTP username (defaults to IMAP username)")
  smtpUsername?: string;

  @doc("SMTP password (defaults to IMAP password)")
  @secret
  smtpPassword?: string;
}

@doc("Connection test result")
model TestConnectionResponse {
  @doc("Whether IMAP connection succeeded")
  @failsWhen(false)
  imapSuccess: boolean;

  @doc("IMAP error message if failed")
  imapError?: string;

  @doc("Whether SMTP connection succeeded (absent if not tested)")
  @failsWhen(false)
  smtpSuccess?: boolean;

  @doc("SMTP error message if failed")
  smtpError?: string;
}

@doc("Input for DELETE /me — requires the caller to confirm their email address")
model DeleteMeInput {
  @doc("Must match the caller's Cognito email claim (case-insensitive)")
  confirmEmail: string;
}

@doc("Response for DELETE /me (account erasure request)")
model DeleteAccountConfigResponse {
  @statusCode statusCode: 202;

  @doc("Human-readable confirmation message")
  message: string;
}

@doc("Delete account response (tombstone)")
model DeleteAccountResponse {
  @doc("Account ID that was marked for deletion")
  accountId: UUID;

  @doc("Timestamp when deletion was requested")
  @unixTime("milliseconds")
  deletedAt: int64;

  @doc("Message indicating async cleanup will follow")
  message: string;
}
