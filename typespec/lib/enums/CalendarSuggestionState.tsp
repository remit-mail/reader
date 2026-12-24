namespace RemitImap;

@doc("What has become of a suggestion. Only one that is `Pending` waits for your answer, and it stays so until you answer it, put it aside, or a newer message replaces it.")
enum CalendarSuggestionState {
  @doc("It waits for your answer")
  Pending: "Pending",

  @doc("You added it to a calendar, and `acceptedCalendarObjectId` is the event")
  Accepted: "Accepted",

  @doc("You said no. When you said so on the event in your calendar, the event stays there as declined, and `acceptedCalendarObjectId` is still that event.")
  Declined: "Declined",

  @doc("You said maybe, and the event is in a calendar as a maybe")
  Tentative: "Tentative",

  @doc("You put it aside without an answer, and nothing was added to a calendar")
  Dismissed: "Dismissed",

  // Set by the producer when a later message has the same UID and a higher SEQUENCE.
  @doc("A newer message about the same event replaced it before you answered")
  Superseded: "Superseded",
}
