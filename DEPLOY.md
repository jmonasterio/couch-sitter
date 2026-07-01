# Couch-Sitter — Deploy & Ops

Operational runbook for couch-sitter and the Cloudflare backend it talks to.
Read this first; it exists so the credential + D1 access story is not
rediscovered every session.

## Architecture (recap)

- **couch-sitter** (this repo) — admin console, **local-only by design**
  (`cli.sh`, `package.json` "local-only"). No Pages project is provisioned.
  Runs via `wrangler pages dev .`; `functions/__api__/[[path]].js` proxies
  `/__api__/*` to the deployed `mycouch` worker.
- **mycouch** — the Rust Cloudflare Worker backend.
  Source: `C:\github\mycouch-rs\workers\mycouch` (worker) +
  `C:\github\mycouch-rs\crates\*` (cf-tenant, cf-d1, cf-auth, cf-wire).
  Live URL: `https://mycouch.throbbing-heart-1d51.workers.dev`.
- **D1** — SQLite-backed store named `mycouch`,
  `database_id = a1cba2b0-a1f3-4012-ba02-a2568633df37`
  (declared in `mycouch-rs\workers\mycouch\wrangler.toml`).

## Cloudflare credentials

Account: `Cloudflare@dejasurf.com's Account`
`CLOUDFLARE_ACCOUNT_ID = 83dfd953af717473fc9fa4da0dc37619`

The API token lives in **`C:\github\cf-migration\.env`** (gitignored, do NOT
copy the value into any tracked file):

```
CLOUDFLARE_API_TOKEN=...
CLOUDFLARE_ACCOUNT_ID=83dfd953af717473fc9fa4da0dc37619
```

Wrangler reads `CLOUDFLARE_API_TOKEN` from the environment automatically — no
`wrangler login` needed. Load it per shell:

```sh
set -a; . /c/github/cf-migration/.env; set +a
wrangler whoami   # confirm: prints the account above
```

## Local run (couch-sitter UI)

```sh
cd /c/github/couch-sitter
./cli.sh           # wrangler pages dev . on :8788 (retries the IPv6 flake)
# or: wrangler pages dev . --port=8788
```
UI at http://127.0.0.1:8788 ; logs to `pdev.log` (gitignored).

## D1 admin recipes

All run from `C:\github\mycouch-rs\workers\mycouch` after loading the env.

Query (read-only is always safe):
```sh
wrangler d1 execute mycouch --remote --json --command "SELECT ..."
```

Backup before any mutation:
```sh
wrangler d1 export mycouch --remote --output mycouch-backup.sql
```

### Data model (for queries)
- `documents(db_id, doc_id, doc_type, tenant_id, body, version, updated_at, deleted)`
  PK `(db_id, doc_id)`. `tenant_id` is denormalized onto every row.
  - Tenant docs: `db_id='couch-sitter', doc_type='tenant'`, `doc_id` = the
    tenant_id; `body` = `{name, description, application_id, owner_user_hash,
    auto_created, created_at}` (all snake_case; `created_at` is epoch ms).
  - couch-sitter metadata doc_types: `tenant`, `user`, `application`, `invitation`.
  - App payload lives under other db_ids (e.g. `roady`: `gig`, `band-info`,
    `equipment`, `gig_type`) carrying the same `tenant_id`.
- `tenant_members(tenant_id, user_hash, role, joined_at)` — membership; the UI's
  `/api/my-tenants` JOINs this, so only tenants you're a member of appear.
- `invitations(invite_id, token_hash, tenant_id, ..., expires_at, redeemed_at)`.
- `change_log(seq, db_id, doc_id, tenant_id, version, deleted, occurred_at)`.

### Field convention — snake_case everywhere (rust-standard)
All couch-sitter-owned doc bodies (`tenant`, `application`, `user`) use
**snake_case** keys end to end — no camelCase, no client translation shim.
`cf-tenant` (`crates/cf-tenant/src/types.rs`) is the canonical tenant shape and
the convention all three apps (couch-sitter, roady, …) read/write. Canonical
bodies:
- **tenant**: `name, description, application_id, owner_user_hash, auto_created, created_at`
- **application**: `name, description, database_name, created_at, updated_at` (+ `deleted_at` when trashed)
- **user**: `name, email, personal_tenant_id, tenant_ids, created_at` (+ `updated_at`/`deleted_at`/`active_tenant_id` as present)

Timestamps: tenant `created_at` is epoch **ms** (i64, from the Rust worker);
app/user `created_at`/`updated_at` are ISO strings. `new Date(...)` handles both.
Reads live in `js/db.js` (`_toLegacy`, the `getAll*`/`get*ByApplication`
helpers) and the `index.html` Alpine bindings; writes in `js/db.js` +
`js/tenant-manager.js`. Alpine *form models* (`newApplication.databaseName`,
`newTenant.*`) stay camelCase — they're transient UI state mapped to snake
bodies at the write boundary; only stored/wire fields are snake.

