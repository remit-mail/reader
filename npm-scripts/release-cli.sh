#!/usr/bin/env bash
# Puts the install script and the programs of the remit command line on the GitHub
# release `cli`, in the place of the ones that are there.
#
# The release stays a pre-release. GitHub never takes one of those as the latest release,
# and that is where running servers look for their update.
#
# The install script is the only file with a fixed name, and it holds the names of its own
# programs. So the programs go first, and one new name for the script then switches
# everybody over.
#
# Usage: bash npm-scripts/release-cli.sh <folder with install.sh and the programs>
set -euo pipefail

cd "$1"
RELEASE=cli
programs=(remit-*)

if ! gh release view "$RELEASE" --json tagName >/dev/null; then
	gh release create "$RELEASE" install.sh "${programs[@]}" \
		--prerelease --latest=false \
		--title "The remit command line" --notes-file - <<-'NOTES'
			The newest `remit` command line for Linux and macOS. Each change replaces these files.

			```
			curl -fsSL https://github.com/remit-mail/reader/releases/download/cli/install.sh | sh
			```

			`remit --version` says which one you have, and `remit upgrade` gets the newest.
		NOTES
	exit
fi

there() {
	gh release view "$RELEASE" --json assets --jq ".assets[] | $1"
}

# An upload that broke off leaves a file that isn't `uploaded`.
whole=$(there 'select(.state == "uploaded") | .name')
for program in "${programs[@]}"; do
	grep -qxF "$program" <<<"$whole" || gh release upload "$RELEASE" "$program" --clobber
done

cp install.sh install-new.sh
gh release upload "$RELEASE" install-new.sh --clobber
script=$(there 'select(.name == "install-new.sh") | .apiUrl')
if grep -qxF install.sh <<<"$whole"; then
	gh release delete-asset "$RELEASE" install.sh --yes
fi
gh api --method PATCH "$script" -f name=install.sh --silent

# What isn't in the folder belongs to an older version.
files=$(there .name)
for file in $files; do
	[ -e "$file" ] || gh release delete-asset "$RELEASE" "$file" --yes
done
