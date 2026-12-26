import "typespec-electrodb-emitter";

import "../scalars/string.tsp";

namespace RemitImap;

@doc("""
  A `draftKey` that was used. It outlives its draft, so that a late repeat of the
  create doesn't bring back a draft that was sent, deleted or given another id.
  """)
@entity("outboxDraftKey", "remit")
@index(
  "OutboxDraftKey",
  {
    pk: [OutboxDraftKey.outboxMessageId],
    sk: [],
  }
)
model OutboxDraftKey {
  @doc("The id the draft was made with, derived from accountConfigId + draftKey")
  @visibility(Lifecycle.Read)
  outboxMessageId: UUID;

  @doc("Owning account configuration")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @visibility(Lifecycle.Read)
  @createdAt
  createdAt: int64;
}
