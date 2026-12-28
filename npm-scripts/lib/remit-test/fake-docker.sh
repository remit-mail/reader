#!/bin/sh
# A docker CLI stand-in for the `remit` wrapper's suite (deploy/vps/remit).
#
# The self-update sequence is an ordering problem — snapshot before the stop,
# tag before the stop, no updater recreate before the verdict — so what it has
# to be tested against is a docker that records order and can be told to fail at
# a chosen point. Every invocation is appended to $FAKE_DOCKER_DIR/log and every
# helper-container script to volume-scripts, which is what the assertions read.
#
# $FAKE_DOCKER_DIR/scenario is key=value lines:
#
#   pull=ok|fail              the compose pull
#   snapshot=ok|fail          the helper container that copies the databases
#   stop_leaves=...           services that `stop` does not get to stop
#   stop_stores=...           a message that a service stores while it stops
#   restore=ok|fail           the restore helper container
#   migrate_exit=N            this run's migrate exit code
#   migrate_exit2=N           the same after a restore, for the rollback's gate
#   migrate_blocks_up=yes|no  whether a failed migrate fails the `up` too
#   migrate_starts=yes|no     whether `up -d` starts the migrate one-shot
#   up_leaves=...             services that `up` makes and doesn't start, with exit 0,
#                             as Compose does where a replacement was cut off
#   run_exit=N                exit code of the `compose run` one-shot
#   app=ok|fail               whether the backend answers Caddy
#   parse=ok|refused          whether docker accepts the `node -e` parse at all
#   health=healthy|unhealthy  what the gate's healthchecks report
#   health2=...               the same after a restore
#   probe=ok|fail             GET /health
#   probe2=ok|fail            the same after a restore
#   restarts=N                RestartCount from the second inspect onwards
#   other_volumes=...         volumes of other projects, space separated
#   used_images=...           images that a container is made from
#   image_rm=ok|fail          whether an image can be removed
#   services=...              services with a container, space separated
#   data_probe=ok|fail        whether the sqlite volume can be read at all
#   unlabelled_volumes=...    volumes something other than compose created, which
#                             `down -v` skips with exit 0, as Compose 5.7 does
#   held_volumes=...          volumes a container still uses: `down -v` skips
#                             them with exit 0 and `volume rm` refuses them
#   foreign_volumes=...       volumes labelled with another compose project
#   engine=X.Y.Z              the engine's own version; `none` is no answer
#   network_left=...          a network `down` left, which it does with exit 0
#   down_exit=N               exit code of the compose down
#   config_volumes=ok|fail    whether `config --volumes` renders the file
#   volume_ls=ok|fail         whether `volume ls` answers
#   all_services=...          overrides what `compose config --services` lists;
#                             unset, it is read from the compose file the -f
#                             argument names, the way compose reads it
#   current_schema=N          what the schema read returns (non-real mode)
#   target_schema=N           the running schema after this run's migrate applies
#   target_schema2=N          the same after a restore (rollback re-runs migrate)
#   exec_mode=run|hang|updater  what `compose exec` does: answer from exec-out,
#                             never return, or run the command for real under a
#                             scrubbed updater-container environment
#   updater_volume=present|absent|unreachable
#                             whether this deployment has an updater state
#                             volume, and whether the daemon says so at all
#
# With FAKE_REAL_DB=1 the snapshot, restore and schema read run for real against
# $FAKE_SQLITE_DIR/remit.db (a host directory standing in for the sqlite volume)
# and `compose up ... migrate` applies the run's migration to it, so a
# migration-update test asserts a real byte-restore and a real schema-version
# transition. sqlite3/su-exec/apk/chown must be fakes on PATH.
set -eu

S="$FAKE_DOCKER_DIR"
mkdir -p "$S"

_env_file=""
_compose_file=""

log() { printf '%s\n' "$*" >>"$S/log"; }

