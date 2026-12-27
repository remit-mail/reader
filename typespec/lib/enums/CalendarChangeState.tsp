namespace RemitImap;

@doc("`Pending` is on its way to the provider. `PutBack` didn't get there: the event shows what the provider has, and `reason` says why.")
enum CalendarChangeState {
  Pending: "Pending",
  PutBack: "PutBack",
}
