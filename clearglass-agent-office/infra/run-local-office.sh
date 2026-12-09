#!/usr/bin/env bash
# Start the existing Agent Office stack locally. This does not deploy or send anything externally.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
PY="${OFFICE_PYTHON:-python3}"
if [[ ! -x apps/web/node_modules/.bin/next ]]; then
  echo 'Missing console dependencies: cd apps/web && npm ci' >&2
  exit 1
fi
"$PY" -c 'import fastapi, uvicorn'
new_key() { "$PY" -c 'import secrets; print(secrets.token_urlsafe(36))'; }
# Always generate separate local-only credentials; do not inherit external connector keys.
export OFFICE_ENV=production OFFICE_LLM_PROVIDER=offline NEXT_TELEMETRY_DISABLED=1
export OFFICE_AUTO_START="${OFFICE_AUTO_START:-1}"
export OFFICE_OPERATOR_TOKEN="$(new_key)" OFFICE_CONSOLE_PASSPHRASE="$(new_key)" OFFICE_SESSION_SECRET="$(new_key)"
export OFFICE_API_TOKEN="$OFFICE_OPERATOR_TOKEN" OFFICE_API_URL="http://127.0.0.1:8000"
export OFFICE_DB="${OFFICE_LOCAL_DB:-$PWD/var/local-connected.db}"
unset OFFICE_VIEWER_TOKEN OFFICE_CORS_ORIGINS
for ref in ${!OFFICE_SECRET_@}; do unset "$ref"; done
mkdir -p "$(dirname "$OFFICE_DB")"
"$PY" - <<'PY'
import socket
from contextlib import ExitStack
with ExitStack() as cleanup:
    for port in (8000, 3000):
        sock = cleanup.enter_context(socket.socket())
        sock.bind(("127.0.0.1", port))
PY
if [[ ! -f apps/web/.next/BUILD_ID ]]; then (cd apps/web; npm run build); fi
"$PY" -m uvicorn apps.api.main:app --host 127.0.0.1 --port 8000 --workers 1 --no-access-log &
api_pid=$!
trap 'kill "$api_pid" 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM
for _ in {1..50}; do
    curl -fsS http://127.0.0.1:8000/health >/dev/null 2>&1 && break
    kill -0 "$api_pid" || exit 1
    sleep .2
done
curl -fsS http://127.0.0.1:8000/health >/dev/null
printf '\nAgent Office: http://127.0.0.1:3000\nOperator passphrase (local only): %s\n' "$OFFICE_CONSOLE_PASSPHRASE"
printf 'Open Command City and Mission Control. Eligible existing jobs auto-start unless OFFICE_AUTO_START=0.\n\n'
(cd apps/web; exec node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3000) &
web_pid=$!
trap 'kill "$api_pid" "$web_pid" 2>/dev/null || true' EXIT
wait -n "$api_pid" "$web_pid"
