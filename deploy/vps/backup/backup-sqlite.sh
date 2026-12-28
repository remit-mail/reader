#!/bin/sh
# Nightly encrypted SQLite backup sidecar (RFC 036 D6).
#
# VACUUM INTO the database file -> gzip -> age-encrypt -> rclone copy to an
# operator-supplied S3-compatible bucket, then prune anything older than
# BACKUP_RETENTION_DAYS.
#
# VACUUM INTO is SQLite's online-backup primitive: it reads a consistent
# snapshot of a live WAL database into a new, defragmented file without
# blocking writers for more than a moment. The app database
# (SQLITE_APP_DB_PATH) and the tenant mail database (SQLITE_MAIL_DB_PATH) are
# snapshotted, once each distinct file: a self-host keeps both in remit.db. The
# search database is not, since it rebuilds from the mail one.
#
# Runs in a plain sleep loop, not a cron daemon — the interval is one number
# (BACKUP_INTERVAL_SECONDS, default 24h) and the container already restarts
# under `restart: unless-stopped`.
#
# `--run-once` re-invokes this same script as a separate `sh` process rather
# than a shell function so `set -eu -o pipefail` is not suspended inside an
# `if !` test (POSIX shells suspend `set -e` for a function body that is itself
# the condition of `if`/`!`/`&&`/`||`). A separate process aborts on the first
# failure — a failed VACUUM, a failed age, a failed upload — and its exit code
# is what the outer loop's `if !` sees, instead of silently "succeeding".
#
# The VACUUM INTO itself lives in snapshot-db.sh. The two scripts are mounted beside each other, so $0's directory
# resolves it in the container and in a checkout alike.
if [ "${1:-}" = "--run-once" ]; then
	set -eu
	set -o pipefail

	lib_dir="$(dirname "$0")"
	if [ "$lib_dir" = "/" ]; then lib_dir=""; fi
	. "${lib_dir}/snapshot-db.sh"

	: "${SQLITE_APP_DB_PATH:?set SQLITE_APP_DB_PATH in .env}"
	: "${SQLITE_MAIL_DB_PATH:?set SQLITE_MAIL_DB_PATH in .env}"
	: "${BACKUP_AGE_RECIPIENT:?set BACKUP_AGE_RECIPIENT in .env — see the Backups section in remit.env.template}"
	: "${BACKUP_RCLONE_REMOTE:?set BACKUP_RCLONE_REMOTE in .env — see the Backups section in remit.env.template}"
	RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"

	timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
	work_dir="$(mktemp -d)"
	trap 'rm -rf "$work_dir"' EXIT

	# Each database VACUUM INTO'd to a fresh snapshot, then encrypted.
	pairs="app:$SQLITE_APP_DB_PATH"
	if [ "$SQLITE_MAIL_DB_PATH" != "$SQLITE_APP_DB_PATH" ]; then
		pairs="$pairs mail:$SQLITE_MAIL_DB_PATH"
	fi
	for pair in $pairs; do
		label="${pair%%:*}"
		src="${pair#*:}"
		snapshot="$work_dir/remit-${label}-${timestamp}.db"
		out_file="$work_dir/remit-${label}-${timestamp}.db.gz.age"

		if [ ! -f "$src" ]; then
			snapshot_db "$src" "$snapshot"
			continue
		fi

		echo "backup: snapshot of ${src} (${label}) at ${timestamp}"
		snapshot_db "$src" "$snapshot"

		echo "backup: encrypting ${label} snapshot -> ${out_file}"
		gzip -c "$snapshot" | age -r "$BACKUP_AGE_RECIPIENT" -o "$out_file"
		rm -f "$snapshot"

		echo "backup: uploading ${out_file} to ${BACKUP_RCLONE_REMOTE}"
		rclone copy "$out_file" "$BACKUP_RCLONE_REMOTE"
		rm -f "$out_file"
	done

	echo "backup: pruning backups older than ${RETENTION_DAYS} days"
	# Only this script's own files: the operator may keep others in the same place.
	rclone delete --min-age "${RETENTION_DAYS}d" --include "/remit-*.db.gz.age" "$BACKUP_RCLONE_REMOTE"

	echo "backup: done"
	exit 0
fi

set -eu
: "${BACKUP_RCLONE_REMOTE:?set BACKUP_RCLONE_REMOTE in .env — see the Backups section in remit.env.template}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
INTERVAL_SECONDS="${BACKUP_INTERVAL_SECONDS:-86400}"

echo "backup: sqlite sidecar started — interval ${INTERVAL_SECONDS}s, retention ${RETENTION_DAYS}d, remote ${BACKUP_RCLONE_REMOTE}"

while true; do
	# A failed backup logs loudly and retries on the next interval — it does
	# not crash the sidecar (a transient network blip shouldn't need a human to
	# restart the container), but it also does not retry sooner: watch the logs,
	# this is the thing to alert on. See deploy/vps/README.md.
	if ! sh "$0" --run-once; then
		echo "backup: FAILED at $(date -u +%Y-%m-%dT%H:%M:%SZ) — will retry after the next interval" >&2
	fi
	sleep "$INTERVAL_SECONDS"
done