val() {
	_v=$(awk -v k="$1" '
		index($0, k "=") == 1 { print substr($0, length(k) + 2); exit }
	' "$S/scenario" 2>/dev/null || true)
	if [ -z "$_v" ]; then _v=$2; fi
	printf '%s' "$_v"
}

# After a restore the stack is on the previous tag, and the rollback's own gate
# is allowed a different verdict from the one that failed.
pick() {
	if [ -f "$S/restored" ]; then
		_alt=$(val "${1}2" "")
		if [ -n "$_alt" ]; then
			printf '%s' "$_alt"
			return 0
		fi
	fi
	val "$1" "$2"
}

# --- real-database mode -----------------------------------------------------
#
# A helper container's script is run for real, its container paths rewritten to
# the host paths the -v mounts named, so the snapshot VACUUMs and the restore
# copies bytes back against a real database. FR_SQLITE/FR_STATE/FR_SNAPLIB are
# set by run_cmd from the -v arguments before this is called.
exec_real() {
	printf '%s' "$1" | sed \
		-e "s#/data/sqlite#$FR_SQLITE#g" \
		-e "s#/snapshot-db.sh#$FR_SNAPLIB#g" \
		-e "s#/state#$FR_STATE#g" |
		sh
}

schema_total() {
	_st=0
	for _t in __drizzle_migrations_app __drizzle_migrations_mail __drizzle_migrations_search __drizzle_migrations_mcp; do
		_c=$(sqlite3 "$1/remit.db" "SELECT count(*) FROM $_t" 2>/dev/null || printf 0)
		[ -n "$_c" ] || _c=0
		_st=$((_st + _c))
	done
	printf '%s' "$_st"
}

# The migrate one-shot, modelled: a passing migrate applies this run's schema
# migration to the real database — a new column and a new bookkeeping row that
# lifts the running schema total by one — but only while it is below the target,
# so the forward-only migrate is idempotent and the rollback's re-run (target
# back at the old version via `pick`) changes nothing.
apply_migrate() {
	[ -n "${FAKE_SQLITE_DIR:-}" ] || return 0
	_db="$FAKE_SQLITE_DIR/remit.db"
	[ -f "$_db" ] || return 0
	[ "$(pick migrate_exit 0)" = "0" ] || return 0
	_target=$(pick target_schema 0)
	_cur=$(schema_total "$FAKE_SQLITE_DIR")
	[ "$_cur" -lt "$_target" ] || return 0
	sqlite3 "$_db" "ALTER TABLE message ADD COLUMN filter_move text" 2>/dev/null || true
	sqlite3 "$_db" "INSERT INTO __drizzle_migrations_app (id, hash, created_at) VALUES ($_cur, 'applied', $_cur)" 2>/dev/null || true
}

next_id() {
	_n=$(cat "$S/seq" 2>/dev/null || printf 0)
	_n=$((_n + 1))
	printf '%s' "$_n" >"$S/seq"
	printf 'c%s%s' "$1" "$_n"
}

# Compose recreates a container when the configuration it was started from has
# moved, and leaves it alone when it has not. The exited migrate one-shot is
# where that shows: an `up` against an unchanged .env and compose file reuses
# it and starts it again, so the start time moves and the container id does not.
# env-seen-<svc>/compose-seen-<svc> are the copies each container was started
# from; a test seeds them to say the stack is already in sync with the
# deployment on disk.
config_moved() {
	[ -n "$_env_file" ] && [ -n "$_compose_file" ] || return 0
	cmp -s "$_env_file" "$S/env-seen-$1" || return 0
	cmp -s "$_compose_file" "$S/compose-seen-$1" || return 0
	return 1
}

recreate() {
	if [ -f "$S/cid-$1" ] && ! config_moved "$1"; then
		return 0
	fi
	_id=$(next_id "$1")
	printf '%s' "$_id" >"$S/cid-$1"
	printf '%s' "$1" >"$S/svc-$_id"
	if [ -n "$_env_file" ] && [ -n "$_compose_file" ]; then
		cp "$_env_file" "$S/env-seen-$1"
		cp "$_compose_file" "$S/compose-seen-$1"
	fi
}

# When a service last started. Fixed width, so the times sort as text.
started() {
	_t=$(($(cat "$S/clock" 2>/dev/null || printf 0) + 1))
	printf '%s' "$_t" >"$S/clock"
	printf 'started%06d' "$_t" >"$S/started-$1"
}

svc_of() { cat "$S/svc-$1" 2>/dev/null || printf unknown; }

# Every service that has a container: the scenario's seeded stack and whatever a
# later `up` created. `ps` has to answer from this rather than from the scenario
# key, or a run that starts a service the scenario never named leaves no trace
# any assertion can read — which is how a run that came up on the gate set alone
# passed for an end state that had the whole stack serving.
container_services() {
	for _c in "$S"/cid-*; do
		[ -f "$_c" ] || continue
		_n=${_c##*/cid-}
		[ -n "$_n" ] || continue
		printf '%s\n' "$_n"
	done
}

# Services that exist only while a profile is active. An unscoped `stop`, `down`
# or `config` walks straight past them; `ps` does not, which is the asymmetry the
# wrapper has to be written against.
profile_services() { val profile_services ""; }

# Which profiles are on. Compose reads COMPOSE_PROFILES from the environment
# first and the --env-file second, and remit.env.template writes
# `COMPOSE_PROFILES=${TLS_MODE:-}` into .env — so a tunnelled deployment is one
# line in the sandbox's .env, not a scenario key. `--profile '*'` overrides both.
active_profiles() {
	if [ "$_all_profiles" = "1" ]; then
		printf '*'
		return 0
	fi
	if [ -n "${COMPOSE_PROFILES:-}" ]; then
		printf '%s' "$COMPOSE_PROFILES"
		return 0
	fi
	[ -n "$_env_file" ] && [ -f "$_env_file" ] || return 0
	_ap=$(awk 'index($0, "COMPOSE_PROFILES=") == 1 { print substr($0, 18); exit }' "$_env_file")
	# Compose interpolates the .env against itself before it reads a setting out
	# of it, and the template's line is `COMPOSE_PROFILES=${TLS_MODE:-}`. Taken
	# literally that is a profile name nothing matches, so a deployment on
	# TLS_MODE=tunnel would list no tunnel and the suite would never see one.
	# shellcheck disable=SC2016 # a literal ${…} in the file, not an expansion
	case "$_ap" in
	*'${'*)
		_apk=${_ap#*'${'}
		_apk=${_apk%%\}*}
		_apd=""
		case "$_apk" in
		*:-*)
			_apd=${_apk#*:-}
			_apk=${_apk%%:-*}
			;;
		esac
		_ap=$(awk -v k="$_apk" 'index($0, k "=") == 1 { print substr($0, length(k) + 2); exit }' "$_env_file")
		if [ -z "$_ap" ]; then _ap=$_apd; fi
		;;
	esac
	printf '%s' "$_ap"
}

# The services the compose file the -f argument names declares, in file order,
# resolved against the profile set in $1 (`*` for every profile). Written out
# here, "the whole stack" would be this file's idea of the deployment rather
# than the deployment's, and a service added to the compose file would be
# covered by nothing (reader#786).
file_services() {
	[ -n "$_compose_file" ] && [ -f "$_compose_file" ] || return 0
	awk -v active="$1" '
		function note(svc, text,   i, k, parts) {
			gsub(/[][",]/, " ", text)
			k = split(text, parts, /[ \t]+/)
			for (i = 1; i <= k; i++) {
				if (parts[i] != "") { profiled[svc] = profiled[svc] " " parts[i] }
			}
		}
		BEGIN {
			k = split(active, parts, /[, \t]+/)
			for (i = 1; i <= k; i++) {
				if (parts[i] != "") { on[parts[i]] = 1 }
			}
		}
		/^[^ \t#]/ { under = ($0 ~ /^services:[ \t]*$/); svc = ""; inprof = 0; next }
		!under { next }
		/^  [^ \t#]/ {
			inprof = 0
			svc = ""
			if ($0 ~ /^  [A-Za-z0-9_.-]+:[ \t]*$/) {
				svc = $0
				sub(/^  /, "", svc)
				sub(/:.*$/, "", svc)
				order[++count] = svc
			}
			next
		}
		svc == "" { next }
		/^    profiles:/ {
			inprof = 1
			rest = $0
			sub(/^    profiles:/, "", rest)
			note(svc, rest)
			next
		}
		inprof && /^ *- / {
			rest = $0
			sub(/^ *- */, "", rest)
			note(svc, rest)
			next
		}
		{ inprof = 0 }
		END {
			for (i = 1; i <= count; i++) {
				svc = order[i]
				if (profiled[svc] == "" || on["*"]) { print svc; continue }
				k = split(profiled[svc], parts, /[ \t]+/)
				for (j = 1; j <= k; j++) {
					if (on[parts[j]]) { print svc; break }
				}
			}
		}
	' "$_compose_file"
}

# What `config --services` answers from: the scenario when it narrows the
# deployment, the compose file otherwise.
declared_services() {
	_dsl=$(val all_services "")
	if [ -n "$_dsl" ]; then
		printf '%s' "$_dsl"
		return 0
	fi
	file_services "$1"
}

# Volumes the project declares. The ones a profile-only service mounts are
# invisible to an unscoped `config --volumes`, so a purge confirmation derived
# from that list understates what it destroys.
volume_names() {
	for _v in $(val volumes "sqlite_data message_storage queue_data caddy_data caddy_config updater_state updater_control"); do
		printf '%s\n' "$_v"
	done
	if [ "$_all_profiles" = "1" ]; then
		for _v in $(val profile_volumes ""); do printf '%s\n' "$_v"; done
	fi
}

is_profile_service() {
	for _p in $(profile_services); do
		[ "$_p" = "$1" ] && return 0
	done
	return 1
}

# Every service this project declares, whatever profile it sits behind: what
# `config --services` lists, plus the profile-only ones. Compose validates the
# names on the command line against the compose file and nothing else — an
# orphan container left by a service that was removed is still `no such
# service` — so a container is not evidence here either.
is_known_service() {
	for _k in $(declared_services '*') $(profile_services); do
		[ "$_k" = "$1" ] && return 0
	done
	return 1
}

# What `ps --status` filters on. A container under `restart: unless-stopped`
# whose process keeps exiting is reported `restarting`, never `running` — the
# state a wrapper that only asks for `running` walks straight past, and then
# stops anyway.
state_of() {
	[ -f "$S/up-$1" ] || {
		printf 'exited'
		return 0
	}
	for _r in $(val restarting ""); do
		if [ "$_r" = "$1" ]; then
			printf 'restarting'
			return 0
		fi
	done
	printf 'running'
}

# `up` refuses to start these, so a restore can be watched failing.
up_refuses() {
	for _f in $(val up_fail ""); do
		[ "$_f" = "$1" ] && return 0
	done
	return 1
}

# The updater container is the same wrapper the host runs, and a host-shell
# check (reader#1158) or recovery (#275) is delegated to it because of where the
# state it reads and writes lives. `exec_mode=updater` runs the command for real
# under the environment the updater image sets, so the volumes an assertion
# reads were written by the wrapper rather than by this stand-in. Reached from
# `exec` and from `run`, because the two seams differ only in whether the
# container has to be already running.
#
# The environment is scrubbed first, because that is the half of `compose exec`
# a stand-in most easily gets wrong: what the container sees is the image's ENV
# plus the -e flags, and nothing the caller happened to be holding. An exec that
# inherits the whole test environment cannot tell a wrapper that reads a setting
# from the image from one that only ever saw it because the host had it too.
# What survives is the harness's own plumbing — PATH to reach these fakes, and
# FAKE_* because this process is standing in for the daemon, not for the
# container.
become_updater() {
	for _v in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
		case "$_v" in
		PATH | HOME | FAKE_*) continue ;;
		# The compose service sets these two on the container.
		REMIT_DIR | REMIT_UPDATE_SQLITE_VOLUME) continue ;;
		esac
		unset "$_v" || true
	done
	# The updater image's ENV block, verbatim, with the two volume paths
	# standing in for the mounts the compose service makes.
	REMIT_UPDATE_STATE_DIR="$FAKE_UPDATER_STATE"
	REMIT_UPDATE_CONTROL_DIR="$FAKE_UPDATER_CONTROL"
	REMIT_UPDATE_STATE_MOUNT="$FAKE_UPDATER_STATE"
	REMIT_UPDATE_SNAPSHOT_LIB=""
	REMIT_UPDATER_IMAGE_REPO=ghcr.io/remit-mail/reader/updater
	export REMIT_UPDATE_STATE_DIR REMIT_UPDATE_CONTROL_DIR \
		REMIT_UPDATE_STATE_MOUNT REMIT_UPDATE_SNAPSHOT_LIB \
		REMIT_UPDATER_IMAGE_REPO
	for _kv in $_execenv; do
		# shellcheck disable=SC2163 # KEY=VALUE, so this is an assignment
		export "$_kv"
	done
	exec "$@"
}

compose_cmd() {
	_all_profiles=0
	_env_file=""
	_compose_file=""
	while [ $# -gt 0 ]; do
		case "$1" in
		--env-file)
			_env_file=$2
			shift 2
			;;
		-f)
			_compose_file=$2
			shift 2
			;;
		--profile)
			# `profile_star=ignored` is Compose below 2.30, where `*` is a profile
			# name like any other and matches none: the flag is accepted and
			# selects nothing, so every command whose contract is "everything"
			# quietly covers the always-on services only.
			[ "$2" = "*" ] && [ "$(val profile_star "")" != "ignored" ] && _all_profiles=1
			shift 2
			;;
		--project-directory) shift 2 ;;
		-*) shift ;;
		*) break ;;
		esac
	done
	_sub=$1
	shift
	if [ "$_all_profiles" = "1" ]; then
		log "compose --profile=* $_sub $*"
	else
		log "compose $_sub $*"
	fi

	case "$_sub" in
	pull)
		if [ "$(val pull ok)" != "ok" ]; then
			printf 'denied: requested access to the resource is denied\n' >&2
			exit 1
		fi
		sed -n "s/^ *image: *//; s/\\\${REMIT_TAG[^}]*}/${REMIT_TAG:-}/p" "$_compose_file" >>"$S/images"
		exit 0
		;;
	stop)
		# The suite's hook for killing the wrapper mid-run: hang where a real
		# stop would take its time. A named stop hangs before it stops anything
		# (the update suite's window); an unscoped one hangs after, which is the
		# window `restart` has to survive — everything down, nothing restored.
		_named=""
		for _a in "$@"; do
			case "$_a" in
			-*) ;;
			*) _named="$_named $_a" ;;
			esac
		done
		if [ -n "$_named" ]; then
			for _s in $_named; do
				if ! is_known_service "$_s"; then
					printf 'no such service: %s\n' "$_s" >&2
					exit 1
				fi
			done
			if [ -f "$S/hang-stop" ]; then sleep 30; fi
			_stores=$(val stop_stores "")
			if [ -n "$_stores" ]; then
				sqlite3 "$FAKE_SQLITE_DIR/remit.db" "INSERT OR IGNORE INTO message (id, subject) VALUES (2, '$_stores')"
			fi
			for _s in $_named; do
				case " $(val stop_leaves "") " in
				*" $_s "*) ;;
				*) rm -f "$S/up-$_s" ;;
				esac
			done
			exit 0
		fi
		# An unscoped stop skips services behind an inactive profile, which is
		# what leaves the backup sidecar running and racing the restore.
		for _s in $(val services "queue backend caddy web"); do
			if [ "$_s" = "backup" ]; then continue; fi
			if [ "$_all_profiles" = "0" ] && is_profile_service "$_s"; then continue; fi
			rm -f "$S/up-$_s"
		done
		rm -f "$S/up-migrate" "$S/up-volume-init" "$S/up-updater"
		if [ -f "$S/hang-stop" ]; then sleep 30; fi
		exit 0
		;;
	down)
		for _s in $(val services "queue backend caddy web") migrate volume-init updater; do
			if [ "$_all_profiles" = "0" ] && is_profile_service "$_s"; then continue; fi
			rm -f "$S/up-$_s" "$S/cid-$_s"
		done
		# -v takes the volumes with it, and only the ones compose can see.
		case " $* " in
		*" -v "* | *" --volumes "*)
			for _v in $(volume_names); do
				case " $(val unlabelled_volumes "") $(val held_volumes "") $(val foreign_volumes "") " in
				*" $_v "*) printf 'remit_%s\n' "$_v" >>"$S/volumes-kept" ;;
				*) printf '%s\n' "$_v" >>"$S/volumes-removed" ;;
				esac
			done
			;;
		esac
		exit "$(val down_exit 0)"
		;;
	up)
		_svcs=""
		for _a in "$@"; do
			case "$_a" in
			-*) ;;
			*) _svcs="$_svcs $_a" ;;
			esac
		done
		# An unscoped `up` with no service names skips a service behind an
		# inactive profile — the same asymmetry `stop`, `down` and `config` have.
		# Naming one on the command line enables its profile, so an explicit list
		# starts what it names whatever the profile state.
		if [ -z "$_svcs" ]; then
			for _s in $(val services "queue backend caddy web"); do
				if [ "$_all_profiles" = "0" ] && is_profile_service "$_s"; then continue; fi
				_svcs="$_svcs $_s"
			done
		fi
		# One name compose does not know refuses the invocation before anything
		# starts — the other services named alongside it included. That is what
		# makes a single stale name in a restore list hold down every service in
		# it (reader#412).
		for _s in $_svcs; do
			if ! is_known_service "$_s"; then
				printf 'no such service: %s\n' "$_s" >&2
				exit 1
			fi
		done
		_failed=0
		for _s in $_svcs; do
			if up_refuses "$_s"; then
				printf 'Error response from daemon: %s failed to start\n' "$_s" >&2
				_failed=1
				continue
			fi
			_cidbefore=$(cat "$S/cid-$_s" 2>/dev/null || printf '')
			recreate "$_s"
			case " $(val up_leaves "") " in
			*" $_s "*)
				rm -f "$S/up-$_s"
				continue
				;;
			esac
			# A file bind pins the inode the container started with, so the queue's
			# view of queues.json moves only when it is started or recreated. A hard
			# link is that: a rename over the deployment's file does not reach it.
			if [ "$_s" = "queue" ] && [ -f "$(dirname "$_compose_file")/queues.json" ] &&
				{ [ ! -f "$S/up-queue" ] || [ "$(cat "$S/cid-queue")" != "$_cidbefore" ]; }; then
				ln -f "$(dirname "$_compose_file")/queues.json" "$S/queue-bind"
				cat "$S/queue-bind" >>"$S/queue-starts"
			fi
			if [ "$_s" = "migrate" ]; then
				if [ "$(pick migrate_starts yes)" = "yes" ]; then started migrate; fi
			elif [ ! -f "$S/up-$_s" ] || [ "$(cat "$S/cid-$_s")" != "$_cidbefore" ]; then
				started "$_s"
			fi
			: >"$S/up-$_s"
		done
		case " $* " in
		*" --remove-orphans "*)
			for _s in $(container_services); do
				is_known_service "$_s" || rm -f "$S/up-$_s" "$S/cid-$_s"
			done
			;;
		esac
		if [ "$_failed" = "1" ]; then exit 1; fi
		if [ "${FAKE_REAL_DB:-0}" = "1" ]; then
			case " $_svcs " in
			*" migrate "*) apply_migrate ;;
			esac
		fi
		# migrate and volume-init are one-shots: they exit, they do not stay up.
		rm -f "$S/up-migrate" "$S/up-volume-init"
		# The backend waits for migrate to succeed, so `up` fails with it.
		if [ "$(val migrate_blocks_up no)" = "yes" ] && [ "$(pick migrate_exit 0)" != "0" ]; then
			printf 'service "migrate" did not complete successfully\n' >&2
			exit 1
		fi
		exit 0
		;;
	config)
		case " $* " in
		*" --services "*)
			# Not the profile services unless the profiles are named: compose omits
			# them from an unscoped config, which is what makes `config --services`
			# the wrong list to derive "everything" from. Under `--profile '*'` it
			# lists the whole project, which is what makes it the right list to ask
			# whether a name is a service at all.
			#
			# The order varies from call to call, because Compose's does: real
			# 2.40.3 gave five distinct orderings over twenty runs of the same
			# command. A caller that compares two of these listings as strings has
			# to sort them first, and one that forgets is a comparison that never
			# matches — a check that silently does nothing. A stand-in that emits a
			# fixed order cannot fail that caller (reader#412).
			_list=$(declared_services "$(active_profiles)")
			if [ "$_all_profiles" = "1" ]; then
				_list="$_list $(profile_services)"
			fi
			_n=$(cat "$S/config-seq" 2>/dev/null || printf 0)
			printf '%s' $((_n + 1)) >"$S/config-seq"
			# shellcheck disable=SC2086 # a service list, split on purpose
			printf '%s\n' $_list | awk -v n="$_n" '
				$0 != "" && !seen[$0]++ { line[++c] = $0 }
				END { for (i = 0; i < c; i++) print line[(i + n) % c + 1] }
			'
			;;
		*" --volumes "*)
			if [ "$(val config_volumes ok)" = "fail" ]; then
				printf 'error: required variable REMIT_TAG is missing a value\n' >&2
				exit 1
			fi
			volume_names
			;;
		*" --images "*)
			# Real Compose 5.3.1 lists the named service's image together with the
			# images of everything it depends on, in no fixed order. The stand-in
			# puts the dependencies first, so `config --images caddy | sed -n 1p`
			# is Caddy's image only while Caddy depends on nothing.
			_svc=""
			for _a in "$@"; do
				case "$_a" in
				-*) ;;
				*) _svc=$_a ;;
				esac
			done
			awk -v want="$_svc" '
				function emit(s,   i, n, d) {
					if (done[s]++) return
					n = split(deps[s], d, " ")
					for (i = 1; i <= n; i++) emit(d[i])
					if (s in image) print image[s]
				}
				/^[^ \t#]/ { under = ($0 ~ /^services:[ \t]*$/); svc = ""; next }
				!under { next }
				/^  [^ \t#]/ { svc = $1; sub(/:$/, "", svc); indeps = 0; next }
				/^    [^ \t#]/ { indeps = ($1 == "depends_on:") }
				$1 == "image:" && /^    image:/ { image[svc] = $2; next }
				indeps && /^      - / { deps[svc] = deps[svc] " " $2; next }
				indeps && /^      [^ \t#-]/ { d = $1; sub(/:$/, "", d); deps[svc] = deps[svc] " " d }
				END { emit(want) }
			' "$_compose_file"
			;;
		*)
			# The full render, which resolves every interpolation in the file. A
			# ${VAR:?message} whose variable is unset is what compose refuses, and
			# refusing it is the whole of what the update's pre-install validation
			# rests on.
			[ -f "$_compose_file" ] || exit 1
			# Compose refuses a file that is not a project, queues.json for one.
			if ! grep -q '^services:' "$_compose_file"; then
				printf "validating %s: additional properties not allowed\n" "$_compose_file" >&2
				exit 1
			fi
			# Split on the opening brace so every reference on a line is seen, not
			# only the last one a greedy match would leave.
			for _v in $(tr '{' '\n' <"$_compose_file" |
				sed -n 's#^\([A-Za-z_][A-Za-z0-9_]*\):\{0,1\}?.*#\1#p' | sort -u); do
				if [ -n "$_env_file" ] && grep -q "^$_v=" "$_env_file" 2>/dev/null; then continue; fi
				eval "_set=\${$_v:-}"
				if [ -n "$_set" ]; then continue; fi
				printf 'error: required variable %s is missing a value\n' "$_v" >&2
				exit 1
			done
			;;
		esac
		exit 0
		;;
	ps)
		case " $* " in
		*" --services "*)
			# --status is repeatable and filters on the container's state, so a
			# caller asking only for `running` never hears about a crash-looping
			# one. Unfiltered means every state, `exited` included.
			_want=""
			_prev=""
			_every=0
			for _a in "$@"; do
				[ "$_prev" = "--status" ] && _want="$_want $_a"
				case "$_a" in
				--status=*) _want="$_want ${_a#--status=}" ;;
				-a | --all) _every=1 ;;
				esac
				_prev=$_a
			done
			if [ -z "$_want" ]; then
				_want="running restarting"
				[ "$_every" = "1" ] && _want="$_want exited paused created"
			fi
			# `ps` reports a profile container whether or not the profile is
			# named — unlike `stop`, `down` and `config`. That asymmetry is why
			# `remit update` already survived profiles and `remit purge` did not.
			for _s in $(container_services); do
				_st=$(state_of "$_s")
				case " $_want " in
				*" $_st "*) printf '%s\n' "$_s" ;;
				esac
			done
			exit 0
			;;
		esac
		_all=0
		_svc=""
		for _a in "$@"; do
			case "$_a" in
			-aq | -qa) _all=1 ;;
			-a) _all=1 ;;
			-*) ;;
			*) _svc=$_a ;;
			esac
		done
		if [ -n "$_svc" ]; then
			if [ ! -f "$S/cid-$_svc" ]; then exit 0; fi
			if [ "$_all" = "0" ] && [ ! -f "$S/up-$_svc" ]; then exit 0; fi
			cat "$S/cid-$_svc"
			printf '\n'
			exit 0
		fi
		for _s in $(container_services); do
			if [ "$_all" = "1" ] || [ -f "$S/up-$_s" ]; then
				cat "$S/cid-$_s"
				printf '\n'
			fi
		done
		exit 0
		;;
	exec)
		# The D4 seam `remit doctor` drives: `exec -T doctor node check.mjs
		# [--json]`. What the checker printed comes from $S/exec-out (or
		# exec-out-json), what it logged from $S/exec-err, and what it exited
		# with from the scenario. A service with no live container is refused
		# the way compose refuses it — non-zero, a complaint on stderr, and
		# nothing at all on stdout.
		# The service is the first operand, which means the value-taking flags
		# have to be consumed by name — reading "the first argument that does
		# not start with a dash" makes `exec -u node doctor …` refuse `node`
		# instead of `doctor`, and a fake that silently stops refusing is worse
		# than one that never refused.
		_svc=""
		_wantjson=0
		_execenv=""
		while [ $# -gt 0 ]; do
			case "$1" in
			-e | --env)
				_execenv="$_execenv $2"
				shift 2
				continue
				;;
			-u | --user | -w | --workdir | --index)
				shift 2
				continue
				;;
			--json) _wantjson=1 ;;
			-*) ;;
			*)
				_svc=$1
				shift
				break
				;;
			esac
			shift
		done
		# What is left is the command the container was handed. The doctor seam's
		# --json sits in it, and the updater seam below runs it for real.
		for _a in "$@"; do
			if [ "$_a" = "--json" ]; then _wantjson=1; fi
		done
		# A docker that accepts the exec and never comes back. The wrapper's own
		# ceiling is what has to end it, so the fake simply becomes the sleep —
		# `exec` so the process timeout(1) signals is the one that is waiting.
		if [ "$(val exec_mode run)" = "hang" ]; then
			exec sleep "${FAKE_EXEC_HANG:-30}"
		fi
		if [ ! -f "$S/up-$_svc" ]; then
			printf 'service "%s" is not running container #1\n' "$_svc" >&2
			exit 1
		fi
		# The updater container is the same wrapper the host runs, and a host-shell
		# check is delegated to it because of where its two files have to land
		# (reader#1158). `exec_mode=updater` runs the command for real under the
		# environment the updater image sets, so the state and control volumes an
		# assertion reads were written by the wrapper rather than by this stand-in.
		#
		# The environment is scrubbed first, because that is the half of `compose
		# exec` a stand-in most easily gets wrong: what the container sees is the
		# image's ENV plus the -e flags, and nothing the caller happened to be
		# holding. An exec that inherits the whole test environment cannot tell a
		# wrapper that reads a setting from the image from one that only ever saw
		# it because the host had it too. What survives is the harness's own
		# plumbing — PATH to reach these fakes, and FAKE_* because this process is
		# standing in for the daemon, not for the container.
		if [ "$(val exec_mode run)" = "updater" ]; then
			become_updater "$@"
		fi
		case " $* " in
		*" http://backend:8080/health "*)
			if [ "$(val app ok)" = "fail" ]; then
				printf 'wget: server returned error: HTTP/1.1 502 Bad Gateway\n' >&2
				exit 1
			fi
			exit 0
			;;
		esac
		_outfile="$S/exec-out"
		if [ "$_wantjson" = "1" ]; then _outfile="$S/exec-out-json"; fi
		if [ -f "$_outfile" ]; then cat "$_outfile"; fi
		if [ -f "$S/exec-err" ]; then cat "$S/exec-err" >&2; fi
		exit "$(val exec_exit 0)"
		;;
	# `run --rm --no-deps -T <service> <command>`: the alternate-entrypoint seam
	# `remit config save` drives. The export's stdout comes from $S/run-out and
	# its exit code from the scenario. The parse that follows it is `node -e`,
	# which the stand-in runs for real against the wrapper's own stdin — the
	# container's parser is the entire point of that step, and a stand-in
	# answering "valid" from a scenario key would prove nothing about it.
	run)
		_execenv=""
		while [ $# -gt 0 ]; do
			case "$1" in
			-e | --env)
				_execenv="$_execenv $2"
				shift 2
				continue
				;;
			-u | --user | -w | --workdir | -v | --volume | --name | --label | -l | -p | --publish)
				shift 2
				continue
				;;
			-*)
				shift
				continue
				;;
			*)
				shift
				break
				;;
			esac
		done
		if [ "${1:-}" = "node" ] && [ "${2:-}" = "-e" ]; then
			if [ "$(val parse ok)" != "ok" ]; then
				printf 'Error response from daemon: no such image\n' >&2
				exit 125
			fi
			exec node -e "$3"
		fi
		# A one-shot off the updater image, which is where a host-shell recovery
		# has to happen (#275). Unlike `exec` this starts its own container, so
		# it does not need the service to be running — which is the whole reason
		# the recovery takes this seam.
		if [ "${1:-}" = "remit" ] && [ "$(val exec_mode run)" = "updater" ]; then
			become_updater "$@"
		fi
		if [ -f "$S/run-out" ]; then cat "$S/run-out"; fi
		if [ -f "$S/run-err" ]; then cat "$S/run-err" >&2; fi
		exit "$(val run_exit 0)"
		;;
	start)
		for _s in "$@"; do
			if up_refuses "$_s"; then exit 1; fi
			started "$_s"
			: >"$S/up-$_s"
		done
		exit 0
		;;
	restart)
		for _s in "$@"; do
			case "$_s" in
			-*) ;;
			*) started "$_s" ;;
			esac
		done
		exit 0
		;;
	# `rm --force --stop <service>`: the container goes, not just its process.
	# The wrapper uses it to take a profile service out of the deployment rather
	# than leave a stopped one behind, and a stand-in that only forgot the `up`
	# marker would report that container as still existing — which is exactly the
	# state the wrapper is avoiding.
	rm)
		for _a in "$@"; do
			case "$_a" in
			-*) continue ;;
			esac
			rm -f "$S/up-$_a"
			_rmcid=$(cat "$S/cid-$_a" 2>/dev/null || printf '')
			if [ -n "$_rmcid" ]; then rm -f "$S/svc-$_rmcid"; fi
			rm -f "$S/cid-$_a"
		done
		exit 0
		;;
	*) exit 0 ;;
	esac
}

