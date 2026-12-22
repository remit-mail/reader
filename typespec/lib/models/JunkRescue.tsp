import "typespec-electrodb-emitter";

namespace RemitImap;

@doc("A message remit moved out of spam, so the same message is moved at most once.")
@entity("junkRescue", "remit")
@index(
  "JunkRescue",
  {
    pk: [JunkRescue.junkRescueId],
    sk: [],
  }
)
model JunkRescue {
  @doc("Deterministic id derived from accountId + messageIdHeader")
  @visibility(Lifecycle.Read)
  junkRescueId: UUID;

  @doc("Account the message belongs to")
  @visibility(Lifecycle.Read)
  accountId: UUID;

  @doc("Content hash of the rescued mail. Records written before the content hash hold its RFC 5322 Message-ID header.")
  @visibility(Lifecycle.Read)
  messageIdHeader: string;

  @visibility(Lifecycle.Read)
  @createdAt
  createdAt: int64;
}
