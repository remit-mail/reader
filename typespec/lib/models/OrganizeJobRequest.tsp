import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";
import "@typespec/http";

import "../enums/FilterMatchOperator.tsp";
import "../enums/OrganizeJobState.tsp";
import "../scalars/string.tsp";
import "./Filter.tsp";

using Kattebak.Rust;
using TypeSpec.Http;

namespace RemitImap;

@doc("""
  The predicate + action for a one-time "all like these" back-apply (RFC 034
  recap, #1278). A distinct model, deliberately NOT a Filter: it carries no
  `scope`, `expiresAt`, or `name`, so it structurally cannot create a standing
  rule.
  """)
model OrganizeInput {
  @doc("Which mail this is about, from a preview of the same input. To preview the next page, send the `nextPosition` of the page before. To change exactly the mail that was counted, start the job with the `startPosition` of the first page: mail that arrived after the count is left alone. Without it, it is about the mail that is there now. It does not go with a `filterId`.")
  startPosition?: string;

  @doc("Run this saved filter over the mail that is in the inbox now. The clauses, the label and the folder are then those of the filter, and the ones you send are ignored. A message that another active filter moves first is not moved.")
  filterId?: UUID;

  @doc("Whether a mail has to match all of `literalClauses` (`And`) or one of them (`Or`)")
  matchOperator: FilterMatchOperator = FilterMatchOperator.And;

  @doc("What a mail has to match: a list with a `field` and a `value` each. The `field` is `From`, `Subject`, `ListId` for a mailing list, or `FromDomain` for the domain of the sender. `HasWords` is refused (400).")
  literalClauses: FilterClause[] = #[];

  @doc("The label to put on every message that matches. `\\Seen` marks them as read instead. `None` puts on none.")
  actionLabelId: string = "None";

  @doc("The folder to move every message that matches to. `\\Trash` is the Trash folder of the account. `None` moves nothing.")
  actionMailboxId: string = "None";
}

@doc("""
  An async "all like these" back-apply job (RFC 034 recap, #1278). Modeled on
  AccountExportRequest: a Pending row the account-fanout worker picks up, drives
  to Running, then to Complete/Failed, self-reaping via the table-wide `ttl`.
  
  The predicate + action are snapshotted onto the row (the same fields as
  OrganizeInput) so the worker runs exactly what was requested. This job never
  writes a Filter row — it is a single batch pass, nothing
  standing to persist.
  """)