### Tenant usage classification
"Used" = has application payload. Signals: `payload_docs` (non-metadata docs
with that tenant_id), `member_count`, invites. `auto_created` is always false
(not a signal); tenant `version`/`updated_at` track only doc edits, not activity.

```sh
wrangler d1 execute mycouch --remote --json --command "
WITH tenants AS (SELECT doc_id AS tenant_id, json_extract(body,'\$.name') AS name,
   json_extract(body,'\$.application_id') AS app_id, updated_at
   FROM documents WHERE db_id='couch-sitter' AND doc_type='tenant' AND deleted=0),
payload AS (SELECT tenant_id, COUNT(*) AS payload_docs, MAX(updated_at) AS last_doc_at
   FROM documents WHERE deleted=0 AND doc_type NOT IN ('tenant','user','application','invitation')
   AND tenant_id IS NOT NULL GROUP BY tenant_id),
members AS (SELECT tenant_id, COUNT(*) AS member_count FROM tenant_members GROUP BY tenant_id),
inv AS (SELECT tenant_id,
   SUM(CASE WHEN redeemed_at IS NULL AND expires_at > strftime('%s','now')*1000 THEN 1 ELSE 0 END) AS pending_invites,
   COUNT(*) AS total_invites FROM invitations GROUP BY tenant_id)
SELECT t.tenant_id, t.name, COALESCE(p.payload_docs,0) payload_docs,
   COALESCE(m.member_count,0) member_count, COALESCE(i.pending_invites,0) pending_invites,
   COALESCE(i.total_invites,0) total_invites, t.updated_at
FROM tenants t LEFT JOIN payload p ON p.tenant_id=t.tenant_id
LEFT JOIN members m ON m.tenant_id=t.tenant_id LEFT JOIN inv i ON i.tenant_id=t.tenant_id
ORDER BY payload_docs ASC, t.updated_at ASC;"
```

Tiers:
- **Delete (unused):** `payload_docs=0 AND member_count<=1 AND total_invites=0`.
- **Review:** `payload_docs=0` but has members/invites.
- **Keep:** `payload_docs>0`.

### Deleting a tenant
Prefer the **API** (owner-only, MNA1-signed, from the authenticated UI):
`DELETE /api/tenants/:id` → tombstones the doc (`deleted=1`, version bump),
writes `change_log` (WS broadcast → clients refresh), cascade-deletes
`tenant_members` (`cf-tenant/src/service.rs::delete`). Leaves `invitations`
rows (harmless; they age out) and any payload docs (none for unused tenants).

### Bulk cleanup of any doc (users/apps/tenants) with LIVE push
`scripts/live-delete.sh <db_id> <doc_id...>` deletes **through the worker's
`DELETE /:db/:id`** (signed via `mycouch-rs/scripts/sign.py`'s dev key), so it
runs the real LWW tombstone **and** broadcasts a `change` frame → open admin
tabs drop the row live (no refresh). `delete_doc` has no ownership gate, so this
works for docs owned by any identity — the reason to use it over the owner-only
`/api/tenants/:id`. Verified end-to-end 2026-06-30.
```sh
scripts/live-delete.sh couch-sitter user_abc123 tenant_xyz
```

Why the live push works: the admin WS connects to `/couch-sitter/_ws` (no
tenant) → Hub DO `couch-sitter:__null__`; `delete_doc` calls `notify_change`
with `tenant_id:None` → same DO → `sync.js` fires `db-sync-change` → `app.js`
reloads the lists. Raw `UPDATE documents SET deleted=1` via `wrangler d1
execute` writes a valid tombstone **but never runs worker code**, so
`notify_change` never fires — clients only catch up on refresh. Use raw D1 only
when you deliberately don't need live push; otherwise prefer `live-delete.sh`.

## Change log / open items

### 2026-06-30 — snake_case standardization
- `cf-tenant` gained `description` + `created_at` (additive; roady unaffected).
  Worker rebuilt + deployed.
- couch-sitter UI switched to snake_case reads/writes for tenant/app/user.
- One-time D1 migration converted all 64 couch-sitter app/user/tenant doc
  bodies camelCase → snake_case (zero residual top-level camelCase). Backups:
  `mycouch-backup-pre-snake.sql`, `mycouch-backup-20260630.sql` (gitignored).
- Known remaining: a few *nested* legacy camelCase fields inside user docs
  (`tenants[].joinedAt`, `sub`) are not converted — unread by the admin UI.

### ⚠️ Deploy caveat (verify before relying on prod)
`wrangler deploy` builds the working tree, so the last deploy bundled
**uncommitted mycouch-rs WIP** (cf-d1 doc-revisions/merge, cf-wire, routes)
alongside the cf-tenant change. Migration **`0006_mutations.sql` is NOT applied
to remote D1** — any WIP path needing a `mutations` table will error in prod.
Apply with `wrangler d1 migrations apply mycouch --remote` or redeploy from a
known-good tree. Tenant/app/user/sync paths were verified working.
