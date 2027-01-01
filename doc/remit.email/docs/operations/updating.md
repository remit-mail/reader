---
title: Updating in depth
description: Snapshot, migrate, gate, and roll back on failure. All of it automatic.
---

# Updating in depth

An update can come from two places, and both run the same sequence: a click in the app, through the `updater` container, or `remit update` at a shell.

## Discovery

Discovery is the manifest and nothing else. The default `REMIT_UPDATE_MANIFEST_URL` is the `stable.json` asset of the latest published GitHub release. A tag present in the registry is not an offer on its own. Clear the URL and no check happens at all; point it at your own HTTPS URL serving the same JSON to hold releases back or run a fork. The updater checks on its own every six hours, and checking only reports.

## The sequence

An update takes the instance offline while it runs; Caddy stays up and serves 502s. In order:

1. The updater fetches and validates the manifest. It refuses a version at or below the running one, and a manifest naming images from outside its own registry. It also stops here, with everything still running, when the server's Docker or Podman is older than the new version needs.
2. It fetches the new version's compose file and pulls every image listed there. A failure here has touched nothing.
3. Every service stops, and the update goes on only when none is left running.
4. It copies the databases, and then writes the new tag to `.env`. A host that reboots mid-update comes back on binaries that match the database.
5. Only the queue, the migrator and the backend start, so the stack serves nothing and sends nothing between the copy and the verdict.
6. The gate: migrations exited 0, every recreated service is healthy, and `/health` answers three times in a row, within 300 seconds.
7. On a pass, the held-back services start, with any service that the new version adds. On a failure, the updater puts the databases and the earlier version back, and the gate runs again.

After an update that worked, only the images of the running version and of the one before it stay on the server. With a second Remit on the same server, every image stays.

`remit status` reports the running version and the last run's outcome. The check also reports both schema versions, the running one and the target's, so you know before installing whether this update migrates the database.

## When it goes wrong

A killed updater recovers on its next start: `remit update --recover` reads the breadcrumb and branches on the recorded phase. An update at a shell that was cut off is finished by the updater, or by the next `remit update`, `remit restart`, `remit sign-in`, `remit sign-up`, `remit mcp enable` or `remit mcp disable`. The lock is an `flock`, so a killed updater never locks out its own recovery.

`rolledBack` means the failed update undid itself. `rollbackFailed` is the one outcome that needs you: [Rollback in the deployment README](https://github.com/remit-mail/reader/blob/main/deploy/vps/README.md#rollback) says what to do.

To go back on purpose, let the waiting mail jobs finish first, and then restore the copies the update made. The same section has the steps. Don't go back with `remit update --tag`: it installs the older version on the updated database, which that version may not be able to read. Anything done in Remit after the update is not in the copies.
