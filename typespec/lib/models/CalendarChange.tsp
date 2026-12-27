import "typespec-electrodb-emitter";

import "../enums/CalendarChangeKind.tsp";
import "../enums/CalendarChangeState.tsp";
import "../scalars/string.tsp";

namespace RemitImap;

@doc("One write that may be on its way to the provider. Stored before the request leaves.")
model CalendarChangeAttempt {
  @doc("Goes on the event at the provider, so a later read shows if this write landed.")
  writeId: UUID;

  @doc("The provider's version that this write replaces. Empty for a new event.")
  version: String1024;

  @doc("What this write says. It becomes the new `baseIcalData` once it landed. Empty for a delete.")
  icalData: string;

  @doc("Whether more than one copy may have left. Then a refusal of one copy doesn't say that none landed.")
  sentAgain: boolean;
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

  @doc("The part as the person saw it before the change. Empty for a new event.")
  @visibility(Lifecycle.Read)
  baseIcalData: string = "";

  @doc("The part as the person left it. Empty for a delete.")
  @visibility(Lifecycle.Read)
  icalData: string = "";

  @doc("Absent when no write is on its way.")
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