inspect_cmd() {
	_fmt=""
	_cid=""
	while [ $# -gt 0 ]; do
		case "$1" in
		-f | --format)
			_fmt=$2
			shift 2
			;;
		-*) shift ;;
		*)
			_cid=$1
			shift
			;;
		esac
	done
	_svc=$(svc_of "$_cid")
	case "$_fmt" in
	*RestartCount*)
		# Zero on the first read per service, so the gate's baseline is taken
		# before any simulated crash loop shows up.
		_seen="$S/rc-$_svc"
		if [ -f "$_seen" ]; then
			pick restarts 0
		else
			: >"$_seen"
			printf 0
		fi
		;;
	*StartedAt*) cat "$S/started-$_svc" 2>/dev/null || printf before ;;
	*ExitCode*) pick migrate_exit 0 ;;
	*Health*)
		if [ -f "$S/up-$_svc" ]; then pick health healthy; else printf 'unhealthy'; fi
		;;
	*State.Running*)
		if [ -f "$S/up-$_svc" ]; then printf 'true'; else printf 'false'; fi
		;;
	*State.Status*)
		if [ "$_svc" = "migrate" ]; then
			printf 'exited'
		elif [ -f "$S/up-$_svc" ]; then
			printf 'running'
		else
			printf 'exited'
		fi
		;;
	*) printf '' ;;
	esac
	printf '\n'
	exit 0
}

