namespace RemitImap;

@doc("What a folder is for, such as Sent or Trash. In an account each role has at most one folder. The roles are those of IMAP SPECIAL-USE (RFC 6154), with the inbox added.")
enum CanonicalMailboxRole {
  @doc("The inbox")
  Inbox: "Inbox",

  @doc("Draft messages")
  Drafts: "Drafts",

  @doc("Sent messages")
  Sent: "Sent",

  @doc("Archived messages")
  Archive: "Archive",

  @doc("Junk/spam messages")
  Junk: "Junk",

  @doc("Deleted/trash messages")
  Trash: "Trash",

  @doc("All mail together, such as All Mail in Gmail")
  All: "All",

  @doc("Starred messages")
  Flagged: "Flagged",
}