@entity("organizeJobRequest", "remit")
@index(
  "OrganizeJobRequest",
  {
    pk: [OrganizeJobRequest.organizeJobId],
    sk: [],
  }
)
@index(
  "byAccountConfigId",
  {
    index: "gsi0",
    pk: [OrganizeJobRequest.accountConfigId],
    sk: [OrganizeJobRequest.createdAt],
  }
)
model OrganizeJobRequest {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  organizeJobId: UUID;

  @doc("Owning account config")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Cognito user id of the requesting user")
  @visibility(Lifecycle.Read)
  userId: string;

  @doc("Current lifecycle state of the job")
  @visibility(Lifecycle.Read)
  state: OrganizeJobState = OrganizeJobState.Pending;

  @doc("The standing filter this job back-applies, or the `\"None\"` sentinel for an \"all like these\" pass. A sentinel, not an optional field, so the persisted entity has no optional attributes (RFC 032).")
  @visibility(Lifecycle.Read)
  filterId: string = "None";

  @doc("Snapshot of how literalClauses combine")
  @visibility(Lifecycle.Read)
  matchOperator: FilterMatchOperator = FilterMatchOperator.And;

  @doc("Snapshot of the literal predicate clauses")
  @visibility(Lifecycle.Read)
  literalClauses: FilterClause[] = #[];

  @doc("Snapshot of the rule. A version 0 row predates rules and its literalClauses are the truth.")
  @visibility(Lifecycle.Read)
  rule: FilterRule = #{ version: 0 };

  @doc("Snapshot of the additive label action, `\"\\Seen\"` to mark as read, or `\"None\"`")
  @visibility(Lifecycle.Read)
  actionLabelId: string = "None";

  @doc("Snapshot of the exclusive move action, or `\"None\"`")
  @visibility(Lifecycle.Read)
  actionMailboxId: string = "None";

  @doc("Snapshot of the one folder the pass runs over, or `\"None\"` for every folder. With a folder, a rule with no tests matches every message in it.")
  @visibility(Lifecycle.Read)
  sourceMailboxId: string = "None";

  @doc("Snapshot of the lower bound of the message date facet, inclusive: an ISO 8601 date-time with zone offset, or `\"None\"` for no lower bound.")
  @visibility(Lifecycle.Read)
  sentAfter: string = "None";

  @doc("Snapshot of the upper bound of the message date facet, exclusive: an ISO 8601 date-time with zone offset, or `\"None\"` for no upper bound.")
  @visibility(Lifecycle.Read)
  sentBefore: string = "None";

  @doc("Number of messages matched so far")
  @visibility(Lifecycle.Read)
  matchedCount: int32 = 0;

  @doc("Number of matches the action was successfully applied to")
  @visibility(Lifecycle.Read)
  appliedCount: int32 = 0;

  @doc("Which mail the job is about, as the preview gave it: the account, the moment of the count and where to start. Empty for a job over one source folder or of a saved filter.")
  @visibility(Lifecycle.Read)
  startPosition: string = "";

  @doc("Where the page that runs or waits now starts, or empty for the first page and once the job has ended.")
  @visibility(Lifecycle.Read)
  nextPosition: string = "";

  @doc("Always 0. A job goes on to the end of its selection.")
  @visibility(Lifecycle.Read)
  remainingCount: int32 = 0;

  @doc("Number of matches whose action apply failed")
  @visibility(Lifecycle.Read)
  failedCount: int32 = 0;

  @doc("Human-readable error message; empty unless state is Failed")
  @visibility(Lifecycle.Read)
  errorMessage: string = "";

  @doc("Epoch seconds after which the job row is reclaimed by the table-wide DynamoDB TTL (RFC 034 Decision 1) — the reserved `ttl` attribute. Set at creation to a fixed future time; the job runs once and needs no standing lifetime.")
  @visibility(Lifecycle.Read)
  ttl: int64;

  @doc("Epoch millis when the job was created")
  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @doc("Epoch millis when the job was last updated")
  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;
}

// ============================================
// API Response Models
// ============================================

@doc("Response body for POST /accounts/{accountId}/organize")
model CreateOrganizeJobResponse {
  @statusCode statusCode: 202;

  @doc("ID of the newly created organize job")
  organizeJobId: string;

  @doc("Initial state of the job (Pending)")
  state: OrganizeJobState;
}

@doc("Job item returned by GET /accounts/{accountId}/organize/{organizeJobId}. `ttl` is internal bookkeeping and not surfaced.")
model OrganizeJobResponse is PickProperties<
  OrganizeJobRequest,
  | "organizeJobId"
  | "accountConfigId"
  | "userId"
  | "state"
  | "filterId"
  | "matchOperator"
  | "literalClauses"
  | "actionLabelId"
  | "actionMailboxId"
  | "matchedCount"
  | "appliedCount"
  | "failedCount"
  | "errorMessage"
  | "createdAt"
  | "updatedAt"
>;

@doc("One page of the messages that the same input would change, newest first.")
model OrganizePreviewResponse {
  @doc("Number of messages on this page. Add up the pages for the number of all of them.")
  matchedCount: int32;

  @doc("Ids of the messages on this page")
  messageIds: string[];

  @doc("The `startPosition` to start the job with, so that it changes exactly the mail that was counted")
  startPosition: string;

  @doc("The `startPosition` that previews the next page, or empty on the last one")
  nextPosition: string;
}
