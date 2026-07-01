#!/usr/bin/env bash
# live-delete.sh — delete couch-sitter docs THROUGH the mycouch worker so
# connected clients update LIVE (no refresh needed).
#
# Why: raw `UPDATE documents SET deleted=1` via `wrangler d1 execute` skips the
# worker's notify_change() → the Hub never broadcasts → open tabs only catch up
# on refresh. Going through `DELETE /:db/:id` runs the real LWW tombstone AND
# fans out a `change` frame on the null-tenant scope; the admin console
# (subscribed to `<db>:__null__`) turns it into a `db-sync-change` event and
# reloads its lists (see app.js). `delete_doc` has no ownership gate, so the
# dev key can clean up docs owned by any identity.
#
# Usage (run in Git Bash):
#   scripts/live-delete.sh <db_id> <doc_id> [<doc_id> ...]
#   scripts/live-delete.sh couch-sitter user_abc tenant_xyz
#
# Requires: python on PATH (for sign.py's Schnorr signing) + wrangler + the
# Cloudflare creds env. Env overrides: MYCOUCH_URL, MYCOUCH_RS_DIR, CF_ENV.
set -euo pipefail
[ $# -ge 2 ] || { echo "usage: $0 <db_id> <doc_id...>" >&2; exit 2; }
DB_ID="$1"; shift

WORKER="${MYCOUCH_URL:-https://mycouch.throbbing-heart-1d51.workers.dev}"
RSDIR="${MYCOUCH_RS_DIR:-/c/github/mycouch-rs}"     # holds scripts/sign.py + workers/mycouch
ENVFILE="${CF_ENV:-/c/github/cf-migration/.env}"
WRDIR="$RSDIR/workers/mycouch"

[ -f "$ENVFILE" ] && { set -a; . "$ENVFILE"; set +a; }

# live version of a doc via D1 (empty string if missing / already deleted)
verof() {
  (cd "$WRDIR" && wrangler d1 execute mycouch --remote --json \
     --command "SELECT version FROM documents WHERE db_id='$DB_ID' AND doc_id='$1' AND deleted=0;" 2>/dev/null) \
  | python -c "import sys,json,re;m=re.search(r'\[.*\]',sys.stdin.read(),re.S);r=(json.loads(m.group(0))[0]['results'] if m else []);print(r[0]['version'] if r else '')"
}

rc=0
for doc in "$@"; do
  v="$(verof "$doc")"
  if [ -z "$v" ]; then echo "SKIP  $doc (not found or already deleted)"; continue; fi
  url="$WORKER/$DB_ID/$doc?ifVersion=$v"
  # sign.py signs the MNA1 envelope for this exact URL+method and curls it.
  ( cd "$RSDIR" && python scripts/sign.py DELETE "$url" ) >/dev/null 2>&1 || true
  # authoritative check: the doc should now be tombstoned
  if [ -z "$(verof "$doc")" ]; then
    echo "OK    $doc (v$v) -> tombstoned + live broadcast"
  else
    echo "FAIL  $doc -> still live (check auth/ifVersion)"; rc=1
  fi
done
exit $rc
