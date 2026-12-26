#!/bin/sh
# The snapshot of a live SQLite database, for the nightly backup sidecar. Sourced,
# never executed. Earlier releases of `remit update` use it too.
#
# VACUUM INTO is SQLite's online-backup primitive: it reads a consistent
# snapshot of a live WAL database into a fresh, defragmented file without
# blocking writers for more than a moment. Copying the file instead loses every
# transaction still in the write-ahead log, and the restore looks clean.

# snapshot_db <source-database> <destination-file>
#
# A source that does not exist yet is a complete snapshot, not a failure: the
# database is created by its first migration, so an instance that has not run
# one legitimately has none. Opening the missing path would CREATE an empty
# database on the shared volume out from under the writer that owns it, so the
# absence is answered here rather than by sqlite3.
snapshot_db() {
	_snapshot_src=$1
	_snapshot_dest=$2

	if [ ! -f "$_snapshot_src" ]; then
		printf 'snapshot: %s does not exist yet — skipping\n' "$_snapshot_src"
		return 0
	fi

	printf 'snapshot: VACUUM INTO %s -> %s\n' "$_snapshot_src" "$_snapshot_dest"
	sqlite3 "$_snapshot_src" "VACUUM INTO '$_snapshot_dest'"
}
