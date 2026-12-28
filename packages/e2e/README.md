# Black-box end-to-end suite

This directory imports nothing from `packages/`. It talks to the deployment over
its public surface — the HTTP API, the browser, and IMAP — so it cannot pass
because of a shape the tests and the app happen to share. The two exceptions,
the queue and a read-only look at the database, are below. It does not need the
monorepo installed: its own `npm ci` pulls Playwright, an IMAP client and the
generated API client from `build/remit-client`, so `make` has to have run. The
generated client only writes the calendar seed; the specs assert the contract
through the suite's own client in `src/api.ts`. The driver of the stand-in for
Google comes from `packages/fake-google`, which is no part of the app either.

## Two stacks, one suite

Every coordinate the suite needs comes from the environment (`src/env.ts`) and
`playwright.config.ts` has no `webServer`, so the suite points at whatever is
running. Two things can be running.

**The image stack** (`npm run e2e`) drives the published
`ghcr.io/remit-mail/reader/*` images exactly as an operator gets them: the
reference SQLite compose file, plus the mail servers and a loopback edge
port (`deploy/vps/docker-compose.e2e.yml`). It runs every spec, the packaged
edge included.

**The source stack** (`npm run e2e:dev`) is the same deployment shape assembled
from the worktree — the queue sidecar, the migrator, the backend, the imap, smtp
and account workers, the assistant connector, and a production build of the web
client behind vite's preview server, all from source, with the same mail
containers (`deploy/vps/docker-compose.dovecot.yml`). It is cheap enough to run
on a pull request, which makes it the regression guard.

Both stacks get Dovecot, where mail arrives, and Mailpit, where mail goes.
Mailpit accepts the submission a send makes and hands the accepted bytes back
over HTTP, which is how a spec reads the message a recipient would have got
rather than the outbox row the app kept.

Both also get a second Mailpit that refuses: its recipient allowlist names an
address nothing sends to, so every submission is turned away at RCPT TO with a
550. A spec routes one isolated account there with `provisionIsolatedRun`'s
`smtp` option (`rejectingSmtpFromStack`) and reads that lane's own sink
(`rejectingSmtpSinkApi`) to prove the refused message reached nobody. Every
other account uses the lane that accepts.

Both also get a second Dovecot that flags no folder `\Trash`, autocreating
`Deleted Messages` instead. Every mailbox the first one hands out carries the
flag, which left a Trash role resolved from a folder's name — the evidence an
expunge may not act on — with no server to run against. A spec routes one
isolated account there with `provisionIsolatedRun`'s `imap` option
(`namedTrashImapLane`); the suite's own IMAP helpers follow the account, so a
spec reads the server the app wrote to. Every other account uses the first lane,
whose flags are unaffected.

Both also publish the queue sidecar on loopback (`E2E_QUEUE_PORT`), which is the
one internal listener either lane puts on the host. At-least-once delivery is
the queue's property and not the app's, so a redelivered event cannot be asked
for over any public surface; a spec that wants one speaks the same SQS protocol
the workers do and puts the event back itself (`src/queue.ts`). A real
deployment keeps this port on the compose network.

The source stack also tells the suite where its SQLite files are
(`E2E_DATABASE_DIR`). What is still stored after its owner is gone is on no
public surface, so `src/database.ts` opens the files read-only. The last test of
`account-lifecycle.spec.ts` and `erased-mail.spec.ts` look for an ID in every
column of every table, and `config-transfer.spec.ts` reads the copy that an import
keeps of its file. `calendar-subscription.spec.ts` writes one row, a subscription
from before its address was refused. On the image stack the files are inside a volume, and a test
that needs them is skipped by name.

No surface can lose a file either, so `src/storage.ts` removes the stored text of a
mail itself, for `sync-warnings.spec.ts`. It works on both stacks: the source stack
says where its files are (`E2E_STORAGE_PATH`), and on the image stack it goes through
the backend container. Nothing else in the suite reaches past the public surface.

What the source stack does not have is the packaged edge: no Caddy.
The browser talks to vite, whose proxy table mirrors the Caddy routing 1:1.
Specs that assert something ABOUT the edge therefore have nothing to assert
against there, and are skipped by name — see `src/stack.ts`, and the annotation
each skipped test carries in the report. Today that is
`metrics-not-public.spec.ts` and the four tests of `mcp-connector.spec.ts` that
switch the packaged connector on or off or look for it at the app's own address.
On this stack the connector always runs, on a port of its own.

