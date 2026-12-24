namespace RemitImap;

@doc("IMAP namespace types per RFC 9051 Section 6.3.10")
enum NamespaceType {
  @doc("Your own folder")
  Personal: "personal",

  @doc("A folder of somebody else that they share with you")
  OtherUsers: "other_users",

  @doc("A folder that everybody shares")
  Shared: "shared",
}