run_cmd() {
	_script=""
	_probe=0
	_detached=0
	_entry=""
	_image=""
	_wantimage=0
	_statesrc=""
	_bindsrc=""
	FR_SQLITE=""
	FR_STATE=""
	FR_SNAPLIB=""
	# The helper container's script is the last argument after -c; the -v
	# arguments name the host paths real-database mode rewrites container paths to.
	_prev=""
	for _a in "$@"; do
		case "$_a" in
		container:*) _probe=1 ;;
		-d) _detached=1 ;;
		esac
		# The image is the operand right after the entrypoint's value, and which
		# one it is matters: alpine has to apk-install sqlite over the network,
		# the updater's own image bakes it in (reader#1158).
		if [ "$_wantimage" = "1" ]; then
			_image=$_a
			_wantimage=0
		fi
		if [ "$_prev" = "--entrypoint" ]; then
			_entry=$_a
			_wantimage=1
		fi
		if [ "$_prev" = "-v" ]; then
			_bindsrc=${_a%%:*}
			_cpath=${_a#*:}
			_cpath=${_cpath%:ro}
			case "$_cpath" in
			/data/sqlite) FR_SQLITE=${_a%%:*} ;;
			/state) FR_STATE=${_a%%:*} ;;
			/snapshot-db.sh) FR_SNAPLIB=${_a%%:*} ;;
			esac
			case "$_cpath" in
			/state) _statesrc=${_a%%:*} ;;
			esac
		fi
		if [ "$_prev" = "-c" ]; then _script=$_a; fi
		_prev=$_a
	done
	# The queues.json check, answered by the sidecar's own loader. Only the queue
	# image carries the command. After the loop above, $_prev is the last argument.
	case " $* " in
	*" check-queues.mjs "*)
		log "run queues-check image=$_image"
		case "$_image" in
		*/queue-sidecar:*) ;;
		*)
			printf "Error: Cannot find module 'check-queues.mjs'\n" >&2
			exit 1
			;;
		esac
		exec node -e 'import(process.argv[1]).then((m) => m.loadQueuesConfig(process.argv[2]))' \
			"$FAKE_QUEUES_LOADER" "$_statesrc${_prev#/state}"
		;;
	esac
	if [ "$_probe" = "1" ]; then
		log "run probe entrypoint=$_entry"
		_pv=$(pick probe ok)
		# hang models the reader#284 ghost: a probe container that never returns.
		# The wrapper's timeout is what has to end it, so the fake just blocks (with
		# its fds detached, so nothing waiting on this run's output blocks with it).
		if [ "$_pv" = "hang" ]; then
			sleep "${FAKE_PROBE_HANG:-8}" >/dev/null 2>&1
			exit 1
		fi
		if [ "$_pv" = "ok" ]; then exit 0; fi
		exit 1
	fi
	# The detached one-shot that recreates the updater (reader#291): it drives
	# compose rather than a volume, so it is matched by its script, not a mount.
	case "$_script" in
	*"up -d updater"*)
		log "run updater-recreate detached=$_detached entrypoint=$_entry statesrc=$_statesrc"
		exit 0
		;;
	esac
	# The bind-identity probe (reader#272): the wrapper writes a marker into the
	# deployment directory and reads it back through the daemon at the same path.
	# `src=` records the bind source it handed the daemon so a test can assert it
	# is absolute. mount_identity=broken models a mount that is not the host path —
	# the helper sees a different directory, so the marker never comes back.
	case "$_script" in
	*remit-mount-identity*)
		log "run identity src=$_bindsrc"
		[ "$(pick mount_identity ok)" = "broken" ] && exit 0
		eval "$_script"
		exit 0
		;;
	esac
	# The snapshot prune (reader#1071), which runs in the helper because the
	# snapshots directory was made there. It is run for real against the
	# directory the -v named, so a test reads what actually survived.
	#
	# The helper is root, and no mode bit on the volume stops root. The stand-in
	# is one unprivileged uid, so root's reach is modelled where the wrapper
	# claims it: the snapshot's chown of the snapshots parent, below. Nothing is
	# repaired here — a prune that meets a directory an older release left
	# unwritable has to fail the way reader#1071 did.
	case "$_script" in
	*remit-prune-snapshots*)
		log "run prune-snapshots src=$_statesrc"
		printf '%s' "$_script" | sed -e "s#/state#$_statesrc#g" | sh
		exit $?
		;;
	esac
	# `remit status` reading the update record off the updater's state volume
	# (reader#573): one flat file, answered from the directory the -v named.
	case "$_script" in
	"cat /state/"*)
		log "run state-read src=$_statesrc"
		printf '%s' "$_script" | sed -e "s#/state#$_statesrc#g" | sh
		exit $?
		;;
	esac
	case "$_script" in
	"rm -f /state/breadcrumb")
		rm -f "$_statesrc/breadcrumb"
		exit 0
		;;
	esac
	# The Caddy check, run for real on the staged set; `caddy_adapt=fail` is a set Caddy refuses.
	case "$_script" in
	*"caddy adapt"*)
		log "run caddy-validate image=$_image src=$_statesrc"
		# Only a Caddy image has /etc/caddy; any other image refuses the first copy.
		case "$_image" in
		caddy:*) ;;
		*)
			printf "cp: can't create '/etc/caddy/routes.caddy': No such file or directory\n" >&2
			exit 1
			;;
		esac
		# A fresh /etc/caddy per run, holding only what the script copies in. Every
		# `import /etc/caddy/<file>` in a mode file has to find its file there,
		# as in the real container.
		rm -rf "$S/etc-caddy"
		mkdir -p "$S/etc-caddy"
		{
			printf 'ETC_CADDY=%s\n' "$S/etc-caddy"
			# shellcheck disable=SC2016 # the helper's own text, expanded by the sh it is piped to
			printf '%s\n' \
				'caddy() {' \
				'	_cfg=$5' \
				'	for _imp in $(sed -n "s#^import /etc/caddy/##p" "$_cfg"); do' \
				'		[ -f "$ETC_CADDY/$_imp" ] || { printf "{\"level\":\"error\",\"msg\":\"File to import not found: /etc/caddy/%s, at %s\"}\n" "$_imp" "$_cfg" >&2; exit 1; }' \
				'	done' \
				"	[ \"$(val caddy_adapt ok)\" = ok ] || { printf 'Error: adapting config using caddyfile\\n' >&2; exit 1; }" \
				'}'
			printf '%s' "$_script" | sed -e "s#/state#$_statesrc#g" -e "s#/etc/caddy#$S/etc-caddy#g"
		} | sh
		exit $?
		;;
	esac
	{
		printf -- '--- volume script ---\n'
		printf '%s\n' "$_script"
	} >>"$S/volume-scripts"
	case "$_script" in
	*"if [ -s /data/sqlite/"*)
		# Whether the volume holds a database, which is what routes a stopped stack
		# between the plain and the atomic path. 0 is a database, 3 an empty volume,
		# and any other status a probe that never ran — `data_probe=fail` is that
		# reading, 125 being what docker exits when the run itself fails. Real-
		# database mode answers from the seeded directory; without one there is no
		# database anywhere, so the volume is empty.
		log "run data-probe sqlite=$FR_SQLITE"
		if [ "$(val data_probe ok)" = "fail" ]; then exit 125; fi
		if [ "${FAKE_REAL_DB:-0}" = "1" ]; then
			_dp=0
			exec_real "$_script" || _dp=$?
			exit "$_dp"
		fi
		exit 3
		;;
	*__drizzle_migrations*)
		log "run schema-read image=$_image"
		if [ "${FAKE_REAL_DB:-0}" = "1" ]; then
			exec_real "$_script"
			exit $?
		fi
		printf '%s' "$(pick current_schema "")"
		exit 0
		;;
	*copy_db*)
		# The mount source is part of what a snapshot is: a helper that binds the
		# wrong volume writes a snapshot of an empty database and reports success.
		log "run snapshot sqlite=$FR_SQLITE"
		if [ -f "$S/hang-snapshot" ]; then sleep 30; fi
		if [ "$(val snapshot ok)" != "ok" ]; then exit 1; fi
		# The one place the helper's rootness is modelled. The snapshot chowns the
		# snapshots parent so a directory an older release left root-owned is
		# repaired by the next update (reader#1071); a chown is a no-op under this
		# stand-in's single uid, so write is restored instead — and only when the
		# script actually chowns the parent, so a release that drops that line
		# leaves the prune below meeting the EACCES the operator met.
		# shellcheck disable=SC2016 # the helper script's literal text, not an expansion
		_parent_chown='chown "$own" /state/snapshots'
		case "$_script" in
		*"$_parent_chown"*)
			chmod u+rwx "$_statesrc/snapshots" 2>/dev/null || true
			;;
		esac
		# This run's own snapshot directory, which the prune has to keep.
		_snapdir=$(printf '%s\n' "$_script" | sed -n 's#^snap=/state/snapshots/##p' | sed -n 1p)
		if [ -n "$_snapdir" ]; then
			mkdir -p "$_statesrc/snapshots/$_snapdir"
		fi
		if [ "${FAKE_REAL_DB:-0}" = "1" ]; then exec_real "$_script" || exit 1; fi
		exit 0
		;;
	*)
		log "run restore"
		if [ "$(val restore ok)" != "ok" ]; then exit 1; fi
		if [ "${FAKE_REAL_DB:-0}" = "1" ]; then exec_real "$_script" || exit 1; fi
		: >"$S/restored"
		exit 0
		;;
	esac
}

