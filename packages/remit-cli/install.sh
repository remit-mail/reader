#!/bin/sh
# Installs the newest remit command line, on Linux and macOS:
#
#   curl -fsSL https://github.com/remit-mail/reader/releases/download/cli/install.sh | sh
#
# It goes in ~/.local/bin, or for root in /usr/local/bin. To choose the file yourself:
#
#   curl -fsSL https://github.com/remit-mail/reader/releases/download/cli/install.sh |
#     sh -s -- ~/bin/remit
#
# `remit upgrade` runs this script too, for the file it was started from.
#
# .github/workflows/release-cli.yml fills in PROGRAMS. Each name there ends with the SHA-256
# of that program, so this script and the programs it belongs to can't get mixed up.
set -eu

RELEASE="${REMIT_RELEASE:-https://github.com/remit-mail/reader/releases/download/cli}"
PROGRAMS="@PROGRAMS@"

die() {
	printf '%s\n' "$*" >&2
	exit 1
}

checksum() {
	if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi <"$1" | cut -d ' ' -f 1
}

# The server's own command is a script that is called remit too, and it runs this program.
refuse_server_command() {
	[ "$(head -c 2 "$1" 2>/dev/null)" = "#!" ] || return 0
	die "On this computer, $1 manages your remit server, and the command line is part of it.
You need nothing else, so nothing was installed. Sign in with: remit login <address of your remit server>
If it doesn't know that command, bring the server up to date first: remit update"
}

# Makes the shell of this person find the program, from the next terminal on.
add_to_path() {
	case ":$PATH:" in *":$folder:"*) return 0 ;; esac
	line="export PATH=\"$folder:\$PATH\""
	profile=$HOME/.profile
	case "$(uname -s) ${SHELL:-}" in
	*/zsh) profile=${ZDOTDIR:-$HOME}/.zshrc ;;
	*/fish) profile=${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish ;;
	Linux*/bash) profile=$HOME/.bashrc ;;
	*/bash) [ ! -f "$HOME/.bash_profile" ] || profile=$HOME/.bash_profile ;;
	esac
	if ! grep -qsF "$line" "$profile"; then
		mkdir -p "$(dirname "$profile")"
		printf '\n%s\n' "$line" >>"$profile" ||
			die "Your shell can't find it yet. Add this line to $profile: $line"
	fi
	printf 'Open a new terminal to use it. To use it in this one, run this first:\n  %s\n' "$line"
}

# The new one arrives next to its place, so that the last step is one rename. Until then the
# old one is whole.
replace() {
	new=$target.$$
	trap 'rm -f "$new"' EXIT
	trap 'exit 1' HUP INT TERM
	{ mkdir -p "$folder" && touch "$new"; } ||
		die "You can't write in $folder. Nothing has changed. Try again with sudo."
	echo "Downloading the newest remit command line."
	curl -fsSL -o "$new" "$RELEASE/$file" ||
		die "The download didn't finish. Nothing has changed."
	[ "$(checksum "$new")" = "${file##*-}" ] ||
		die "The file that arrived isn't the one that was released. Nothing has changed."
	chmod 755 "$new"
	version=$("$new" --version) ||
		die "The newest one doesn't start on this computer. Nothing has changed."
	mv -f "$new" "$target"
	echo "$version is in $target"
}

# In a function, so that a script that arrives in part does nothing.
main() {
	system="$(uname -s)-$(uname -m)"
	file=
	for name in $PROGRAMS; do
		case $name in "remit-$system-"*) file=$name ;; esac
	done
	[ -n "$file" ] || die "There is no remit command line for this kind of computer ($system)."

	target=${1:-}
	if [ -z "$target" ]; then
		target=$HOME/.local/bin/remit
		[ "$(id -u)" != 0 ] || target=/usr/local/bin/remit
		folder=$(dirname "$target")
		found=$(command -v remit || true)
		if [ -n "$found" ] && [ "$found" != "$target" ]; then
			refuse_server_command "$found"
			die "The remit command line is already in $found. For the newest one: remit upgrade"
		fi
	fi
	[ ! -d "$target" ] || target=${target%/}/remit
	folder=$(dirname "$target")
	refuse_server_command "$target"

	if [ ! -f "$target" ]; then
		replace
		echo "Sign in with: ${target##*/} login <address of your remit server>"
	elif [ "$(checksum "$target")" != "${file##*-}" ]; then
		replace
		# The Keychain knows a program by its content, so every version is a stranger to it.
		if [ "$(uname -s)" = Darwin ]; then
			echo "If macOS asks whether it may use your sign-in, choose Always Allow."
		fi
	else
		echo "This is the newest one already: $("$target" --version)"
	fi
	[ $# != 0 ] || add_to_path
}

main "$@"
