import "typespec-electrodb-emitter";

namespace RemitImap;

@doc("""
  Not in use: nothing writes or reads this table. The rows of a mail that is
  removed still go, until the table itself goes.
  """)
@entity("bodyStructureRefetch", "remit")
@index(
  "BodyStructureRefetch",
  {
    pk: [BodyStructureRefetch.messageId],
    sk: [],
  }
)
model BodyStructureRefetch {
  @doc("The message whose structure is to be read again.")
  @visibility(Lifecycle.Read)
  messageId: UUID;

  @visibility(Lifecycle.Read)
  @createdAt
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  updatedAt: int64;
}
