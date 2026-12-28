namespace RemitImap;

@doc("What a mail waits for.")
enum MessageStatus {
  @doc("Nothing.")
  active: "active",

  @doc("The mail server has to erase it.")
  deleting: "deleting",

  @doc("Not used any more.")
  deleted: "deleted",

  @doc("The mail server has to move it.")
  moving: "moving",
}
