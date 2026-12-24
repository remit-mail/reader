namespace RemitImap;

@doc("Trust level for the From address, derived at read time from AddressFlags + counters.")
enum SenderTrust {
  @doc("Senders you have had no or little mail with")
  Unknown: "unknown",

  @doc("Senders you often have mail with")
  Wellknown: "wellknown",

  @doc("Senders you made VIP")
  Vip: "vip",
}
