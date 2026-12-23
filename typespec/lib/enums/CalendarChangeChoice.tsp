namespace RemitImap;

@doc("Which version of an event the person keeps. `Mine` sends theirs again, and `Theirs` drops it for the provider's.")
enum CalendarChangeChoice {
  Mine: "Mine",
  Theirs: "Theirs",
}
