namespace RemitImap;

@doc("""
  Lifecycle of one configuration import. While it writes it is Running, and a
  configuration has at most one import that runs. Once it stops it is Complete
  when every folder reference in the file has been bound to a real mailbox, and
  Pending until then, waiting on the IMAP discovery that will produce those
  mailboxes.
  """)
enum ConfigImportState {
  @doc("Writing. A second import of the same configuration is refused.")
  Running: "Running",

  @doc("Running, and a second import was refused since its last write. Its next write makes it Running again. An import that was cut off never writes again, so the next import takes over from it.")
  Questioned: "Questioned",

  @doc("Applied, and still waiting for discovery to produce the folders it referenced")
  Pending: "Pending",

  @doc("Applied, with every folder reference bound")
  Complete: "Complete",
}
