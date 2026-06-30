#!/usr/bin/env bash
# Local dev server for couch-sitter (the admin console).
#
# Couch-sitter has no Pages project / custom domain — it's local-only per
# E.14a's "couch-sitter local-only" decision. This script binds to the
# deployed `mycouch` worker via the service binding declared in
# `wrangler.toml` (`experimental_remote = true`), so no parallel
# `wrangler dev` shell is needed.
#
# Usage:
#   ./cli.sh           # default port 8788
#   ./cli.sh 8790      # override port
#
# IPv6 quirk on the dev workstation: wrangler may fail 1–3 times with a
# bogus "fetch failed". This script retries automatically. See
# `cf-migration/AGENTS.md`.

set -euo pipefail
cd "$(dirname "$0")"

PORT="${1:-8788}"
MAX_ATTEMPTS=5

for attempt in $(seq 1 $MAX_ATTEMPTS); do
    echo "▶ Attempt $attempt/$MAX_ATTEMPTS: wrangler pages dev . --port=$PORT"
    if wrangler pages dev . --port="$PORT"; then
        exit 0
    fi
    echo "⚠ wrangler exited with failure — retrying (IPv6 black hole?)" >&2
    sleep 2
done

echo "✗ wrangler pages dev failed $MAX_ATTEMPTS times. Set NODE_OPTIONS=--dns-result-order=ipv4first in your shell profile to fix permanently." >&2
exit 1
