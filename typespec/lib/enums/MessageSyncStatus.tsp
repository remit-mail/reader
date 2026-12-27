namespace RemitImap;

@doc("""
  Sync status for message move/delete operations. Read it as a pair with
  `MessageStatus`, never alone — the placement states and the transitions
  between them are `docs/architecture/imap-mutations.md` R3.
  """)
enum MessageSyncStatus {
  @doc("Synced with IMAP server. On a `deleting` row whose `abandonedMutation` is `delete`: a worker claimed the mail to erase it, and only the server's answer ends that.")
  synced: "synced",

  @doc("Pending sync to IMAP server. On an `active` row this means nothing: an ordinary inbound sync writes it and nothing later promotes it.")
  pending: "pending",

  @doc("On a `moving` or `deleting` row: a transient attempt failed and a redelivery is coming. NOT a give-up: the move, delete and copy handlers write this and re-throw for the queue, leaving `status` at its in-flight value, and a dependent mutation waits on it. On an `active` row: the mutation gave up and the row was put back, and no search has said yet where the mail is. A sync that misses the mail asks for one.")
  failed: "failed",

  @doc("The mutation gave up and there is an answer: the server refused, the mail is still in its folder, or a search ended in doubt. Terminal: nothing is coming for this row. Written only alongside `status: active`, and only after the row has been put back on a placement the server confirmed — so the pair is a faithful projection that carries the failure, and a sighting may repair it.")
  abandoned: "abandoned",
}
