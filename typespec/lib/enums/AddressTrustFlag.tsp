namespace RemitImap;

@doc("Names a boolean trust flag of `AddressFlags` that `GET /addresses/search` can filter on")
enum AddressTrustFlag {
  @doc("Their mail is never treated as spam")
  NeverSpam: "neverSpam",

  @doc("Their mail goes to Junk")
  Blocked: "blocked",

  @doc("Senders you made VIP")
  Vip: "vip",
}
