namespace RemitImap;

@doc("Whether a Filter is permanent or expires (RFC 034 Decision 1). A Filter row exists only for these two standing scopes — the one-time \"just these\" / \"all like these\" batch actions never create one.")
enum FilterScope {
  @doc("It works until you delete it")
  Standing: "Standing",

  @doc("It works until the date in `expiresAt`")
  Temporary: "Temporary",
}
