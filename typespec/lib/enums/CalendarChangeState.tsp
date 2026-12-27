namespace RemitImap;

@doc("`Pending` is on its way to the provider. Every other state says that the change was put back: the event is again as the provider has it, and nothing sends the change by itself. `Conflict` is a change that the event at the provider left no room for, `Refused` is one that the provider turned down, and `Unconfirmed` is one that never got an answer. `reason` says it in words.")
enum CalendarChangeState {
  Pending: "Pending",
  Conflict: "Conflict",
  Refused: "Refused",
  Unconfirmed: "Unconfirmed",
}
