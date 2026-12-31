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

  @doc("The name of the calendar")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  displayName: String140;

  @doc("The color of the calendar")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  color: CalendarColor = CalendarColor.Cal1;

  @doc("Which iCalendar components this collection accepts")
  @visibility(Lifecycle.Read)
  componentSet: CalendarComponentSet = CalendarComponentSet.VeventOnly;

  @doc("Where this collection came from")
  @visibility(Lifecycle.Read)
  source: CalendarSource = CalendarSource.UserCreated;

  @doc("The time zone, such as `Europe/Amsterdam`, for all-day events and for times that come without one. Empty means UTC.")
  @visibility(Lifecycle.Create, Lifecycle.Read, Lifecycle.Update)
  timezone: String64 = "";

  @doc("Monotonic change counter for this collection. Bumped by every write to one of its objects; the value stamped on `CalendarObject.syncSequence` is the value this counter held after that write.")
  @visibility(Lifecycle.Read)
  syncSequence: int64 = 0;

  @doc("The read-only iCalendar URL a `Subscribed` collection is filled from, such as a Google Calendar secret address. For some providers the URL is the whole credential, so it never reaches a log line. `\"\"` for every other source.")
  @visibility(Lifecycle.Read)
  subscriptionUrl: String2048 = "";

  @doc("Whether the calendar is read again to get what changed in it: a `Subscribed` one from `subscriptionUrl`, and a `Connected` one from its provider. Turning it off removes no events. While a `Connected` one is off, its events are left out of the event list and of busy time. Always `false` for every other calendar.")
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

  @doc("The address that the person has in a `Connected` calendar. It organizes the events there and answers for them. It can change, and the calendar stays the same one. Empty for every other source. Never leaves the server.")
  @visibility(Lifecycle.Read)
  remoteAddress: String512 = "";

  @doc("Where the next read of changes starts. Empty means a full read. Never leaves the server.")
  @visibility(Lifecycle.Read)
  syncCursor: String2048 = "";

  @doc("The provider lets this person read the calendar and not change it.")
  @visibility(Lifecycle.Read)
  readOnly: boolean = false;

  @doc("When to ask the provider again to report changes, in Unix milliseconds. `0` means now. Never leaves the server.")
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
