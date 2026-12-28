---
title: Updating
description: One click in the app, or one command at a shell.
---

# Updating

Reader ships versioned releases. When one is available, any signed-in user of the instance sees the offer in the app and installs it with a click. Nothing updates without that consent: the instance checks for releases on its own, and checking only reports.

The same update runs from a shell:

```bash
remit update            # install the current release
remit update --check    # report what is available, change nothing
```

An update takes the instance offline while it runs. Once everything has stopped, the updater copies the databases; after the new version starts, a gate checks migrations, health and the API before the full stack comes back. A failed update puts the databases and the earlier version back on its own.

A tab that was open during the update moves to the new version by itself, if the browser trusts the certificate of your server. A tab with a half-written mail waits until you close or send that mail. Over plain HTTP, or without that trust, reload the tab.

On v0.13.1 up to v0.66.3, if `remit update` fails, run the [installer](../install/) again with `--dir`, `--origin` and `--tls-mode` as they are now: `remit status` shows the first two, and `TLS_MODE` in `.env` is the third.

`remit status` reports the running version, the last check and the last update's outcome.

That is all an operator needs day to day. The full sequence, the rollback mechanics and how to pin or hold back releases are in [operations: updating](../../operations/updating/).
