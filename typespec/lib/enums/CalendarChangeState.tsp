namespace RemitImap;

@doc("`Pending` waits for the provider. `Conflict`, `Refused` and `Unconfirmed` wait for the person. `Unconfirmed` is a change that the queue gave up on before the provider confirmed it. A write that may have landed or not is a `Conflict` too, and `reason` says so.")
enum CalendarChangeState {
  Pending: "Pending",
  Conflict: "Conflict",
  Refused: "Refused",
  Unconfirmed: "Unconfirmed",
}
