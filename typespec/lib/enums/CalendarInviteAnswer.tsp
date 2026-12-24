namespace RemitImap;

@doc("The answer a guest gives an invitation. It is written as the reader's `ATTENDEE;PARTSTAT` on the stored event (RFC 5545 3.2.12).")
enum CalendarInviteAnswer {
  @doc("You are coming")
  Accepted: "Accepted",

  @doc("You may be coming")
  Tentative: "Tentative",

  @doc("You are not coming. This is for an event in your calendar: a suggested one has an operation of its own to say no.")
  Declined: "Declined",
}
