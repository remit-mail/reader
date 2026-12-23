#!/usr/bin/env bash
# Starts the Release workflow on the newest vX.Y.Z tag, unless it has a run
# already. A tag that release-server.yml pushes with GITHUB_TOKEN starts no
# workflow by itself. A tag pushed by hand does, and is left alone here.
#
# With --wait it stays until that run has ended, so releases go out one by one
# and `:latest` never goes back to an older one. A run that failed is no reason
# to stop: a broken release is fixed by the next one.
#
# Usage: npm run release:start [-- --wait]
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

TAG="$(git tag --list 'v[0-9]*' --sort=-v:refname | sed -n 1p)"
if [ -z "$TAG" ]; then
	echo "release: no v tag to start from" >&2
	exit 1
fi

run="$(gh run list --workflow release.yml --branch "$TAG" --limit 1 \
	--json databaseId --jq '.[0].databaseId // empty')"
if [ -z "$run" ]; then
	run="$(gh api --method POST \
		"repos/{owner}/{repo}/actions/workflows/release.yml/dispatches" \
		-f ref="$TAG" -F return_run_details=true --jq .workflow_run_id)"
	echo "release: started Release on ${TAG}"
fi
echo "release: ${TAG} is released by run ${run}"

if [ "${1:-}" = "--wait" ]; then
	gh run watch "$run" --interval 30
fi
