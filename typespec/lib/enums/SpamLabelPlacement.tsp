namespace RemitImap;

@doc("What a `Junk` verdict of one kind does (RFC 041). The owner picks one for `Spam` and one for `Phishing`.")
enum SpamLabelPlacement {
  @doc("Move it to Junk and put a label on it. This is the default. Where the mail server empties Junk by itself, it stays where it is and only gets the label.")
  MoveToSpam: "MoveToSpam",

  @doc("Leave it where it is, and only put a label on it")
  WarnOnly: "WarnOnly",
}