Both also get a stand-in for Microsoft's token endpoint
(`docker/test/fake-microsoft/token-server.mjs`), which the backend reaches through
`MSOAUTH_OVERRIDES`. A spec intercepts the browser's trip to
login.microsoftonline.com and answers it with a redirect to the callback whose
code carries the scopes the person consented to; the stand-in redeems that code
for exactly those scopes. That is how a Microsoft sign-in runs end to end with no
Microsoft account.

The source stack also gets a stand-in for Google (`packages/fake-google`), which
signs people in and holds their calendars. `GOOGLE_OAUTH_OVERRIDES` points the app
at it, and `src/google.ts` drives it. Google reports a change only to an `https`
address. So the worker that asks for reports has the address `https://remit.test`,
and the stand-in sends them to the stack.

The specs block the app's service worker, because it answers before `page.route`
does. The three `pwa*.spec.ts` files run it (`src/pwa.ts`). `pwa-upgrade.spec.ts`
puts a small server in front of the app that plays the version before and the one
after, so an update under an open tab needs no second stack.

## Running it

From the repository root:

```
npm run e2e              # image stack: up, test, down
npm run e2e:up           # start the image stack and wait for it
npm run e2e:logs         # tail the image stack's logs
npm run e2e:down         # destroy containers and volumes

npm run e2e:dev          # source stack: up, test, down
npm run e2e:dev:up       # build and start the source stack
npm run e2e:dev:logs     # print the source stack's logs
npm run e2e:dev:down     # stop the processes and remove the state

npm run e2e:test         # run the suite against whichever stack is up
```

`npm run e2e:test` is the fast loop while writing specs: the stack stays up
between runs, and it reads its configuration from the generated env whichever
lane wrote it, so it needs no argument to know which one it is talking to.

The source stack needs the monorepo installed and generated (`npm ci && make`). Twelve ports move it if something else is in the
way: `E2E_HTTP_PORT`, `E2E_IMAP_PORT`, `E2E_IMAP_NAMED_TRASH_PORT`,
`E2E_SMTP_PORT`, `E2E_SMTP_HTTP_PORT`, `E2E_SMTP_REJECT_PORT`,
`E2E_SMTP_REJECT_HTTP_PORT`, `SERVER_PORT`, `QUEUE_SIDECAR_PORT`,
`E2E_MSOAUTH_TOKEN_PORT`, `E2E_MCP_PORT`, `E2E_GOOGLE_PORT`. Setting
`E2E_DEV_SLOT` instead derives all twelve from the slot name, which is how several
lanes share one host.

## Against an outside address

`.github/workflows/stage.yml` installs every release on a testing stage and runs the
suite against it. The same run works from any machine, against any Remit that was
installed with the manual:

```
export E2E_ORIGIN=https://remit.example.com
export E2E_IMAP_PASSWORD=…     # the one password of the test mail server
npm run e2e:test
```

- `stage/stage.env` says how the app reaches the test mail servers, and at which local
  ports the suite does. `stage/docker-compose.yml` opens those ports to the stage.
- `src/outside.ts` lists the tests that stay on pull requests, and why.
- The run removes the logins and the mail it made (`global-teardown.ts`).
- It signs up, signs in and opens the app more often than a person does. A limit counts
  on until a minute passes without a request, so a whole run adds up. That Remit needs
  these lines in its `.env`, and then `remit restart`:

  ```
  BETTER_AUTH_RATE_LIMIT_SIGN_UP_MAX=1000
  BETTER_AUTH_RATE_LIMIT_SIGN_IN_MAX=1000
  BETTER_AUTH_RATE_LIMIT_MAX=10000
  BETTER_AUTH_RATE_LIMIT_TOKEN_MAX=10000
  ```
- `first-run.spec.ts` expects a provider in the wizard for a new account, so that Remit
  also needs the `GOOGLE_OAUTH_*` settings.
- The log in GitHub is public. It says which test failed and at which line, and never
  why. To see why, run that test yourself as above.

## Isolation

A reused stack has to be as trustworthy as a fresh one, or the fast loop above
quietly turns assertions about seeded mail into assertions that cannot fail —
the expected subjects are still sitting in the mailbox from last time, so a
broken sync looks like a working one.

So a run owns everything it touches. It signs up its own user, and it mints its
own IMAP username: Dovecot accepts any username with one shared password and
gives each its own empty maildir. Global setup checks that the mailbox it
claimed is empty before appending anything, and fails the run if it is not.

That is what lets the seeded-mail specs assert an exact set rather than "at
least these" — the mailbox held nothing else.

## How a spec gets data

There is no seeding. `global-setup.ts` performs the whole first-run path against
the live deployment — sign-up, an empty IMAP mailbox, fixture mail APPENDed over
IMAP, the account created and synced through the API — and writes what the
specs need to `.state/`. A spec that needs its own message APPENDs it to the
run's own mailbox.
