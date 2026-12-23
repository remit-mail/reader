import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";

import "../enums/LabelColor.tsp";
import "../enums/LabelFolderState.tsp";
import "../scalars/string.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("A user-defined label definition, scoped to an account (RFC 030). labelId is a stable id; name is a separate mutable overlay, never the key.")
@entity("label", "remit")
@index(
  "Label",
  {
    pk: [Label.accountConfigId],
    sk: [Label.labelId],
  }
)
@index(
  "byNormalizedName",
  {
    index: "gsi0",
    pk: [Label.accountConfigId],
    sk: [Label.normalizedName],
  }
)
model Label {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  labelId: UUID;

  @doc("Owning account configuration")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Human-readable label name (display)")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  name: String140;

  @doc("Lowercased/trimmed form of name, used for dedupe via byNormalizedName")
  @visibility(Lifecycle.Read)
  normalizedName: String140;

  @doc("Display color for this label")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  color: LabelColor = LabelColor.Default;

  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;
}

// ============================================
// API Input Models
// ============================================

@doc("Input for creating a label (RFC 030). `normalizedName` is server-derived from `name` and excluded by its Read-only visibility.")
model CreateLabelInput is Create<Label>;

@doc("A label to create in every account.")
model CreateLabelWithFoldersInput {
  @doc("Label name")
  @minLength(1)
  name: String140;

  @doc("Display color, `Default` when left out")
  color?: LabelColor;
}

@doc("Input for updating a label. A field that is left out stays as it is.")
model UpdateLabelInput {
  @doc("Human-readable label name (display)")
  name?: String140;

  @doc("Display color for this label")
  color?: LabelColor;
}

// ============================================
// API Response Models
// ============================================

@doc("A label's folder in one mail account, as `Present` (synced) or `Pending` (the mail server has not confirmed it yet).")
model LabelFolderPresent {
  accountId: UUID;
  state: LabelFolderState.Present | LabelFolderState.Pending;
  mailboxId: UUID;
  fullPath: String512;
}

@doc("A mail account that holds no folder for the label.")
model LabelFolderMissing {
  accountId: UUID;
  state: LabelFolderState.Missing;
}

@doc("Where a label lives in one mail account, the same shape the MCP `list_labels` tool returns.")
union LabelFolder {
  present: LabelFolderPresent,
  missing: LabelFolderMissing,
}

@doc("Label item returned by list/get/create/update operations (RFC 030). `filterCount` is computed at read time so a client can name the blast radius before confirming a delete — the delete itself never blocks on it (issue #26).")
model LabelResponse {
  ...OmitProperties<Label, "normalizedName">;

  @doc("Number of the account's filters whose `actionLabelId` is this label. Deleting the label deletes every one of them (issue #26) — a client shows this count in its delete confirmation.")
  filterCount: int32;

  @doc("The label's folder in every mail account of the config, one entry per account.")
  folders: LabelFolder[];
}

@doc("A label with its folder in every mail account.")
model LabelWithFoldersResponse {
  ...LabelSummaryResponse;

  @doc("The label's folder in every mail account, one entry per account.")
  folders: LabelFolder[];
}

@doc("A label with its unread conversations and its folder in every mail account.")
model LabelOverview {
  ...LabelSummaryResponse;

  @doc("Unread conversations with this label over every account that is not muted, counted at read time.")
  unreadCount: int32;

  @doc("The label's folder in every mail account, one entry per account.")
  folders: LabelFolder[];
}

@doc("Every label of the caller, by name.")
model LabelOverviewResponse {
  labels: LabelOverview[];
}

@doc("The id, name, and color of a label applied to a message — embedded on message/thread read responses (issue #26). Never the full LabelResponse: a read-time attachment carries no filterCount.")
model LabelSummaryResponse {
  labelId: UUID;
  name: String140;
  color: LabelColor;
}