case "${1:-}" in
compose)
	shift
	compose_cmd "$@"
	;;
inspect)
	shift
	inspect_cmd "$@"
	;;
run)
	shift
	run_cmd "$@"
	;;
volume)
	# How the wrapper asks whether this deployment has an updater volume at all,
	# and then whether the daemon answered at all. `updater_volume=absent` is the
	# box that never had one, where the record beside .env is the only one there
	# is; `unreachable` is a daemon that refuses both, which is not an answer
	# either way and must not read as "no volume".
	shift
	log "volume $*"
	if [ "$(val updater_volume present)" = "unreachable" ]; then exit 1; fi
	case "${1:-}" in
	ls)
		if [ "$(val volume_ls ok)" = "fail" ]; then exit 1; fi
		cat "$S/volumes-kept" 2>/dev/null || true
		for _v in $(val other_volumes ""); do printf '%s\n' "$_v"; done
		exit 0
		;;
	rm)
		case " $(val held_volumes "") " in
		*" ${2#remit_} "*)
			printf 'Error response from daemon: remove %s: volume is in use\n' "$2" >&2
			exit 1
			;;
		esac
		printf '%s\n' "${2#remit_}" >>"$S/volumes-removed"
		exit 0
		;;
	inspect)
		if [ "${2:-}" = "-f" ]; then
			case " $(val foreign_volumes "") " in
			*" ${4#remit_} "*) printf 'other\n' ;;
			*) printf '\n' ;;
			esac
			exit 0
		fi
		;;
	esac
	if [ "$(val updater_volume present)" = "absent" ]; then exit 1; fi
	exit 0
	;;
