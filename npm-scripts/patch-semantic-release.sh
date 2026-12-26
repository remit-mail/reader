#!/usr/bin/env bash
# Lets a Publish finish when main moves on during it.
#
# Before each package, semantic-release tries out a push to main. When main has
# moved on, that push is refused, and the package is left out as `no release` in
# a run that ends green. A run releases its own commit and the `publish` queue
# keeps the next run waiting, so nothing stands in its way: the trial push gets
# --force, which sends nothing because of --dry-run. When it is refused for
# another reason, the run now fails.
#
# The greps stop the run before any tag when an update of semantic-release
# changes these lines. check-publish-main-moves.mjs finds that in the pull
# request of the update.
set -euo pipefail
cd node_modules/semantic-release

trial='"push", "--dry-run", "--no-verify"'
behind='!(await isBranchUpToDate([^)]*))'
grep -q "$trial" lib/git.js
grep -q "$behind" index.js
sed -i "s/$trial/\"push\", \"--dry-run\", \"--force\", \"--no-verify\"/" lib/git.js
sed -i "s/$behind/false/" index.js
