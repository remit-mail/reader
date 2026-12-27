#!/usr/bin/env bash
# Run the black-box suite against an already-running e2e stack.
#
# Installs only what the suite needs (Playwright, an IMAP client and the
# generated API client in build/, which `make` writes); the monorepo is not
# installed for this.
set -euo pipefail

# shellcheck source=./e2e-compose.sh
source "$(dirname "${BASH_SOURCE[0]}")/e2e-compose.sh"
# shellcheck source=./e2e-suite.sh
source "$(dirname "${BASH_SOURCE[0]}")/e2e-suite.sh"
# shellcheck source=./lib/playwright-browser.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/playwright-browser.sh"

# The running stack's own configuration is the suite's configuration, so the two
# cannot point at different ports. Each lane's `up` writes a generated env and
# its `down` deletes it, so whichever file is present names the stack that is
# actually running: the source-built lane's first, then the image lane's, then
# the image lane's committed template as the last resort. A generated file is
# preferred over a template because it carries any override the caller applied;
# later assignments in it win, which is how those overrides take effect.
#
# Only the E2E_* keys are exported — the rest configures the stack, and one of
# them (NODE_ENV=production) would change how npm installs below. E2E_STACK
# rides along on that prefix, which is how a spec learns which deployment it is
# looking at (packages/e2e/src/stack.ts).
env_source="$DEPLOY_DIR/e2e.env"
[ -f "$DEPLOY_DIR/.env" ] && env_source="$DEPLOY_DIR/.env"
[ -f "$REPO_ROOT/.remit/e2e-dev/.env" ] && env_source="$REPO_ROOT/.remit/e2e-dev/.env"
# A Remit that no lane here started has an address of its own in E2E_ORIGIN.
[ -n "${E2E_ORIGIN:-}" ] && env_source="$E2E_DIR/stage/stage.env"
while IFS= read -r line; do
	export "${line?}"
done < <(grep -E '^E2E_[A-Z_]+=' "$env_source")

e2e_install

# `--only-shell` fetches the headless shell and not the full Chrome build. The
# suite never runs headed, and the shell is a fraction of the download.
playwright_install ./node_modules/.bin/playwright chromium --only-shell

# The log of a workflow is public, and what a test prints holds mail and logins. So
# only the lines of src/public-reporter.ts, on descriptor 3, get there.
if [ -n "${E2E_ORIGIN:-}" ] && [ -n "${CI:-}" ]; then
	exec 3>&1 >/dev/null 2>&1
fi
exec ./node_modules/.bin/playwright test "$@"
