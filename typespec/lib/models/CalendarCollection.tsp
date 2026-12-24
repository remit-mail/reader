import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";

import "../enums/CalendarColor.tsp";
import "../enums/CalendarComponentSet.tsp";
import "../enums/CalendarSource.tsp";
import "../scalars/string.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("""
  A calendar collection scoped to an account config (issue #15) — the CalDAV
  collection a client mounts, and the parent of every CalendarObject.
  
  `calendarId` is derived from `(accountConfigId, urlSegment)`, so the DAV path
  a client bookmarks resolves to a row without a lookup table, and provisioning
  the same collection twice writes the same row instead of a second one.
  `displayName` is the mutable human overlay and is never the key.
  
  `syncSequence` is the collection's monotonic change counter: every write
  through the calendar service's put path bumps it and stamps the new value on
  the object it wrote, which is what a later WebDAV-Sync `sync-token` reports
  and what `CalendarObject.bySyncSequence` pages by.
  """)
@entity("calendar", "remit")
@index(
  "Calendar",
  {
    pk: [CalendarCollection.accountConfigId],
    sk: [CalendarCollection.calendarId],
  }
)
@index(
  "byUrlSegment",
  {
    index: "gsi0",
    pk: [CalendarCollection.accountConfigId],
    sk: [CalendarCollection.urlSegment],
  }
)
model CalendarCollection {
  @doc("Primary identifier, derived from accountConfigId + urlSegment")
  @visibility(Lifecycle.Read)
  calendarId: UUID;

  @doc("Owning account configuration")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Path segment this collection is addressed by, unique within the account config. Stored case-folded, the same folding `calendarId` is derived from — a DAV path is matched case-insensitively, and storing the writer's casing would let a lookup by segment and a lookup by derived id disagree about one path. The default collection provisioned on first use holds \"default\".")
  @visibility(Lifecycle.Read)
  urlSegment: String64;

  @doc("Human-readable collection name (display)")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  displayName: String140;

  @doc("Display color slot for this collection")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  color: CalendarColor = CalendarColor.Cal1;

  @doc("Which iCalendar components this collection accepts")
  @visibility(Lifecycle.Read)
  componentSet: CalendarComponentSet = CalendarComponentSet.VeventOnly;

  @doc("Where this collection came from")
  @visibility(Lifecycle.Read)
  source: CalendarSource = CalendarSource.UserCreated;

  @doc("IANA time zone this collection's floating times are read in, e.g. \"Europe/Amsterdam\". `\"\"` when none is set, which reads as UTC.")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  timezone: String64 = "";

  @doc("Monotonic change counter for this collection. Bumped by every write to one of its objects; the value stamped on `CalendarObject.syncSequence` is the value this counter held after that write.")
  @visibility(Lifecycle.Read)
  syncSequence: int64 = 0;

  @doc("The read-only iCalendar URL a `Subscribed` collection is filled from, such as a Google Calendar secret address. For some providers the URL is the whole credential, so it never reaches a log line. `\"\"` for every other source.")
  @visibility(Lifecycle.Read)
  subscriptionUrl: String2048 = "";

  @doc("Whether a refresh reads this collection again: a `Subscribed` one from `subscriptionUrl`, a `Connected` one from its provider. Turning it off stops the refresh and keeps every stored event. The events of a `Connected` one that is off are left out of the event list and of busy time until it is on again. Always `false` on every other collection.")
  @visibility(Lifecycle.Read, Lifecycle.Update)
  subscriptionEnabled: boolean = false;

  @doc("When the last read of a `Subscribed` or `Connected` collection started, whatever the outcome. `0` when it never was read.")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds", "never")
  subscriptionCheckedAt: int64 = 0;

  @doc("When the subscription was last fetched and written. `0` when it never was. On a `Connected` collection it is no time to show: it only tells two reads apart, moves before a read is done, and can be above `0` before the first one. `subscriptionCheckedAt` says when that collection was last read.")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds", "never")
  subscriptionFetchedAt: int64 = 0;

  @doc("Why the last read of a `Subscribed` or `Connected` collection failed, or which events in it could not be stored. `\"\"` when the last read landed whole.")
  @visibility(Lifecycle.Read)
  subscriptionError: String512 = "";

  @doc("Account whose sign-in reads and writes this calendar. Empty for every source but `Connected`.")
  @visibility(Lifecycle.Read)
  accountId: String64 = "";

  @doc("The provider's own id of the calendar. Empty for every source but `Connected`.")
  @visibility(Lifecycle.Read)
  remoteCalendarId: String1024 = "";

  @doc("Where the next read of changes starts. Empty means a full read. Never leaves the server.")
  @visibility(Lifecycle.Read)
  syncCursor: String2048 = "";

  @doc("The provider lets this person read the calendar and not change it.")
  @visibility(Lifecycle.Read)
  readOnly: boolean = false;

  @doc("Until when the provider reports changes in this calendar, in Unix milliseconds. `0` when it was never asked, or has to be asked again. Never leaves the server.")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds", "never")
  watchedUntil: int64 = 0;

  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;
}
