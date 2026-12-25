namespace RemitImap;

@doc("Names a key of `AddressFlags` that a client may address in `PATCH /addresses/{addressId}`. `wellknown` is deliberately absent: it is server-owned, derived from engagement counters, and is never written or removed by a client.")
enum AddressFlagKey {
  @doc("Pictures in their mail load by themselves")
  Trusted: "trusted",

  @doc("Their mail goes to Junk, and pictures in it never load")
  Blocked: "blocked",

  @doc("Their new mail gives no notification")
  Muted: "muted",

  @doc("Their mail gets priority")
  Vip: "vip",

  @doc("Their address was only seen in Junk, so it is not suggested when you write a mail")
  JunkOnly: "junkOnly",

  @doc("Their mail gets the category that you chose")
  Category: "category",

  @doc("Their mail skips the inbox and goes to Archive")
  AutoArchive: "autoArchive",

  @doc("You unsubscribed, so their new mail is marked as read")
  Unsubscribed: "unsubscribed",

  @doc("Their mail is never treated as spam")
  NeverSpam: "neverSpam",
}
