namespace RemitImap;

@doc("`Pending` waits for the provider. `Conflict` and `Refused` wait for the person. A write that may have landed or not is a `Conflict` too, and `reason` says so.")
enum CalendarChangeState {
  Pending: "Pending",
  Conflict: "Conflict",
  Refused: "Refused",
}
