namespace RemitImap;

@doc("Which occurrences of a recurring event a write applies to (issue #15). A request parameter, never a stored column: the resource records what the series is, and this records what the caller meant by editing one drawing of it.")
enum RecurrenceScope {
  @doc("This occurrence alone. The rest of the series stays as it is.")
  This: "This",

  @doc("This occurrence and every later one. After a change they are an event of their own.")
  Following: "Following",

  @doc("The whole series, or the event itself when it doesn't repeat")
  All: "All",
}