# The images on the box, one `repository:tag` per line. `image_rm=fail` is a
# daemon that removes none of them.
image)
	log "$*"
	case "$2" in
	ls) sort -u "$S/images" ;;
	rm)
		shift 2
		if [ "$(val image_rm ok)" = "fail" ]; then
			printf 'Error response from daemon: conflict\n' >&2
			exit 1
		fi
		printf '%s\n' "$@" | grep -vxFf - "$S/images" >"$S/images.left" || true
		mv "$S/images.left" "$S/images"
		;;
	esac
	;;
ps)
	log "$*"
	case " $* " in
	*" {{.Image}} "*) printf '%s\n' "$(val used_images "")" | tr ' ' '\n' ;;
	*com.docker.compose.service=*) cat "$S/cid-${*##*com.docker.compose.service=}" ;;
	esac
	;;
stop)
	log "$*"
	shift
	for _c in "$@"; do
		case " $(val stop_leaves "") " in
		*" $(svc_of "$_c") "*) ;;
		*) rm -f "$S/up-$(svc_of "$_c")" ;;
		esac
	done
	;;
version)
	log "$*"
	if [ "$(val engine 27.5.1)" = "none" ]; then exit 1; fi
	printf '%s\n' "$(val engine 27.5.1)"
	;;
network)
	log "$*"
	if [ -n "$(val network_left "")" ]; then printf 'network %s\n' "$(val network_left "")"; fi
	exit 0
	;;
*)
	log "docker $*"
	exit 0
	;;
esac
