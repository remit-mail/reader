import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";

import "../enums/SyncWarningStage.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("""
  A message that failed to sync and was not set aside (issue #1400).
  
  A warning never filters a uid out of a round or moves a cursor. Each failure
  raises `attempts` on one row, and the row is deleted when the message later
  syncs. Whether a row is retrying or has given up is derived from `stage` and
  `attempts`, never stored.
  
  An account sync asks once more for a text that stayed missing, and a copy of all
  mail asks for each text that is missing. Both start the row over before they ask,
  at zero `attempts` and a new `createdAt`, unless it is still being retried. A row
  that began long after its mail came in, and has a failed round, tells the account
  sync that it asked.
  """)
@entity("syncWarning", "remit")
@doc("Get one warning by identity. `syncWarningId` is derived from (accountId, mailboxId, uidValidity, uid, stage), so a repeated failure raises `attempts` on the same row.")
@index(
  "SyncWarning",
  {
    pk: [SyncWarning.syncWarningId],
    sk: [],
  }
)
@doc("Every warning for one user, newest first.")
@index(
  "byAccountConfigId",
  {
    index: "gsi1",
    pk: [SyncWarning.accountConfigId],
    sk: [SyncWarning.createdAt],
  }
)
@doc("Every warning in one mailbox — the set a sync round settles, and the rows a mailbox deletion takes.")
@index(
  "byMailboxId",
  {
    index: "gsi2",
    pk: [SyncWarning.mailboxId],
    sk: [],
  }
)
model SyncWarning {
  @doc("Deterministic v5 identity derived from accountId, mailboxId, uidValidity, uid and stage.")
  @visibility(Lifecycle.Read)
  syncWarningId: UUID;

  @doc("Owning account configuration — the user.")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Mail account the message arrived on.")
  @visibility(Lifecycle.Read)
  accountId: UUID;

  @doc("Mailbox the message arrived in.")
  @visibility(Lifecycle.Read)
  mailboxId: UUID;

  @doc("UIDVALIDITY of the mailbox when the message failed. Only uidValidity + uid names a message forever (RFC 9051 2.3.1.1).")
  @visibility(Lifecycle.Read)
  uidValidity: int64;

  @doc("The IMAP uid that failed.")
  @visibility(Lifecycle.Read)
  uid: int64;

  @doc("The sync step the message failed at.")
  @visibility(Lifecycle.Read)
  stage: SyncWarningStage;

  @doc("Rounds that failed on this message since its row began. Zero when its text was asked for again and no round has failed yet.")
  @visibility(Lifecycle.Read)
  attempts: int32;

  @doc("Epoch millis of the first failure, or of the moment the text was asked for again.")
  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;
}

@doc("One sync warning as the settings surface sees it.")
model SyncWarningResponse {
  ...SyncWarning;
}
