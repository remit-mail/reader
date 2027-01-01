# Reader — self-host VPS deployment

Docker Compose on one small box, running the published
`ghcr.io/remit-mail/reader/*` images plus two upstream images (`caddy`,
`alpine`) and, behind optional profiles, two more (`dozzle`,
`victoria-metrics`). All relational state lives in two SQLite files on one local
volume. Message bodies are cached on a second volume and re-sync from IMAP.

Sized for a 2 vCPU / 4 GB box. HTTPS on :443 out of the box, signed by Caddy's
own CA; the [TLS](#tls) section covers the other modes, including plain HTTP.
The images pull anonymously, so there is no registry login to set up.

## Install

On a fresh amd64 box with Docker (or Podman) and the Compose v2 plugin:

```bash
REMIT_ORIGIN="https://<the address you will load the app from>"
curl -fsSL https://raw.githubusercontent.com/remit-mail/reader/main/install.sh \
  | bash -s -- --origin "$REMIT_ORIGIN"
```

Every auth and CORS origin derives from `--origin`, so an address that is
accepted but wrong surfaces later as a failed sign-in. Pasted unedited, the
installer refuses the placeholder.

The installer downloads the deploy assets into `./reader`, generates the
secrets, writes `.env` with mode 600, and brings the stack up. It takes no input
while it runs. `--help` lists every flag; the ones that matter are `--tls-mode`,
`--tag`, `--dir` and `--dry-run`. `--dry-run` runs the host checks, fetches the
assets, writes `.env` and validates the compose file without pulling images or
starting anything.

The host checks run before anything changes: a container engine (Docker 25 or
newer, or [Podman](#podman) 5.8.2 or newer) and the Compose v2 plugin (real
Compose, not podman-compose, 2.30 or newer), amd64 (no arm64 image is built), and
the host ports that mode publishes, 80 and 443 or the loopback port under
`--tls-mode tunnel`. `--origin` is normalized against
`--tls-mode`: an `http://` origin is upgraded to `https://` under the default
`internal` mode, `--tls-mode off` requires an `http://` origin, and `--tls-mode
tunnel` requires an `https://` one it will not guess at.

Re-running is safe for your data: an existing `.env` is kept and a secret that
already has a value is never regenerated. The deploy assets are re-downloaded
every run, so edits to the compose file or the Caddy files are replaced. Pin the
image version through `REMIT_TAG` in `.env`, not by editing the compose file.

Back up `FAKE_KMS_DATAKEY` from `.env`.

Then visit `$REMIT_ORIGIN`, which the installer prints when it finishes. The
first sign-up on that page creates your account; every subsequent IMAP account
is added from the app itself (Settings › Accounts › Add account). Close sign-up once you
have your account:

```bash
remit sign-up off
```

`remit sign-in off` is the kill switch: it refuses every sign-in and revokes
every session until `remit sign-in on`. `remit people enable <email>` and
`remit people reset <email>` recover an account from the host.

## Managing the deployment

The installer writes everything into the install directory (`./reader` by
default) and ships `remit`, which knows that directory and the compose file in
it. It runs from anywhere:

```bash
remit status              # what is running, and whether the origin reaches it
remit doctor              # whether anything is wrong; non-zero when it is
remit logs [service…]     # follow the logs
remit restart             # apply an edit to .env
remit update              # install the current release, atomically
remit update --check      # what is available, changing nothing (stack must be up)
remit down                # stop serving; remit restart brings it back
remit config              # the effective configuration, secrets redacted
remit config save <file>  # every setting to <file>, before a drop; no password
remit cert                # export Caddy's root CA (TLS_MODE=internal)
remit purge --yes         # destroy the deployment, data included
remit probe-host <origin> # check how a name resolves from this box
```

When `/usr/local/bin` is writable the installer puts a one-line shim there that
execs the install directory's own `remit`; otherwise nothing goes on PATH and
the installer prints the one-line `sudo ln` that places it. It is a pointer
rather than a copy because `remit update` installs each release's wrapper into
the install directory, and a copy would keep answering with the release it was
taken from. `$REMIT_DIR` points it at a different install directory.

`.env`'s `REMIT_PROJECT` names the Compose project, and containers, volumes and
the network all carry that name. Two install directories with the same project
name are one deployment, and `remit purge` from either destroys the data for
both.

`remit down` stops the containers and removes no volume: accounts, mail and
settings all come back with `remit restart`.

`remit purge` removes the containers and every data volume, `sqlite_data`
included, so accounts and everything organised in the app do not come back.
Without `--yes` it only prints what would go. If something can't be removed, it
says what is still there and ends with an error. The install directory survives
either way, `.env` and its `FAKE_KMS_DATAKEY` included. So does the database
copy that `remit update` at a shell keeps in `.update/snapshots`; purge says so
when there is one.

Apply an `.env` edit with `remit restart`, not `docker compose restart`.
Compose's `restart` reuses the existing containers with the environment they
were created with and reports success; `remit restart` runs `up -d`, which
recreates the containers whose configuration changed.
It ends with an error when the app doesn't answer afterwards.

## The command line

Every command that doesn't manage the server goes to the remit command line, the
program people also install on their own computer: `remit inbox`, `remit
accounts`, `remit config export` and more. The [docs
page](https://remit.email/reader/getting-started/command-line/) explains
how to use it.

`remit` downloads the program the first time somebody uses it, into
`~/.local/share/remit`. Each person has their own copy and their own sign-in.
`remit update` leaves it alone, and `remit upgrade` replaces it with the newest
one.

It signs in through the connector, so that has to be on (`remit mcp enable`).
Sign in once with `remit login <address>`. A script uses `REMIT_TOKEN`, which
`remit login <address> --print` gives, together with `REMIT_SERVER`. The commands
that manage the server need no sign-in.

For a scheduled copy of the settings use `remit config save <file>`. It needs no
sign-in and keeps the previous file when it fails. `remit config export > <file>`
empties that file before it starts. `remit config import --document <file>
--mode apply` loads a file from either.

With `TLS_MODE=internal` it trusts the certificate of this deployment by itself.
Another computer has to trust the root from `remit cert`.

`remit-<project>` of a second deployment keeps a sign-in of its own, although the
hints of the program say `remit`.

## A second deployment on one host

A second deployment is a project name and a port:

```bash
curl -fsSL https://raw.githubusercontent.com/remit-mail/reader/main/install.sh \
  | bash -s -- \
      --tls-mode tunnel \
      --origin https://beta.example.org \
      --tunnel-token-file ./beta.token \
      --project beta \
      --http-bind 127.0.0.1:8081
```

`--project beta` names the Compose project, so every container, volume and
network of that deployment carries it. It installs into `$PWD/reader-beta`
unless `--dir` says otherwise, writes `REMIT_PROJECT=beta` to that directory's
`.env`, and puts its wrapper on PATH as `remit-beta`. Re-running the installer
over an existing directory keeps the project it already holds, and refuses a
`--project` that disagrees with it.

`--http-bind` is the one host-level number two deployments must not share. The
modes that publish 80 and 443 are one deployment per host.

## When the app is unreachable

Run `remit status` first. Besides the service table it resolves the host in
`PUBLIC_ORIGIN` from this box and probes it, printing what it resolved to and
whether the origin answers. It says `this box does not hold that, so clients
reach a different machine` when the name points elsewhere; fix the record, then
flush the resolver cache on the machine you browse from.

`remit probe-host <origin>` runs the same check against any name, which is how
to test a record before pointing `PUBLIC_ORIGIN` at it.

## Manual install

The explicit path the installer automates, from a checkout:

```bash
cd deploy/vps
cp remit.env.template .env
chmod 600 .env
$EDITOR .env            # fill in every value marked SECRET — see the file
                        # and set REMIT_DEPLOY_DIR to this directory: "$(pwd)"
docker compose -f docker-compose.sqlite.yml --env-file .env up -d
docker compose -f docker-compose.sqlite.yml --env-file .env logs -f migrate
```

`REMIT_DEPLOY_DIR` is the absolute path of this directory, the one value the
installer sets that you must set by hand. The `updater` service refuses to start
until it is set.

`remit` works against a directory set up this way; point it there once with
`export REMIT_DIR=$PWD`.

The two secrets the stack cannot run without are `BETTER_AUTH_SECRET` (signs the
session cookies) and `FAKE_KMS_DATAKEY` (encrypts stored IMAP credentials).
Generate each with `openssl rand -hex 32`. `migrate` is a one-shot that runs
before every app service and applies the schema; confirm it succeeds before
signing in at the address you set as `PUBLIC_ORIGIN`.

## What's running

| Service | Image | Role |
|---|---|---|
| `caddy` | `caddy:2-alpine` | The edge: reverse proxy and TLS termination. Publishes the only host ports, 80 and 443 (443 is bound in every mode but serves traffic only in the TLS modes). See [TLS](#tls). |
| `web` | `ghcr.io/remit-mail/reader/web` | Static server for the built web client. |
| `backend` | `ghcr.io/remit-mail/reader/backend` | The API. Also the image the `migrate` and `volume-init` one-shots run. |
| `imap-worker`, `smtp-worker`, `account-worker` | `ghcr.io/remit-mail/reader/*` | Queue pollers: sync mail, push flag and folder changes back, and send outgoing mail. |
| `scheduler` | `ghcr.io/remit-mail/reader/imap-worker` (command override) | The periodic mailbox-sync tick: enqueues a sync for every account whose last one is older than `MAILBOX_SYNC_OFFLINE_INTERVAL_SECONDS`. This is what fetches mail when no browser is open. See [Mail sync cadence](#mail-sync-cadence). |
| `queue` | `ghcr.io/remit-mail/reader/queue-sidecar` | The SQS-compatible queue seam: a SQLite-backed sidecar speaking the SQS wire protocol, persisting enqueued work to its own volume. |
| `migrate` | `ghcr.io/remit-mail/reader/backend` (command override) | One-shot: applies the SQLite migrations and builds the FTS5 search index before any app service starts. |
| `volume-init` | `ghcr.io/remit-mail/reader/backend` (entrypoint override) | One-shot: fixes ownership of the data volumes so the non-root app user can write them. |
| `doctor` | `ghcr.io/remit-mail/reader/doctor` | Reads the metrics on an interval, computes one verdict, and posts a settled change of it to a webhook. Mounts no docker socket and publishes no port. See [observability.md](observability.md). |
| `mcp` | `ghcr.io/remit-mail/reader/mcp-server` | On in a new install (`profiles: ["mcp"]`). The MCP connector for claude.ai, Claude Code, any other MCP client and the remit command line. It answers on the app's own address, or on one of its own (`MCP_PUBLIC_ORIGIN`). Turned on with `remit mcp enable`, off with `remit mcp disable`. See [the MCP connector docs](../../doc/remit.email/docs/operations/mcp.md). |
| `backup` | `alpine:3.23` | Off by default (`profiles: ["backup"]`). Nightly encrypted database snapshot. See [Backups](#backups). |
| `dozzle` | `amir20/dozzle` | Off by default (`profiles: ["observability"]`). Live log tail and search. Binds `127.0.0.1` only. See [observability.md](observability.md). |
| `victoriametrics` | `victoriametrics/victoria-metrics` | Off by default (`profiles: ["observability"]`). Scrapes the `/metrics` endpoints, stores the series, serves the query UI. Binds `127.0.0.1` only. |

The relational store is `remit.db` on the `sqlite_data` named volume. It
holds three databases: the app database (accounts, settings, rules and the
better-auth identity tables), the mail database and its search index. Each can
be moved to a file of its own with `SQLITE_APP_DB_PATH`, `SQLITE_MAIL_DB_PATH`
and `SQLITE_SEARCH_DB_PATH` in `.env` (a `/data/sqlite/<name>` path).
The volume **must be local disk**: WAL's cross-process coordination uses a shared-memory
file next to the database that does not work over NFS/CIFS. Message bodies live
on the `message_storage` named volume and are not part of the nightly snapshot
(see [Backups](#backups)).

Every Node service runs under a 512 MB V8 heap ceiling, moved with
`REMIT_NODE_HEAP_MB` in `.env`. It bounds JavaScript objects and nothing else.
The longest text of a mail that the app can show follows it: a mail with a longer
text stays in its folder, and opening it says that it is too large.
The containers carry no hard memory limit: one would turn a slow job into an OOM
kill.

Each worker's health is a heartbeat. A worker polls one queue per kind of work
(`imap-worker` six of them), each loop rewrites its own timestamp file on the
`heartbeat` volume every poll cycle, and the check reads the oldest of them. A
file counts as stale after seven minutes, and the container is marked unhealthy
after three consecutive failing checks. Nothing restarts on it: run `remit logs
<service>`, then `docker compose restart <service>` if you want it recycled.

Some queues have more than one loop, each with a file of its own. `smtp-worker`
has two on its send queue, so one mail that hangs at the login doesn't hold up the
others. `imap-worker` has four on each of the two queues that fetch mail, so one
silent mail server doesn't hold up the other accounts.

A healthy worker means its loops are turning, not that the work is succeeding.
For that, run [`remit doctor`](#is-anything-wrong-remit-doctor).

## Mail sync cadence

The `scheduler` service fetches mail on a timer, so the box keeps receiving with
nothing open. Every other trigger — loading the client, pressing sync, connecting
an account — is a person.

Two settings, both in `.env`:

| Setting | Default | What it is |
|---|---|---|
| `MAILBOX_SYNC_OFFLINE_INTERVAL_SECONDS` | `900` | The mail latency you get: an account is fetched again once its last sync is this old. |
| `MAILBOX_SYNC_TICK_INTERVAL_SECONDS` | `300` | How often the scheduler looks. Keep it well below the interval above. |

Fifteen minutes is where desktop mail clients sit. Lower it for fresher mail at
the cost of one more IMAP connection per account per cycle — a server that rate-
limits logins is the reason not to go far below it.

A healthy account's sync age climbs to the offline interval plus one tick plus
the round itself, about 25 minutes at these defaults, and drops back. Raise
either setting and raise `DOCTOR_SYNC_AGE_MAX_SECONDS` with it, or
[`remit doctor`](#is-anything-wrong-remit-doctor) reports `account_sync_stalled`
on accounts that are fine.

The scheduler is healthchecked on its own heartbeat, like the workers, and the
staleness threshold follows `MAILBOX_SYNC_TICK_INTERVAL_SECONDS` rather than
being a fixed seven minutes. Healthy there means rounds are still completing,
not that mail arrived: for that, `remit doctor` reports `account_sync_stalled`
off the sync age.

## Search

Search is FTS5 over subjects and senders. It needs no configuration, no extra
container and no model, and it covers every message as it syncs.

## TLS

One setting, `TLS_MODE` in `.env`, picks how Caddy serves the origin. Set it,
set `PUBLIC_ORIGIN` to a matching `scheme://host`, and bring the stack up.
`PUBLIC_ORIGIN` is the single origin knob: Caddy's site address and the app's
auth and CORS origins all derive from it, and its scheme has to match the mode.

| `TLS_MODE` | What it does | `PUBLIC_ORIGIN` |
|---|---|---|
| `internal` (default) | HTTPS on :443 with Caddy's own locally-trusted CA. No public DNS, no ACME, no tailnet. Browsers warn until you trust the root CA. | `https://…` |
| `off` | Plain HTTP on :80. Reach it over a private network (tailnet, VPN, SSH tunnel). | `http://…` |
| `tailscale` | A publicly-trusted certificate from the local `tailscaled` for this box's `<name>.<tailnet>.ts.net`. | `https://<name>.<tailnet>.ts.net` |
| `acme` | Public Let's Encrypt. Ports 80/443 must be reachable from the internet and the host must resolve in public DNS. | `https://mail.example.com` |
| `tunnel` | TLS terminates at Cloudflare. An outbound-only agent on the box holds the connection open: no public IP, no port forward, no inbound firewall rule. | `https://mail.example.com` |

The mode also decides whether a browser can install the app and keep mail for
reading without a connection. Both need a secure context, which `acme`, `tunnel`
and `tailscale` give you. Under `TLS_MODE=off` the app offers neither, and
`internal` offers them only on a device where Caddy's root CA is installed and
trusted — on iOS that means both importing the profile and enabling it under
Certificate Trust Settings.

To make the `internal`-mode browser warning go away, trust Caddy's root CA on
each client. Caddy keeps it on the `caddy_data` volume; export it into the
current directory with:

```bash
remit cert
```

Then import `reader-root.crt` on the client. The [install
page](../../doc/remit.email/docs/getting-started/install.md#trust-the-certificate)
says where, for each kind of device. On Linux a browser has a list of its own,
and `/usr/local/share/ca-certificates` + `update-ca-certificates` is only for
programs in a terminal. A client with no shell access to the box downloads the
same file from `https://<your address>/tls-root-ca.crt`, or in the app at
Settings › Advanced.

`tailscale` needs two things beyond `TLS_MODE`: enable HTTPS for your tailnet
(Tailscale admin console → DNS → **Enable HTTPS**), and set `TAILSCALED_SOCKET`
in `.env` to the host's `tailscaled` socket (usually
`/var/run/tailscale/tailscaled.sock`). Both are required. Caddy detects the
`.ts.net` host and fetches the certificate itself.

### `tunnel`

For a box behind a router you do not control. In the Cloudflare dashboard,
create a tunnel, copy its token to a file on the box, point the hostname at the
tunnel and route it to `http://caddy:80`. That mapping lives at Cloudflare; no
file on the box names it. Then one run sets the rest up:

```bash
curl -fsSL https://raw.githubusercontent.com/remit-mail/reader/main/install.sh \
  | bash -s -- \
      --tls-mode tunnel \
      --origin https://mail.example.com \
      --tunnel-token-file ./tunnel.token

rm ./tunnel.token
```

The token is read from that file into `.env`, never from an argument.
`$REMIT_TUNNEL_TOKEN` does the same job for an environment that already carries
it.

That run writes:

```
TLS_MODE=tunnel
PUBLIC_ORIGIN=https://mail.example.com
TUNNEL_TOKEN=…
CADDY_HTTP_BIND=127.0.0.1:8080
CADDY_HTTPS_BIND=0.0.0.0:443
SELF_SIGN_UP_ENABLED=true
```

The template's `COMPOSE_PROFILES` derives from `TLS_MODE`, so setting the mode
is what starts `cloudflared`. `CADDY_HTTP_BIND` on loopback is your way into the
app over SSH while the tunnel is down; the agent reaches Caddy over the compose
network and needs no published port. `--http-bind` picks another loopback
address, and the installer's free-port check follows it instead of checking 80
and 443.

`remit status` reports the mode and whether `cloudflared` is connected to
Cloudflare, in place of the resolves-to-this-box line.

A dropped tunnel is a site that is down while the box is fine: the browser gets
Cloudflare's error page, `remit doctor` says `tunnel_disconnected`, `remit logs
tunnel` says why (usually a revoked or mistyped token), and the app is still
there on the loopback port over SSH.

Caddy takes the client address from `Cf-Connecting-Ip`, and only from a
connection on the compose network.

### FAQ

**Can one deployment serve both a tunnel and my tailnet address?** Not as two
addresses for users. Cookies and tokens are pinned to a single origin, so a
second address gives a page that loads and a session that does not. The tailnet
stays the way you reach the box.

**How do I move to a different domain?** Change `PUBLIC_ORIGIN`, point the new
hostname at the tunnel, update the redirect URI in Entra if Microsoft sign-in is
on and at Google if Google sign-in is, and `remit restart`. Nothing else names
the hostname.

## Updating

An update can come from two places, and both run the same sequence. In the app,
any signed-in user of the instance is offered the release and installs it with a
click. At a shell:

```bash
remit update                    # install the current release
remit update --check            # report what is available, change nothing
remit update --tag v1.5.0
remit update --recover          # finish an update that was interrupted
```

The app path goes through the `updater` container, which watches a private
volume the app writes a version string onto and runs this same `remit`. Every
image reference comes from the manifest the updater fetches itself.

`--check` at a shell goes through that container too. Its answer is kept on the
updater's volumes — the same ones `remit status` and the app read — so a check
run beside `.env` would report success and change nothing anyone looks at. The
stack has to be up for it; `remit update --check` says so when it is not.

The updater also checks the manifest on its own, once at startup and every six
hours after. Override the cadence with `REMIT_UPDATE_CHECK_INTERVAL` (seconds);
the check only reports and never installs.

Where the browser can install the app (see [TLS](#tls)), a tab that is open during
an update moves to the new version by itself. A tab with a half-written mail does
so once that mail is closed or sent. In any other browser, reload the tab.

An update takes the instance offline for a few minutes. Caddy stays up
throughout and serves 502s. Wherever the volume holds a database it is atomic,
in order:

1. The manifest at `REMIT_UPDATE_MANIFEST_URL` is fetched and validated. A
   version at or below the running one is refused, as is a manifest naming
   images from outside its own registry.
2. The release's own `remit` wrapper is fetched, stamped for this deployment and
   put through `sh -n`, and the run continues in it under the same run id and
   lock. The release's own rules stage and install its files, so a change to the
   wrapper, compose file, `queues.json` or Caddy files lands in this update
   rather than the next. If Docker or Podman is older than the release needs,
   the update ends here, says which version it needs, and has touched nothing.
   The release's wrapper, compose file, `queues.json` and `caddy/` files are
   then fetched, and every image that this compose file lists is pulled at the
   target version, so a release can add or drop a service. The wrapper is
   stamped for this deployment and put through `sh -n`, the compose file through
   `docker compose config`, `queues.json` through the release's own `queue`
   image, and every Caddy mode file through `caddy adapt` against the release's
   `routes.caddy`. A failure here — a refused pull, a compose file this
   deployment's `.env` cannot resolve, a `queues.json` the queue would not start
   on, a Caddy file that will not load — has touched nothing and a retry is
   safe.
3. The wrapper, compose file, `queues.json` and Caddy files the deployment
   carries are copied aside.
4. Every service stops, and the update goes on only when none is left running.
   The instance is offline from here.
5. The databases are copied. The work queue is deliberately not part of the
   copy. An update that ends before the copy is complete starts the version that
   ran, with the databases untouched.
6. The release's wrapper, compose file, `queues.json` and Caddy files are
   installed as one set, so everything below is the release's own definition of
   this deployment rather than the one it replaces. Caddy restarts when its
   files changed. Local edits to these files are replaced, the same as a
   reinstall replaces them. When `queues.json` was replaced, the outcome of the
   update says so and where the previous copy is. `REMIT_TAG` is then written to
   `.env`, before the start, so a host that reboots mid-update comes back on
   binaries that match the migrated database.
7. Only `queue`, `migrate` and `backend` start, so nothing is served and nothing
   is sent, purged or indexed between the stop and the verdict. Caddy lets a
   request through to `backend` only while `web` is up.
8. The gate: this run's `migrate` exited `0`, every recreated service is up and
   not restarting, every healthcheck reports healthy, and `/health` answers
   three times in a row. 300 seconds, then the update has failed.
9. On a pass the held-back services start and the update is done. Held back is
   what was running when the run began, so a service you had stopped stays
   stopped; on a box where nothing was running, or only what a failed rollback
   or restart leaves up, it is the whole always-on stack. A service without a
   container starts too, because the release added it or `.env` has just turned
   it on. What an earlier update stopped and never started again counts as
   running. `.remit-profiles-held` lists it until everything is back, and `remit
   restart` reads that list too. The updater is replaced last, which also starts
   one you had stopped. If only that fails, the update stands and its outcome
   says to run `remit restart`. A server that restarts in the middle of that
   comes back with the old updater. After an update from the app, it then
   finishes the replacement itself.
10. On a failure the databases, the wrapper, the compose file, `queues.json`, the
    Caddy files and the previous tag are restored, the gate runs again, and the
    outcome is `rolledBack`, or `rollbackFailed`.

After an update that worked, only the images of the running release and of the one
before it stay, without those of a service that the running release no longer has.
Images of other programs stay too, and so does an image that a container uses or
whose tag isn't a release. A second deployment on the same server
runs the same images, so while there is one, no image is removed. An update that
fails or goes back removes none.

`remit status` reports the running version, the last check and the last run's
outcome. It also says when the updater is down, and `remit restart` starts it.

The previous copies stay until the next update. After an update at a shell they
are at the path it printed. After an update from the app, `remit status` prints
the path. It is on the updater's volume, so read the copy through its container,
from the deployment directory:

```bash
docker compose -f docker-compose.sqlite.yml --env-file .env exec updater \
    cat /data/updater/host-files/<runId>/installed/queues.json
```

The check reports two schema versions: the running instance's, read from the
database, and the target release's, carried in the manifest. A higher target
schema means this update migrates the database during the offline window, and a
rollback restores the pre-migration database.

Discovery is the manifest and nothing else. The default
`REMIT_UPDATE_MANIFEST_URL` is the `stable.json` asset of the project's latest
published GitHub release. A `vX.Y.Z` tag present in the registry is not an offer
on its own. Clear `REMIT_UPDATE_MANIFEST_URL` and no check happens at all; point
it at your own HTTPS URL serving the same JSON to hold releases back or run a
fork.

`--tag` installs any tag directly, published release or not, and takes the same
gate and the same rollback. On a box whose volume holds no database yet there is
no old version to go back to, so it pulls and starts; that is the first install and
nothing else. A box stopped with `remit down` still holds its accounts and mail,
so an update there is copied, gated and rolled back like any other, and the
stack comes back up serving. A volume that cannot be read at all — a daemon that
is not answering, an image that will not pull — refuses the update rather than
guess which of those two a box is, and nothing is changed.

## Rollback

A failed update rolls itself back. The copy it restores was made once the server
had stopped, so it holds everything stored until then. The restored files are left owned by `1000:1000`: a root-owned file on `sqlite_data`
makes every app writer fail with `EACCES`.

To go back deliberately, restore the copies that the last update made. They hold
what Remit had stored before that update: settings, accounts, rules, drafts and
its list of your mail. **What was done in Remit since then is not in them.** So
first ask everybody to finish their drafts or copy them out, and to empty the
Outbox, also of mail that failed to send.

Then check that there is a copy of the version you want. Run every command here
from the install directory. After an update from the app:

```bash
docker compose -f docker-compose.sqlite.yml --env-file .env exec updater cat /data/updater/run.json
docker compose -f docker-compose.sqlite.yml --env-file .env exec updater ls /data/updater/snapshots
```

After `remit update` at a shell:

```bash
cat .update/run.json
ls .update/snapshots
```

If that says "Permission denied", put `sudo` in front of `cat`.

Go on only when `outcome` is `succeeded`, `targetVersion` is the version that runs
now, and `runId` is in the list. You go back to `fromVersion`. You need free disk
space for three more copies of the databases.

If `fromVersion` is `latest`, find out which release that was. It is the first
[release](https://github.com/remit-mail/reader/releases) published after the time
that the first command shows, which is in UTC. It must be older than the version
that runs now, and the last command must show the same id twice. If not, or if
the image is gone, stay on the version you have.

```bash
docker image inspect --format '{{.Created}}' ghcr.io/remit-mail/reader/backend:latest
docker pull ghcr.io/remit-mail/reader/backend:vX.Y.Z
docker image inspect --format '{{.Id}}' ghcr.io/remit-mail/reader/backend:latest ghcr.io/remit-mail/reader/backend:vX.Y.Z
```

Before you start, run `remit doctor` and repair what it reports, above all an
account that can't sign in or whose mail server doesn't answer. Pick a quiet
moment too: from the first step on, nobody can use Remit until the older version
runs. Until you start step 3 of "Then go back", `remit restart --hard` brings back
the version you have. Without `--hard`, Remit can keep answering with a 502.

Let the waiting mail jobs finish first, on the version that runs now:

1. Stop what sends new jobs, and leave the queue and the workers running. Leave
   `mcp` out if you turned it off.

   ```bash
   docker compose -f docker-compose.sqlite.yml --env-file .env stop scheduler backend mcp
   ```

2. Read [the metrics of the queue](observability.md#metrics). Wait until
   `remit_queue_messages` and `remit_queue_messages_in_flight` are both 0 for
   every queue with `role="work"`.
3. Both have to be 0 for `remit-message-mgmt-dlq` too. If they aren't, run
   `remit redrive remit-message-mgmt-dlq` and go back to step 2.

If a number doesn't get to 0, see
[When the queue doesn't get empty](#when-the-queue-doesnt-get-empty).

Then go back:

1. Take out the copies, with the `runId` from `run.json`. `snapshot`, `installed`
   and `newer` must not exist yet in the install directory. After an update from
   the app:

   ```bash
   docker compose -f docker-compose.sqlite.yml --env-file .env cp updater:/data/updater/snapshots/<runId> ./snapshot
   docker compose -f docker-compose.sqlite.yml --env-file .env cp updater:/data/updater/host-files/<runId>/installed ./installed
   ```

   After `remit update` at a shell:

   ```bash
   cp -R .update/snapshots/<runId> ./snapshot
   cp -R .update/host-files/<runId>/installed ./installed
   ```

   Go on only when both ended without an error. If one didn't, make room on the
   disk, remove `snapshot` and `installed`, and run both again.
2. Stop the stack with `remit down`.
3. Put the databases back. This deletes nothing: the newer ones move to a folder
   `replaced-<number>` on the same volume.

   ```bash
   docker compose -f docker-compose.sqlite.yml --env-file .env run --rm --no-deps \
     -v "$PWD/snapshot:/copy:ro,z" --entrypoint sh volume-init -c '
       set -e
       from=/copy
       ls "$from"/*
       old=/data/sqlite/replaced-$(date +%s)
       mkdir "$old"
       echo "the present databases go to $old"
       for c in "$from"/*; do
         f=/data/sqlite/${c##*/}
         for g in "$f" "$f-wal" "$f-shm"; do test ! -e "$g" || mv "$g" "$old"; done
       done
       for c in "$from"/*; do
         f=/data/sqlite/${c##*/}
         cp "$c" "$f"
         chown 1000:1000 "$f"
       done'
   ```

   Go on only when it ends without an error. If it doesn't, make room on the disk
   and run it again. It then makes another `replaced-<number>`, and the first one
   has the newer databases.
4. Keep the present files in `newer`, and put the older ones back:

   ```bash
   mkdir newer &&
   cp -R .env remit docker-compose.sqlite.yml queues.json caddy newer/ &&
   cp -R installed/. .
   ```

   If the first `cp` fails, make room, remove `newer` and run the block again. If
   the second one fails, run only that line again.
5. Set `REMIT_TAG` in `.env` to the version you go back to, as `vX.Y.Z`, and run
   `remit restart`.
6. Once the older version works, remove `snapshot` and `installed`. They hold
   everybody's data, and they are in the way the next time. When you are sure that
   you stay, remove `newer` and each `replaced-<number>` too:

   ```bash
   docker compose -f docker-compose.sqlite.yml --env-file .env run --rm --no-deps --entrypoint ls volume-init /data/sqlite
   docker compose -f docker-compose.sqlite.yml --env-file .env run --rm --no-deps --entrypoint rm volume-init -r /data/sqlite/replaced-<number>
   ```

If you can't finish step 3, or the older version doesn't start, you can return to
the newer one with everything in it. Run `remit down`, and then step 3 with
`from=/data/sqlite/replaced-<number>` in place of `from=/copy`, with the number
that step 3 showed first. Then run `cp -R newer/. .` if you had started step 4,
and `remit restart`. Once that works, clean up as in step 6.

Don't go back with `remit update --tag <previous tag>`. It installs the older
version on the updated database, which that version may not be able to read, and
it replaces the copies with ones of the updated version.

If the updater is killed mid-run, it recovers on its next start: `remit update
--recover` reads the breadcrumb on its volume and branches on the phase it
recorded. Interrupted before anything stopped, the update is abandoned.
Interrupted before the databases were copied, the version that ran starts again.
Interrupted after, the gate decides. An update that goes back restores the
database once, so what you store after that stays. An update at a shell that was
cut off is finished the same way by the updater, or by the next `remit update`,
`remit restart`, `remit sign-in`, `remit sign-up`, `remit mcp enable` or
`remit mcp disable`. The lock is an `flock`, so a killed updater never locks its
own recovery out.

`rollbackFailed` is the one outcome that needs you. First read `message` in
`run.json`, and look for a folder with that `runId` in `snapshots`:

- **The message says that the database must not be rolled back.** The new version
  had passed its check. Do what the message says, and don't go back.
- **There is no such folder.** The update ended before the copy was complete, so
  the databases, the files and the version are as they were. Repair the cause and
  run `remit restart`. The message can still name a copy that isn't there.

In any other case the copies are there, and the previous release's images are
still pulled. Follow the steps under "Then go back" above, with the `runId` and
`fromVersion` from `run.json`. If that is `latest`, use `latest` in step 5: the
previous images still have that tag, unless somebody pulled it again. The server
is down then, so skip the part about the queue. There is no newer version to
return to: if the older one doesn't start either, look at
`remit logs migrate backend`.

### When the queue doesn't get empty

- **A number stands still.** That is normal for a quarter of an hour. A failed job
  is tried again after five minutes, and gets three attempts.
- **An account can't sign in, or its mail server doesn't answer.** Its jobs fail
  one after another, so this can take very long. Run `remit restart --hard`, repair
  the account, and start again. If you can't repair it, stay on this version.
- **Another queue stands still for longer.** `remit logs imap-worker smtp-worker
  account-worker` shows why. A worker that doesn't run leaves its queue as it is.
- **Jobs come back to `remit-message-mgmt-dlq`.** `remit logs imap-worker` shows
  why. If you can't repair the cause, empty that queue. The moves, deletes, copies
  to Sent and calendar changes in it are then not made.

  ```bash
  docker compose -f docker-compose.sqlite.yml --env-file .env exec queue \
    node -e 'fetch("http://127.0.0.1:9324/",{method:"POST",body:new URLSearchParams({Action:"PurgeQueue",QueueUrl:"http://localhost:9324/000000000000/remit-message-mgmt-dlq"})}).then(r=>console.log(r.status))'
  ```

Don't empty a queue with `role="work"`. `remit-mailboxes.fifo` holds more than
syncs: the moves, deletes and folder changes that people made wait there too.

## When a release rekeys stored data

A release can change how a stored id is derived, and thread identity is the one
that has. A thread is keyed on the account configuration rather than on the
account, so one conversation held by two connected mailboxes is one thread and a
reply sent from either account joins it. Rows written before that release were
keyed the old way and a later sync keys the new way, so the two never meet: the
conversation stays split, and no amount of resyncing on top of the old rows
mends it.

There is no backfill. Keep the configuration, drop the mail, let it sync again:

```bash
remit config save reader-config.json   # accounts, filters, labels, roles, signatures
remit purge --yes                      # every data volume, mail included
remit restart
```

Then sign up again on `PUBLIC_ORIGIN` — run `remit sign-up on` first if you
closed it — import the file from Settings → Advanced, and
give each account its password again, or sign in again at its provider, because
the export carries no credential and no OAuth token. Mail re-syncs from IMAP.

Every thread URL bookmarked before the drop names an id nothing holds any more.

## Podman

One path is supported: **rootful Podman 5.8.2 or newer driving real Compose v2
over Podman's Docker-compatible socket**, not podman-compose. `podman --version`
says what you have. Below 5.8 the updater can't start the stack and some health
checks never pass, and on 5.8.0 and 5.8.1 the containers stay down after a
reboot. The 4.9.3 in Ubuntu 24.04 is too old; Docker is the simpler choice there.

**Don't do this on a server that also runs Docker.** The link below replaces
Docker's own socket, at every boot again, and every `docker` command then talks to
Podman. Install reader on that Docker instead, and skip this section.

Run this as root once, before the installer. It puts Podman's socket where Docker
has its own, and brings the containers back after a reboot:

```bash
systemctl enable --now podman.socket
systemctl enable podman-restart.service
echo 'L+ /run/docker.sock - - - - /run/podman/podman.sock' >/etc/tmpfiles.d/remit-podman.conf
systemd-tmpfiles --create /etc/tmpfiles.d/remit-podman.conf
```

`docker compose` finds Podman there, so the installer and every `remit` command
above work unchanged. The `updater` container, which installs updates from the
app, and the `observability` profile's log viewer use the same path. On a server
that already runs without them, run these lines before the next `remit update`,
which makes the updater anew.

**Never run `podman-compose` against this deployment.** It silently drops
`depends_on: condition:` and ignores `profiles:`, so every app container is left
in `Created` while the command exits `0`. The installer refuses to proceed if
`docker compose` resolves to podman-compose.

**SELinux can stay on.** The containers that read files from the install directory
or use Podman's socket run with `label=disable`, which lifts SELinux's separation
for those containers only. On Fedora 44 with SELinux enforcing and Podman 5.8.11
the installer finished, with the web app and the backend healthy. Updating,
fetching mail, and the `backup` and `observability` profiles haven't been tried
with SELinux.

**Short image names** need one more setting before the first start. The
`ghcr.io/remit-mail/reader/*` images are fully qualified and unaffected; the
upstream images (`caddy`, `alpine`, and `amir20/dozzle` and
`victoriametrics/victoria-metrics` behind the `observability` profile) are pulled
by short name. A fresh Podman install has no unqualified-search-registries and
refuses them (`short-name "caddy:2-alpine" did not resolve to an alias`). Fix:

```bash
echo 'unqualified-search-registries = ["docker.io"]' >/etc/containers/registries.conf
```

Rootless Podman is outside the steps above: updating from the app and coming back
after a reboot haven't been tried there. It also needs
`net.ipv4.ip_unprivileged_port_start=80` (`sysctl -w`, or persist it in
`/etc/sysctl.conf`). Compose publishes 80 and 443 in every `TLS_MODE`, and
rootless Podman refuses to bind ports below that threshold by default.

`--tls-mode tailscale` under rootless Podman is unproven and likely broken: the
`tailscaled` socket is normally `0600 root:root`, so a rootless container gets
`READ_DENIED` opening it. Use rootful Podman if you need `tailscale` mode.

## Backups

A `backup` sidecar is in the compose file behind `profiles: ["backup"]`, off by
default. To turn it on, add `backup` to `COMPOSE_PROFILES` in `.env`, fill in
`BACKUP_AGE_RECIPIENT` and `BACKUP_RCLONE_REMOTE`, and run `remit restart`. It
then comes back after every `remit down` and `remit restart`.

It runs `VACUUM INTO` on each distinct app and mail database file nightly
(`remit.db` once, on a self-host), encrypts the snapshots with `age`, and
ships them to an S3-compatible bucket via `rclone`. Retention defaults to 30
days. Message bodies re-sync from IMAP after a restore and the search index
rebuilds from the mail database, so neither is backed up on its own. Every step
of a restore is in [the manual](https://remit.email/reader/operations/backup/).

See the Backups section in `remit.env.template` for the variables
(`BACKUP_AGE_RECIPIENT`, `BACKUP_RCLONE_REMOTE`, and the `RCLONE_CONFIG_*` vars
for your provider). Test a restore before you need one: decrypt a backup with
the `age` private key, `gunzip` it, and open it with `sqlite3`.

## Logs

Every service writes one JSON object per line to stdout; the queue sidecar puts
its failures on stderr, and `remit logs` shows both. Nothing writes a log file,
and nothing rotates one, so the container runtime's log driver is the only
shipping mechanism involved. One exception, and it is not a container:
`remit-worker`, the hand-run CLI that enqueues a sync event for an account,
writes plain text for a terminal.

These field names are the contract, and they do not change without a note in the
release:

| Field | Always present | What it is |
|---|---|---|
| `level` | yes | `trace`, `debug`, `info`, `warn`, `error` or `fatal`, lowercase. |
| `time` | yes | When the line was written, RFC 3339 with millisecond precision, always UTC (`2026-01-30T09:12:44.117Z`). |
| `service` | yes | Which service wrote it. Stamped into the image at build time, so it is the service and not the container name. |
| `msg` | yes | The human-readable message. An empty string on a line that carries only fields. |
| `error` | no | On a failure line. An object with `type`, `message` and `stack` where the failure was an exception; a plain string where the call site only had one. |
| `stack` | no | A stack trace as a top-level string, on the backend's error paths, alongside a string `error`. |
| `name` | no | An exception class name, on the same backend paths. |

`service` is one of `backend`, `imap-worker`, `smtp-worker`, `account-worker`,
`queue-sidecar`, or `backend-migrate`, from the one-shot that runs out of the
backend image.

Everything else on a line is a field the call site added, at the top level,
never nested: `accountId`, `mailboxId`, `messageId`, `queue`, `requestId`,
`path`, `method`. Treat the set as open. `requestId` is the correlation key, and
the unit it covers is one handler invocation: one HTTP request on the backend,
one batch of queue messages on a worker. `level`, `time`, `service` and `msg`
are reserved, and a call-site field using one of those names is dropped rather
than written.

A message body, a subject and an address never appear in a field of their own,
but a message that a handler failed on can put an address inside `msg`, inside
`error` or inside a stack. Lines are not ordered across services: `time` is each
container's own clock, so sort on it rather than on arrival.

`LOG_LEVEL` in `.env` sets the threshold for the application services; unset it
is `info`, which drops `debug` and `trace`. `silent` turns logging off entirely.
A value that is not a level name is reported on one `warn` line at startup and
the service logs at `info`. The queue sidecar has no threshold: it writes only
`info` and `error`.

```bash
remit logs backend | jq -c 'select(.level=="error")'
remit logs | jq -r 'select(.accountId=="…") | "\(.time) \(.service) \(.msg)"'
remit logs imap-worker | jq -r 'select(.error) | .error.stack // .stack // .error'
```

An auth request the rate limiter turned away writes one `warn` line,
`Auth request rate limited`, carrying `endpoint`, `method`, `clientIp` and
`retryAfterSeconds`. The limits are per address, so `clientIp` says whether one
caller is looping or a whole office behind one NAT is sharing a budget; a
`clientIp` of `unresolved` means the edge did not set `x-remit-client-ip` and
every caller is on one bucket. The `BETTER_AUTH_RATE_LIMIT_*` variables set the
ceilings.

```bash
remit logs backend | jq -c 'select(.msg=="Auth request rate limited")'
```

## Is anything wrong: `remit doctor`

`remit status` answers what is running. `remit doctor` answers whether anything
is wrong:

```bash
remit doctor
```

```
verdict degraded
checked-at 2026-07-27T08:50:01.029Z
summary remit is degraded
reason dead_letter_queue_not_empty 2 messages are quarantined on 1 dead-letter queue (remit-body-dlq)
reason account_sync_stalled 1 of 3 accounts has not completed a sync in over 3h
detail account_sync_stalled 0f8a…: 40122s
```

It checks the same conditions the alert fires on
([the table](observability.md#alerts)) and reports the account ids behind them,
which an alert payload never carries. Each run is a fresh check, not the
alerter's last verdict.

The exit code is `0` healthy, `1` degraded, `2` when no verdict could be
produced, so it is a monitoring check as it stands:

```
*/5 * * * * remit doctor >/dev/null || logger -t remit "degraded"
```

Exit `2` with the reason `checker_unreachable` covers a verdict the wrapper
cannot stand behind: the `doctor` container is not running, docker refuses the
exec, the exec does not come back at all (it is capped; raise
`REMIT_DOCTOR_TIMEOUT` if your box needs longer), the verdict on stdout
disagrees with the exit code the exec returned, or the `--json` document arrives
truncated. In every one of those the checker's output is discarded rather than
printed.

`--json` emits the same verdict as `{ verdict, checkedAt, summary, reasons }`,
including for that case, so a script parses one shape whatever happened. The
checker's own logs go to stderr; stdout carries only the verdict.

Metrics, webhook alerts, the on-box log and metric UIs, and draining a
dead-letter queue are in [observability.md](observability.md). Checking
mail from before an upgrade again is in [maintenance.md](maintenance.md).
