namespace RemitImap;

@doc("Which change of a mail the mail server did not make. The mail is then listed where the server has it.")
enum MessageMutation {
  @doc("None: the last change was made, or still waits.")
  none: "none",

  @doc("A move.")
  move: "move",

  @doc("A delete: a move to Trash, or an erase.")
  delete: "delete",
}
