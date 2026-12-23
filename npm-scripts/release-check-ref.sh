#!/usr/bin/env bash
# Refuses a Release run on anything but a vX.Y.Z tag that has no published
# release yet. The workflow can be started by hand on any branch or tag, and
# another tag, or a branch that looks like one, would get as far as `:latest`.
#
# Environment:
#   GITHUB_REF  full ref of the run (e.g. refs/tags/v1.4.1). Set by Actions.
#   GH_TOKEN    token that reads the releases.
set -euo pipefail

REF="${GITHUB_REF:?GITHUB_REF is required (e.g. refs/tags/v1.4.1)}"

if ! [[ "$REF" =~ ^refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo "release: ${REF} is not a vX.Y.Z tag; nothing is released from it" >&2
	exit 1
fi

TAG="${REF#refs/tags/}"
published="$(gh release list --exclude-drafts --limit 1000 --json tagName \
	--jq ".[].tagName | select(. == \"${TAG}\")")"
if [ -n "$published" ]; then
	echo "release: ${TAG} is already published; cut the next version instead" >&2
	exit 1
fi

echo "release: ${TAG} has no published release yet"
