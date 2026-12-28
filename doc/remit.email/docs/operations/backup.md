---
title: Backup
description: One SQLite file and one key. Everything else re-syncs.
---

# Backup

Two files are worth protecting:

1. `remit.db`: accounts, identities, settings, rules, the message index, the outbox, labels and quarantined mail. An install that moved the app or mail database to a file of its own (`SQLITE_APP_DB_PATH`, `SQLITE_MAIL_DB_PATH`) protects each of those files.
2. `.env`, for `FAKE_KMS_DATAKEY`: the key that decrypts every stored mailbox credential. No other copy exists, and no database backup replaces it.

Backups skip message bodies on purpose. Bodies are a cache and re-sync from IMAP after a restore, and the search index rebuilds from the mail database.

## The backup sidecar

A `backup` service comes with every install and is off by default. To turn it on:

1. Make a key pair with `age-keygen -o backup-key.txt`, on a machine other than the server. Keep that file: nothing else decrypts a backup.
2. In `.env` on the server, add `backup` to the end of the `COMPOSE_PROFILES` line, after a comma. Then fill in the public key and the place the backups go to:

   ```bash
   COMPOSE_PROFILES=${TLS_MODE:-},mcp,backup
   BACKUP_AGE_RECIPIENT=age1...
   BACKUP_RCLONE_REMOTE=remit_backup:my-bucket/remit
   ```

   `remit_backup` is an `rclone` remote. Its `RCLONE_CONFIG_REMIT_BACKUP_*` variables hold the address and the keys of your bucket, and `remit.env.template` shows them. The name of a remote can only have letters, digits and underscores.
3. Run `remit restart`.
4. Run `remit logs backup`. The first backup starts right away, and `backup: done` says that it arrived.

A backup that is turned on this way comes back after `remit down` and `remit restart`. To turn it off, take `backup` out of `COMPOSE_PROFILES`, then run `remit down` and `remit restart`. A restart alone keeps it running.

Each night it snapshots each distinct app and mail database file with `VACUUM INTO`, encrypts it with `age`, and ships it to an S3-compatible bucket via `rclone`. It removes its own backups after 30 days, or after the number of days in `BACKUP_RETENTION_DAYS`.

## Restore

On a new server, put your saved `.env` in the install directory first. Then run the installer with the `--origin` and the `--tls-mode` of the old server, because it doesn't take those two from `.env`. After that, follow the same steps. Pick a backup that the old server made: the new one backs up its own empty database as soon as it starts.

1. Decrypt the backup, on the machine that has the key, and copy `remit.db` to the server:

   ```bash
   age -d -i backup-key.txt remit-app-<time>.db.gz.age | gunzip >remit.db
   ```

2. Stop the server:

   ```bash
   remit down
   ```

3. Put the file back, owned by uid 1000, and remove the two files that the old database left beside it. Run this in the directory that holds `remit.db`:

   ```bash
   docker run --rm --security-opt label=disable -v remit_sqlite_data:/data/sqlite -v "$PWD:/restore:ro" alpine:3.23 sh -ec '
     cp /restore/remit.db /data/sqlite/remit.db
     chown 1000:1000 /data/sqlite/remit.db
     rm -f /data/sqlite/remit.db-wal /data/sqlite/remit.db-shm'
   ```

   Don't skip the `rm`. SQLite applies a leftover `-wal` file to the database it finds beside it, and that can damage the copy you just put back.
4. Start again:

   ```bash
   remit restart
   ```

An install with another `REMIT_PROJECT` has its volume under that name: `<project>_sqlite_data`. An install that moved a database to a file of its own puts `remit-app-<time>` back at `SQLITE_APP_DB_PATH` and `remit-mail-<time>` at `SQLITE_MAIL_DB_PATH`, each with the same three commands.

Bodies refill from IMAP on the next syncs.

Test a restore before you need one: do step 1 and open the file with `sqlite3`. A backup nobody has ever opened is a hope.

## What the updater does on its own

Every update copies the databases once everything has stopped, and a failed update puts them back itself. That covers a bad release. It does not cover a dead disk or a dead box, which is what the off-site copy is for.
