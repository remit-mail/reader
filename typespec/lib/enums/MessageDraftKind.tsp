namespace RemitImap;

@doc("What a draft made from a message does with that message.")
enum MessageDraftKind {
  @doc("Answers the sender")
  Reply: "Reply",

  @doc("Answers the sender and everybody else the message was addressed to")
  ReplyAll: "ReplyAll",

  @doc("Passes the message on to somebody new")
  Forward: "Forward",
}
