namespace RemitImap;

@doc("Whether a Filter runs, backing the byAccountAndState index (RFC 034 Decision 1.2). Active and Disabled are written; Expired is a lazily-patched cache of Filter.expiresAt, which stays the source of truth for expiry. A Disabled filter records why in Filter.disabledReason.")
enum FilterState {
  Active: "Active",
  Expired: "Expired",

  @doc("It is turned off, by you or because it can't work, and does nothing with new mail")
  Disabled: "Disabled",
}
