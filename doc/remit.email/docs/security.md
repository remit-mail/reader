---
title: Security
description: What protects your mail, and what leaves the box.
---

# Security

Reader's security model starts from where it runs: your box, your mailbox, your key. No admin role sits above you, and no vendor account sits behind you.

## The boundary

One origin serves everything. Caddy terminates TLS and publishes the only host ports; the backend checks every API request for a sign-in, as a session cookie or an identity JWT. A change that comes with only the cookie must also come from a page on that origin. The same goes for the answer when you allow an app or the command line. The stack pins sessions and tokens to that one origin.

Sign-up is open only as long as you leave it open. The intended shape is: create your account, then set `SELF_SIGN_UP_ENABLED=false`.

## Secrets

Two secrets carry the deployment. `BETTER_AUTH_SECRET` signs the session cookies. `FAKE_KMS_DATAKEY` encrypts every stored mailbox credential at rest, and only you hold it: the installer generates it into a `.env` with mode 600, and it exists nowhere else. Back it up; losing it means re-entering each account's credentials.

`remit config` prints the configuration as the stack sees it, with secrets redacted, so a support paste does not leak them.

## What leaves the box

Message content moves between your box and your mail server, over IMAP and SMTP. The box computes classification and search itself, unless you or somebody on your server sets up one of these:

- **A classification service** gets the sender, receiver, subject, date and list headers of a mail, the outcome of the sender checks, and the first 1,500 words. You set one for the whole server in `.env`, or a person sets one in their settings. Mail that comes in through a Google sign-in goes there only after its person said yes to that service.
- **An rspamd server** in `SPAM_PIPELINE` gets the full mail of every account, and nobody is asked. Use only one that you run yourself.
- **An app that a person connects** through the [MCP connector](../operations/mcp/) reads what that person allows.

With a [Google](../operations/google-sign-in/) or [Microsoft sign-in](../operations/microsoft-sign-in/), the events of the connected calendars move between your box and that provider. They never go to a classification service.

Beyond that, the stack calls out for container images, for the update manifest, to domain registries for the age of a sender's domain, to the address of a picture in a mail once you load it, and to whatever alert webhook you configure. Under `--tls-mode tunnel`, traffic to your browser passes Cloudflare's edge; every other TLS mode keeps that path direct.

Your browser never asks for a picture in a mail itself. The server does, so the sender sees the address of your server and not yours.

The logs hold the same line: a message body, a subject or a sender never gets a log field of its own. A sender can still surface inside an error message or a stack trace on a failure line.

## Updates

An update installs only with consent: a click in the app or a command at a shell. The manifest is the only discovery channel. The updater refuses a version at or below the running one, and refuses a manifest naming images outside its own registry. A failed update rolls itself back. Details in [updating in depth](../operations/updating/).

## Data at rest

Your key encrypts the stored mailbox credentials. It does not encrypt the stored mail: the box itself protects that. To encrypt the mail at rest, use disk encryption on the host.

## Reporting

For anything with a security impact, report privately instead of opening a public issue. Ordinary bugs go to the issue tracker with steps to reproduce.
