namespace RemitImap;

@doc("`Pending` is on its way to the provider. `PutBack` didn't arrive: the event is again as the provider has it, and nothing sends the change by itself. `reason` says why.")
enum CalendarChangeState {
  Pending: "Pending",
  PutBack: "PutBack",
}
