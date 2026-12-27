namespace RemitImap;

@doc("""
  Sync status for message move/delete operations. Read it as a pair with
  `MessageStatus`, never alone — the placement states and the transitions
  between them are `docs/architecture/imap-mutations.md` R3.
  """)
enum MessageSyncStatus {
  @doc("Synced with IMAP server. On a `deleting` row whose `abandonedMutation` is `delete`: a worker claimed the mail to erase it, and only the server's answer ends that.")
  synced: "synced",

  @doc("Pending sync to IMAP server. On an `active` row this says nothing by itself: an ordinary inbound sync writes it and nothing later promotes it. A mail whose move or delete was refused has it too, or was interrupted by a rebuild of its folder without proof that it landed, and `abandonedMutation` then names that change.")
  pending: "pending",

  @doc("On a `moving` or `deleting` row: a transient attempt failed and a redelivery is coming. NOT a give-up: the move, delete and copy handlers write this and re-throw for the queue, leaving `status` at its in-flight value, and a dependent mutation waits on it. On an `active` row: the mutation gave up and the row was put back, and no search has said yet where the mail is. A sync that misses the mail asks for one.")
  failed: "failed",

  @doc("The mutation gave up, or the mail left its folder without Remit, and the search for the mail ended in doubt. An undone spam report of an earlier release that lost its source has it too, without a search. Terminal: nothing is coming for this row. Written only alongside `status: active`, and only on the folder that the mail was in before, and a sighting may repair it.")
  abandoned: "abandoned",
}
