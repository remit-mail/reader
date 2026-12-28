#!/usr/bin/env bash
# Bring up the source-built e2e stack and wait until it serves traffic.
#
# Same deployment shape as `npm run e2e:up`, assembled from the worktree instead
# of from published images, and exporting the same E2E_* coordinates — so
# `npm run e2e:test` runs the same specs against either one.
set -euo pipefail

# shellcheck source=./e2e-dev-compose.sh
source "$(dirname "${BASH_SOURCE[0]}")/e2e-dev-compose.sh"

# A leftover stack from an interrupted or failed run would hold the ports and,
# worse, serve the previous run's database. Its containers go too, or a failed
# `up` leaves them holding the slot's ports and the next `up` refuses to start.
e2e_dev_teardown

e2e_dev_install_env
e2e_dev_require_free_ports "$E2E_HTTP_PORT" "$E2E_IMAP_PORT" \
	"$E2E_IMAP_NAMED_TRASH_PORT" "$E2E_SMTP_PORT" "$E2E_SMTP_HTTP_PORT" \
	"$E2E_SMTP_REJECT_PORT" "$E2E_SMTP_REJECT_HTTP_PORT" \
	"$SERVER_PORT" "$QUEUE_SIDECAR_PORT" \
	"$E2E_MCP_PORT" "$E2E_GOOGLE_PORT" "$E2E_MICROSOFT_PORT" \
	"$E2E_MICROSOFT_IMAP_PORT" "$E2E_MICROSOFT_SMTP_PORT"
mkdir -p "$STORAGE_LOCAL_PATH"

echo "e2e-dev: starting both dovecots and both mailpits"
e2e_dev_compose up -d --wait --wait-timeout 120

# The services that answer no URL, so the check further down is all there is.
quiet=(imap-worker smtp-worker account-worker)
# The stand-ins are gone where CI runs the stack without the providers.
if [ -d "$REPO_ROOT/packages/fake-google" ]; then
	echo "e2e-dev: starting the stand-in for Google"
	e2e_dev_start google env PORT="$E2E_GOOGLE_PORT" \
		npm --prefix "$REPO_ROOT" start -w @remit/fake-google
	quiet+=(google)
fi
if [ -d "$REPO_ROOT/packages/fake-microsoft" ]; then
	echo "e2e-dev: starting the stand-in for Microsoft, with its mail in dovecot"
	e2e_dev_start microsoft env PORT="$E2E_MICROSOFT_PORT" \
		IMAP_PORT="$E2E_MICROSOFT_IMAP_PORT" SMTP_PORT="$E2E_MICROSOFT_SMTP_PORT" \
		MAIL_STORE_HOST=127.0.0.1 MAIL_STORE_PORT="$E2E_IMAP_PORT" \
		MAIL_STORE_PASSWORD="$E2E_IMAP_PASSWORD" \
		npm --prefix "$REPO_ROOT" start -w @remit/fake-microsoft
	quiet+=(microsoft)
fi

echo "e2e-dev: starting the queue"
e2e_dev_start queue npm --prefix "$REPO_ROOT" run start -w @remit/queue-sidecar
e2e_dev_wait_for queue "http://127.0.0.1:${QUEUE_SIDECAR_PORT}/health" 60

# One migrator, ordered first, exactly as the compose stack's `migrate` one-shot
# runs before any app container — and the same artifact: the migrator imports its
# SQL as text, which only esbuild resolves, so this bundles the entrypoint the
# backend image bakes rather than running a second copy of it. Its drizzle
# folders are relative to deploy/vps, which is where the script runs it.
echo "e2e-dev: applying migrations"
npm --prefix "$REPO_ROOT" run e2e:dev:migrate

echo "e2e-dev: starting the backend and the workers"
e2e_dev_start backend npm --prefix "$REPO_ROOT" run serve -w @remit/backend
# Google calls only an https address when a calendar changed, and this stack has
# none. This worker asks for those calls, and the stand-in sends the ones for this
# address to the app (packages/e2e/src/google.ts).
e2e_dev_start imap-worker env PUBLIC_ORIGIN=https://remit.test \
	npm --prefix "$REPO_ROOT" run dev -w @remit/imap-worker
e2e_dev_start smtp-worker npm --prefix "$REPO_ROOT" run dev -w @remit/smtp-worker
e2e_dev_start account-worker npm --prefix "$REPO_ROOT" run dev -w @remit/account-worker
e2e_dev_wait_for backend "http://127.0.0.1:${SERVER_PORT}/health" 90
e2e_dev_require_running "${quiet[@]}"

# The connector starts while the web client builds, so the two share the wait.
echo "e2e-dev: starting the assistant connector and the web client"
npm --prefix "$REPO_ROOT" run build -w @remit/mcp-server
e2e_dev_start mcp npm --prefix "$REPO_ROOT" run start -w @remit/mcp-server
# Built the way it ships. Under the stack's own NODE_ENV=development vite bundles
# React's development build, which mounts every new part of the page twice, so the
# app asks twice for what it asks for once in real use.
e2e_dev_start web env NODE_ENV=production \
	npm --prefix "$REPO_ROOT" run start -w @remit/web -- \
	--port "$E2E_HTTP_PORT" --host 127.0.0.1 --strictPort
e2e_dev_wait_for mcp "http://localhost:${E2E_MCP_PORT}/.well-known/oauth-protected-resource" 90
e2e_dev_wait_for web "http://localhost:${E2E_HTTP_PORT}/config.js" 120

echo "e2e-dev: stack is up at http://localhost:${E2E_HTTP_PORT}"
