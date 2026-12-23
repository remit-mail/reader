namespace RemitImap;

@doc("Where a calendar collection came from. `Default` is the one provisioned per account config on first use and is never deleted; `UserCreated` is one a person made; `MailDerived` is one populated from mail rather than by a person; `Subscribed` is filled from a read-only iCalendar URL and refuses every write except its own refresh; `Connected` is a calendar at the provider an account signed in with, and a change in it goes to that provider.")
enum CalendarSource {
  Default: "Default",
  UserCreated: "UserCreated",
  MailDerived: "MailDerived",
  Subscribed: "Subscribed",
  Connected: "Connected",
}
