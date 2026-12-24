#!/bin/sh
# Installs the remit command line with the one line of its release, finds it in a new
# terminal, and upgrades an older one. Only for a machine that is thrown away afterwards.
#
# Usage: sh npm-scripts/try-cli-install.sh [address of the release]
set -eux

release=${1:-https://github.com/remit-mail/reader/releases/download/cli}
shell=${SHELL:-/bin/sh}

# With nothing of the terminal that this runs in.
clean() {
	env -i HOME="$HOME" SHELL="$shell" PATH=/usr/local/bin:/usr/bin:/bin REMIT_RELEASE="$release" "$@"
}
in_new_terminal() {
	clean "$shell" -ic "$1"
}

curl -fsSL "$release/install.sh" | clean sh
in_new_terminal 'remit --version'
installed=$(in_new_terminal 'command -v remit')
newest=$(cksum <"$installed")

# Another file that still starts stands in for an older one. macOS only starts a program
# with a signature that is right.
case "$(uname -s)" in
Darwin) codesign --force --sign - --identifier older "$installed" ;;
*) echo older >>"$installed" ;;
esac
[ "$(cksum <"$installed")" != "$newest" ]

in_new_terminal 'remit upgrade'
[ "$(cksum <"$installed")" = "$newest" ]
in_new_terminal 'remit upgrade' | grep 'newest one already'
in_new_terminal 'remit --version'
