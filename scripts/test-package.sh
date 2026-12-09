#!/usr/bin/env bash
# End-to-end smoke test of the built Dopame bundle: unpack the packaged
# runtime, boot PostgreSQL/Redis/PostgREST/ToolJet through the platform listen
# shim and exercise the core workflow (admin signup, workspace, app creation,
# ToolJet DB table creation) plus the migration UI hooks (/__health, toolbar).
# Run after scripts/package-runtime.sh and acdev build.
set -euo pipefail
cd "$(dirname "$0")/.."
for file in .acde/backend/server.js .acde/backend/acde-listen.js .acde/backend/runtime/runtime.tar.gz; do
  [ -f "$file" ] || { echo "missing $file: run scripts/package-runtime.sh and acdev build first"; exit 1; }
done
command -v bun >/dev/null || { echo "bun is required for the packaged backend"; exit 1; }

work=$(mktemp -d)
backend_pid=
cleanup() {
  [ -n "$backend_pid" ] && kill "$backend_pid" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

export ACDE_APP_DATA=$work/data
export ACDE_APP_SOCKETS=$work/sockets
mkdir -p "$ACDE_APP_DATA" "$ACDE_APP_SOCKETS"

bun --preload ./.acde/backend/acde-listen.js .acde/backend/server.js > "$work/backend.log" 2>&1 &
backend_pid=$!

sock=$ACDE_APP_SOCKETS/3000.sock
jar=$work/cookies.txt
api() { curl -sS --unix-socket "$sock" "$@"; }
fail() {
  echo "FAIL: $*"
  tail -n 300 "$work/backend.log"
  exit 1
}

echo "waiting for the packaged backend (first boot unpacks the runtime and runs migrations)"
ready=
for _ in $(seq 1 900); do
  ready=$(api http://localhost/_dopame/ready 2>/dev/null || true)
  case $ready in *'"ready":true'*) break ;; esac
  case $ready in *'"phase":"error"'*) fail "backend reported an error while starting" ;; esac
  kill -0 "$backend_pid" 2>/dev/null || fail "backend exited while starting"
  sleep 2
done
case $ready in *'"ready":true'*) ;; *) fail "backend did not become ready" ;; esac
echo "backend is ready"

echo "checking migration endpoints"
api -f http://localhost/__health | grep -q '"ok":true' || fail "/__health"
api -f http://localhost/__toolbar.js | grep -q 'acde:actions' || fail "/__toolbar.js"
api -f http://localhost/__test >/dev/null || fail "/__test"
api -f http://localhost/__logs >/dev/null || fail "/__logs"

echo "checking the ToolJet web client is served and instrumented"
index=$(api -f http://localhost/)
case $index in *'<!doctype html'*|*'<!DOCTYPE html'*) ;; *) fail "web index" ;; esac
case $index in *'__toolbar.js'*) ;; *) fail "toolbar was not injected into the index" ;; esac

echo "creating the admin user and default workspace"
signup=$(api -f -c "$jar" -X POST http://localhost/api/onboarding/setup-super-admin \
  -H 'content-type: application/json' \
  -d '{"name":"Admin","email":"admin@acde.local","password":"acde-smoke-pass","workspaceName":"Smoke Workspace"}' \
  ) || fail "setup-super-admin"
org_id=$(echo "$signup" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("organization_id") or d.get("current_organization_id"))')
[ -n "$org_id" ] || fail "signup did not return an organization id"
# ToolJet 4.x workspace APIs require the organization UUID in tj-workspace-id.
apiw() { api -H "tj-workspace-id: $org_id" "$@"; }

echo "reading the workspace"
org=$(apiw -f -b "$jar" http://localhost/api/organizations)
org_slug=$(echo "$org" | python3 -c 'import json,sys; o=json.load(sys.stdin)["organizations"][0]; print(o.get("slug") or o["id"])')
echo "workspace: $org_slug ($org_id)"

echo "creating an application"
app=$(apiw -f -b "$jar" -X POST http://localhost/api/apps \
  -H 'content-type: application/json' -d '{"name":"Smoke App","type":"front-end"}')
app_slug=$(echo "$app" | python3 -c 'import json,sys; a=json.load(sys.stdin); a=a.get("app") or a; print(a.get("slug") or a["id"])')
echo "app: $app_slug"

echo "creating a ToolJet DB table"
apiw -f -b "$jar" -X POST "http://localhost/api/tooljet-db/organizations/$org_id/table" \
  -H 'content-type: application/json' \
  -d '{"table_name":"smoke_table","columns":[{"column_name":"id","data_type":"serial","constraints_type":{"is_not_null":false,"is_primary_key":true,"is_unique":false},"configurations":{}},{"column_name":"name","data_type":"character varying","constraints_type":{"is_not_null":false,"is_primary_key":false,"is_unique":false},"configurations":{}}],"foreign_keys":[]}' \
  >/dev/null || fail "create table"

echo "listing ToolJet DB tables"
apiw -f -b "$jar" "http://localhost/api/tooljet-db/organizations/$org_id/tables" | grep -q smoke_table || fail "table list"

echo "checking the app builder route renders"
apiw -f -b "$jar" "http://localhost/$org_slug/apps/$app_slug" | grep -qi '<!doctype html' || fail "app builder page"

echo "restarting the backend on the same data directory"
kill "$backend_pid" 2>/dev/null || fail "failed to stop the backend for the restart test"
for _ in $(seq 1 60); do kill -0 "$backend_pid" 2>/dev/null || break; sleep 1; done
kill -0 "$backend_pid" 2>/dev/null && kill -9 "$backend_pid" 2>/dev/null || true
wait "$backend_pid" 2>/dev/null || true
bun --preload ./.acde/backend/acde-listen.js .acde/backend/server.js >> "$work/backend.log" 2>&1 &
backend_pid=$!
ready=
for _ in $(seq 1 600); do
  ready=$(api http://localhost/_dopame/ready 2>/dev/null || true)
  case $ready in *'"ready":true'*) break ;; esac
  case $ready in *'"phase":"error"'*) fail "backend reported an error after the restart" ;; esac
  kill -0 "$backend_pid" 2>/dev/null || fail "backend exited after the restart"
  sleep 2
done
case $ready in *'"ready":true'*) ;; *) fail "backend did not become ready after the restart" ;; esac
echo "backend is ready after the restart"

echo "verifying login and data survive the restart"
api -f -c "$jar" -X POST http://localhost/api/authenticate \
  -H 'content-type: application/json' \
  -d '{"email":"admin@acde.local","password":"acde-smoke-pass"}' >/dev/null || fail "login after restart"
apiw -f -b "$jar" http://localhost/api/apps | grep -q 'Smoke App' || fail "apps did not survive the restart"
apiw -f -b "$jar" "http://localhost/api/tooljet-db/organizations/$org_id/tables" | grep -q smoke_table || fail "ToolJet DB tables did not survive the restart"
echo "apps and ToolJet DB tables survived the restart"

echo "all smoke checks passed"
