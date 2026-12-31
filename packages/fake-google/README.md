# A stand-in for Google

Tests of the Google sign-in, calendar and mail run against this server. It speaks
the HTTP of Google's sign-in and of the Calendar API, and enough IMAP and SMTP to
sign in, to send a mail and to find its copy in Sent. It keeps everything in
memory, and does what a test asks of it. It never calls the real Google, and a
mail goes nowhere.

What it has in common with the stand-in for Microsoft is in `packages/fake-provider`.

## Start it

In a test, on a free port:

```ts
import { startFakeGoogle } from "@remit/fake-google";

const google = await startFakeGoogle();
after(() => google.close());
await google.addAccount({ email: "ada@example.com" });
```

As a process of its own, which prints its address:

```sh
PORT=18040 npm start -w @remit/fake-google
```

`HOST`, `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` change where it
listens and which client it knows.

`IMAP_PORT` and `SMTP_PORT` give its mail servers a fixed port, and `ACCOUNT` is an
address that has an account from the start. With `MAIL_STORE_HOST` and
`MAIL_STORE_PASSWORD` the mailboxes are on an ordinary IMAP server, where every
address has that password. The stand-in then checks the sign-in, passes the IMAP
session on, and files what is sent in `Sent` there. `MAIL_STORE_PORT` is 143 without it.
`deploy/vps/docker-compose.test-servers.yml` runs it that way.

A test in another process, or inside a Worker, drives it by its address. This
part needs only `fetch`:

```ts
import { connectFakeGoogle } from "@remit/fake-google/client";

const google = connectFakeGoogle(origin);
await google.failNext({ method: "PATCH", with: "LoseAnswer" });
```

For Vitest tests that run inside a Worker, start the server in `globalSetup` and
hand its address over with `provide` and `inject`.

Point the code under test at these addresses:

| Google | Here |
|---|---|
| `https://accounts.google.com/o/oauth2/v2/auth` | `<origin>/o/oauth2/v2/auth` |
| `https://oauth2.googleapis.com/token` | `<origin>/token` |
| `https://www.googleapis.com/calendar/v3` | `<origin>/calendar/v3` |
| `imap.gmail.com:993`, `smtp.gmail.com:465` | what `mailServers()` answers, without TLS |

A server of remit's takes them as JSON from `GOOGLE_OAUTH_OVERRIDES`, with the names
in `GoogleOverrides`. Without other settings this server knows the client
`fake-google.apps.googleusercontent.com` with the secret `fake-google-secret`.

The sign-in page answers at once with a redirect, so a browser passes through it
as well. The person agrees to everything unless `nextSignIn` says otherwise.

Google calls only `https` addresses to report a change, and so does this server.
`routeReports("https://remit.example", "http://127.0.0.1:8080")` sends the calls
for that origin to a local server. Without a route it calls nobody.

## What a test can ask

[`Controls` in `src/types.ts`](src/types.ts) lists all of it.

Something that Google does and this server doesn't gets a 501, never a guess.

## What we assumed

Google's documentation doesn't settle these. A test that passes here because of
one of them proves nothing about Google, so check them with a real account.

**Sign-in**

- A refresh token comes whenever the consent page showed, and only then.
- The `scope` of the token answer names `email` as
  `https://www.googleapis.com/auth/userinfo.email`. The documentation shows that
  name only on the way back from the consent page.
- A `scope` in a refresh request changes nothing.
- When a sign-in ends, its access tokens and IMAP connections stop at once too.
- A wrong client gets 401 `invalid_client`, a dead token 400 `invalid_grant`.
- A token without the permission gets 403 `insufficientPermissions`.

**Reading**

- A hidden invitation never shows in a read with a cursor, also not with
  `showHiddenInvitations`, and causes no report. The source is
  [a report from 2015](https://bugzilla.mozilla.org/show_bug.cgi?id=1173723).
  An answer makes it an ordinary event.
- A cursor sent with other parameters gets 400. Google only calls that undefined.
- A date of a series has the id `<series>_<original start in UTC>`.
- A date that differs from its series takes over what later changes in the
  series, except the fields it has of its own. It then gets a new version.
- A date that no longer falls on its series, after the start or the rule changed,
  disappears. A read with a cursor doesn't mention it.
- Deleting a series also reports its changed dates as cancelled.

**Writing**

- The id of a deleted event stays taken.
- A write looks at the version first. So a delete that names the version from
  before an earlier delete gets 412, and only one without a version gets 410.
- A `PUT` on a deleted event brings it back.
- `sequence` goes up when the time or the rule changes, and a lower one gets 400.
- Every accepted write gives a new version, also when it changes nothing.
- A calendar that the person may only read answers a write with 403
  `requiredAccessLevel`.

**Mail to guests**

- An update goes to every guest who was already there, also when only the guest
  list changed.
- Nobody gets mail for a change in what belongs to one copy: private properties,
  reminders, colour, and whether the person is free.
- The organiser hears of an answer and of a guest who deletes the event, and of
  nothing else.
- An address that is an account here has Google Calendar. Every other one hasn't.

**Mail**

- Gmail files its copy in Sent at once. It puts headers in front, and leaves the
  headers and the text that it got as they are.
- Gmail answers a login without the permission as it answers a wrong token.

**Reports of changes**

- Google lets them run for 30 days at most. `limitReports` changes that.
- The names of the refusals, such as `push.webhookUrlNotHttps`.
