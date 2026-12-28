# A stand-in for Microsoft

Tests of the Microsoft sign-in and mail run against this server. It speaks the HTTP
of the sign-in, and enough IMAP and SMTP to sign in, to send a mail and to find its
copy in Sent. It keeps everything in memory, and does what a test asks of it. It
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
- A mail as somebody else is refused after its text, with `5.7.60`.
