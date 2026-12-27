import "typespec-electrodb-emitter";

import "../enums/CalendarChangeKind.tsp";
import "../enums/CalendarChangeState.tsp";
import "../scalars/string.tsp";

namespace RemitImap;

@doc("The mark on a change that left for the provider. Stored before the request leaves, so a lost answer never sends it twice.")
model CalendarChangeAttempt {
  @doc("The change that left. A newer edit can be in the row by then.")
  changeId: UUID;
}

@doc("One change a person made to an event of a connected calendar, until the provider has it. One that was put back stays to say so, until the next edit of the event.")
@entity("calendarChange", "remit")
@index(
  "CalendarChange",
  {
    pk: [CalendarChange.calendarObjectId],
    sk: [],
  }
)
// Every change of a person, or of one of their accounts.
@index(
  "byAccountConfig",
  {
    index: "gsi0",
    pk: [CalendarChange.accountConfigId],
    sk: [CalendarChange.accountId],
  }
)
model CalendarChange {
  @doc("The event. One event has one change.")
  @visibility(Lifecycle.Read)
  calendarObjectId: UUID;

  @doc("Collection the event belongs to")
  @visibility(Lifecycle.Read)
  calendarId: UUID;

  @doc("The event's `resourceName`, which is its id at the provider. A deleted event has no other row that says it.")
  @visibility(Lifecycle.Read)
  resourceName: String2048 = "";

  @doc("Owning account configuration")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Account whose sign-in sends the change")
  @visibility(Lifecycle.Read)
  accountId: UUID;

  @doc("The date that changed. Empty for a single event or a whole series.")
  @visibility(Lifecycle.Read)
  recurrenceId: String64 = "";

  @doc("New on every edit. A job settles the row only while this still matches.")
  @visibility(Lifecycle.Read)
  changeId: UUID;

  @visibility(Lifecycle.Read)
  kind: CalendarChangeKind;

  @visibility(Lifecycle.Read)
  state: CalendarChangeState = CalendarChangeState.Pending;

  @doc("The part that the change starts from. Empty for a new event.")
  @visibility(Lifecycle.Read)
  baseIcalData: string = "";

  @doc("The whole event as the provider has it. Empty when the provider has none. What the person left is in the event itself, and here once the change was put back.")
  @visibility(Lifecycle.Read)
  icalData: string = "";

  @doc("Absent when no write is on its way. It stays on a change that the provider refused.")
  @visibility(Lifecycle.Read)
  attempt?: CalendarChangeAttempt;

  @doc("Why it didn't land, in words a person can read.")
  @visibility(Lifecycle.Read)
  reason: String512 = "";

  @visibility(Lifecycle.Read)
  @createdAt
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  updatedAt: int64;
}
