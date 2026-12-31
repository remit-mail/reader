# A stand-in for Microsoft

Tests of the Microsoft sign-in, mail and calendar run against this server. It speaks
the HTTP of the sign-in and of the calendar in Microsoft Graph, and enough IMAP and
SMTP to sign in, to send a mail and to find its copy in Sent. It keeps everything in memory, and does what a test asks of it. It
never calls the real Microsoft, and a mail goes nowhere.

What it has in common with the stand-in for Google is in `packages/fake-provider`.

## Start it

In a test, on a free port:

```ts
import { startFakeMicrosoft } from "@remit/fake-microsoft";

const microsoft = await startFakeMicrosoft();
after(() => microsoft.close());
await microsoft.addAccount({ email: "ada@example.com" });
```

As a process of its own, which prints its address:

```sh
PORT=18032 npm start -w @remit/fake-microsoft
```

`HOST`, `MSOAUTH_CLIENT_ID` and `MSOAUTH_CLIENT_SECRET` change where it listens and
which client it knows. `IMAP_PORT` and `SMTP_PORT` give its mail servers a fixed port,
and `ACCOUNT` is an address that has an account from the start.

With `MAIL_STORE_HOST`, `MAIL_STORE_PORT` and `MAIL_STORE_PASSWORD` the mailboxes are
on an ordinary IMAP server, where every address has that password. The stand-in then
checks the sign-in, passes the IMAP session on, and files what is sent in `Sent`
there. The browser tests run it that way (`npm-scripts/e2e-dev-up.sh`).

A test in another process, or inside a Worker, drives it by its address with
`connectFakeMicrosoft(origin)` from `@remit/fake-microsoft/client`. That needs only
`fetch`.

Point the code under test at these addresses:

| Microsoft | Here |
|---|---|
| `https://login.microsoftonline.com/common/oauth2/v2.0/authorize` | `<origin>/common/oauth2/v2.0/authorize` |
| `https://login.microsoftonline.com/common/oauth2/v2.0/token` | `<origin>/common/oauth2/v2.0/token` |
| `https://graph.microsoft.com/v1.0` | `<origin>/v1.0` |
| `outlook.office365.com:993`, `smtp.office365.com:587` | what `mailServers()` answers, without TLS |

A server of remit's takes them as JSON from `MSOAUTH_OVERRIDES`, with the names in
`MicrosoftOverrides`. Without other settings this server knows the client
`fake-microsoft-client` with the secret `fake-microsoft-secret`.

The sign-in page answers at once with a redirect, so a browser passes through it as
well. The person agrees to everything unless `nextSignIn` says otherwise.

[`Controls` in `src/types.ts`](src/types.ts) lists all that a test can ask. Something
that Microsoft does and this server doesn't gets a 501, never a guess.

## What Microsoft documents

- [The sign-in](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow):
  one page for permissions of several APIs, one API per token request, a code for
  about a minute, and the shape of a refusal.
- [Refresh tokens](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens):
  good for every API, 90 days, replaced at every use, and the old one goes on working.
- [The ID token](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference):
  `oid` and `preferred_username` only with `profile`, `email` only with `email`.
- [A token at IMAP and SMTP](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth):
  the permission for each, and the words of a refusal.
- [The copy in Sent](https://learn.microsoft.com/en-us/troubleshoot/exchange/send-emails/smtp-submission-improvements)
  of a mail that went out over SMTP, which an administrator
  [can switch off](https://learn.microsoft.com/en-us/powershell/module/exchangepowershell/set-mailbox).
- [SMTP switched off](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/authenticated-client-smtp-submission)
  for a person or an organisation.
- [Events](https://learn.microsoft.com/en-us/graph/api/resources/event): single ones
  and series in [a list](https://learn.microsoft.com/en-us/graph/api/calendar-list-events),
  times in UTC with the zone beside them, and
  [the changed and cancelled dates](https://learn.microsoft.com/en-us/graph/api/event-get)
  of a series only by its id.
- [A change](https://learn.microsoft.com/en-us/graph/api/event-update): who gets mail,
  and a date of a series that can't pass the one next to it.
- [Answers](https://learn.microsoft.com/en-us/graph/api/event-accept) to invitations,
  and when Microsoft refuses one.
- [`transactionId`](https://learn.microsoft.com/en-us/graph/api/resources/event), which
  comes back when an app has set it and never changes.
- [Reports of changes](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks):
  the check of the address, `clientState` of at most 128 characters, and
  [almost seven days](https://learn.microsoft.com/en-us/graph/api/resources/subscription#subscription-lifetime).
- [The warning](https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events)
  before the access token of a request ends, and
  [the renewal](https://learn.microsoft.com/en-us/graph/api/subscription-update) that
  lets its reports go on with a new one. `passTime` sends the warnings that are due.

## What we assumed

Microsoft's documentation doesn't settle these. A test that passes here because of one
of them proves nothing about Microsoft, so check them with a real account.

**Sign-in**

- A refresh with permissions of two APIs is refused. The documentation says that the
  first one counts. The stand-in is stricter, so nobody asks for two by mistake.
- The `error` that goes with AADSTS28000 is `invalid_request`.
- When a sign-in ends, its access tokens and IMAP connections stop at once too.
- The person gives all or nothing.

**Mail**

- The copy in Sent has a new `Message-ID`, and ours is in
  `X-Microsoft-Original-Message-ID`. An
  [answer on Microsoft's forum](https://learn.microsoft.com/en-us/answers/questions/1421147/how-to-prevent-ms365-smtp-server-to-override-the-o)
  says so, and [Gofer](https://github.com/cristianadrielbraun/gofer/pull/217) saw it on
  a personal account.
- Its `Date` stays what it was.
- A search for a header finds nothing, and doesn't fail.
  [Somebody measured that](https://github.com/zacshak/Studio_Reach_Engine/pull/35) on
  Microsoft 365.
- The copy is in Sent before Microsoft says yes to the mail. In reality it can come a
  little later.
- With IMAP switched off, Microsoft refuses the login as it refuses a wrong token.

**Calendar**

- The list of events can be put in the order of `lastModifiedDateTime` and counted, in
  every calendar. A change of one date counts as a change of its series.
- A new event is in the list of its calendar at once, with its `transactionId`: in the
  main one, a second one and a shared one, and on a personal account.
- Another start or repeat of a series puts its changed and cancelled dates back. So Remit
  refuses to change those of a series that has such dates. Does a changed series keep them?
- The iCalendar UID of an invitation from elsewhere is its `iCalUId`.
- Whether an event stays after a "no". `removeDeclined` does both.
- Whether a whole day starts at midnight in UTC or in its own zone.
  `wholeDaysInTheirZone` does both.
- A series that isn't daily gets a 501, so nothing here shows how Microsoft repeats one.
- A second event with a `transactionId` that is known gets a 501, because nobody
  documents the answer.
- Reports of `me/events` cover the other calendars of the person's own too, and end with
  the sign-in. For a calendar that somebody shares there are none, with
  [the permission that Remit asks for](https://learn.microsoft.com/en-us/graph/outlook-get-shared-events-calendars).
  The stand-in sends those all the same. In reality its changes come in when somebody
  looks at the calendar.
- Reports stop at the moment that the access token ends. Microsoft says that it goes on
  trying for up to four hours, so the stand-in is stricter.
- One warning comes in the last quarter of an hour of each access token. Microsoft says
  that it can come more often and doesn't say when.
- The words of a refusal, and its code where the documentation has none.
