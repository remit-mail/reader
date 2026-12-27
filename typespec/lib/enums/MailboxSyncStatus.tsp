namespace RemitImap;

@doc("Sync status for mailbox operations")
enum MailboxSyncStatus {
  @doc("Mailbox is synchronized with IMAP server")
  synced,

  @doc("Mailbox operation is pending sync to IMAP server")
  pending,

  @doc("Mailbox sync operation failed")
  failed,

  @doc("Mailbox is marked for deletion")
  deleting,

  @doc("The mail server no longer has this folder, and rows of its mail still stand in it. Internal: no response carries a mailbox in this state.")
  gone,
}
