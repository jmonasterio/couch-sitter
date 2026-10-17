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

The API token lives in **`C:\github\cf-infra\.env`** (gitignored, do NOT
copy the value into any tracked file):

```
CLOUDFLARE_API_TOKEN=...
CLOUDFLARE_ACCOUNT_ID=83dfd953af717473fc9fa4da0dc37619
```

Wrangler reads `CLOUDFLARE_API_TOKEN` from the environment automatically — no
`wrangler login` needed. Load it per shell:

```sh
set -a; . /c/github/cf-infra/.env; set +a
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
- `auth_logs(id, ts, user_hash, pubkey, action, status, tenant_id, ip, endpoint, detail)`
  — audit log of client-reported auth events (login/logout/tenant_switch) with
  server-stamped identity + ip. Read/written via `/api/auth-logs` (GET list with
  `action`/`status`/`user_id` filters + `limit`/`skip`; POST ingest). No purge job.
- `attachments(db_id, doc_id, name, size, content_type, etag, created_at)` — index
  over the R2 blob plane (bytes live in R2 bucket `mycouch-attachments`, key
  `{db_id}/{doc_id}/{name}`). Strongly-consistent index for cheap `list` +
  `SUM(size)` quota. Managed via `/:db/:id/att[/:name]` (see change log).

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

**Already deleted via raw D1?** `notify_change` can't fire retroactively (the
doc is gone), so open tabs stay stale — showing ghosts of the deleted rows.
Re-emit the delete frames with the signed admin endpoint (no DB writes, pure
Hub fan-out): `POST /api/broadcast-delete {"db_id":"couch-sitter","doc_ids":
["…"]}` → broadcasts `deleted:true` frames on the `<db>:__null__` scope so
connected clients drop the rows from IndexedDB live. Also `DELETE` those docs'
leftover `change_log` rows so a from-zero re-pull can't resurrect them.

### Purging throwaway test tenants
`scripts/purge-test-tenants.py` (dry-run by default, `--apply` to delete).

A browser E2E run against a clean profile is a **new identity** to the backend,
so the first sync mints a personal tenant and the app seeds its catalog into it
— in **production**, because the apps' dev servers proxy `/__api__/*` to the
deployed worker. In cars this needs no login at all: `identity.js::_mint` makes
a device key on first visit. Reproduced 2026-08-08 by loading the page twice
with cleared storage — two tenants. Backlog at that point: 81 tenants, 345
payload documents, 11 minted in one day.

Prevention is the pinned E2E identity in `~/.config/mycouch-rs/e2e.key`, seeded
into the app's own identity storage *before* first paint (per-app snippets in
cars/house/roady AGENTS.md) — every test reuses one account, so one tenant per
app instead of one per run. Verified on cars: seed, boot, wipe storage, re-seed,
boot again → the same `tenant_19fe47c6466_0fcef20c`, no second mint. This script
is the janitor for the backlog and for tests that legitimately exercise the
first-run/minting path.

Selection is by **membership, not name**: a tenant is a candidate iff no kept
identity (`KEEP_HASHES` in the script — the human, plus the pinned E2E key) is a
member. A test "My Garage" and a real "My Garage" are indistinguishable by name.
It hard-deletes (garbage, not a tombstone) across `documents`, `doc_revisions`,
`mutations`, `attachments`, `change_log`, `tenant_members`, `invitations`,
`auth_logs`, `client_checkpoints`, exports a full backup to `mycouch-rs/backups/`
first, and then tries `/api/broadcast-delete` so open admin tabs drop the rows
live. That last step 403s until the caller's pubkey is in the worker's
`ADMIN_PUBKEYS` (still `""` in `wrangler.toml`) — the purge itself is unaffected,
just reload the admin tab. It never touches `user` docs.

First run, 2026-08-09: 83 tenants and 373 documents removed, 1659 rows deleted,
D1 1.50 MB → 1.05 MB.

## Change log / open items

### 2026-07-03 — `/api/broadcast-delete` + `cars` garage consolidation
- New signed admin endpoint `POST /api/broadcast-delete {db_id, doc_ids}`
  (`routes.rs::broadcast_delete`) re-emits `deleted:true` change-frames for docs
  already removed via raw `wrangler d1` — the missing "notify after raw D1"
  recovery tool. No DB writes; pure Hub fan-out on the null-tenant scope.
- `GET /api/usage` added (per-`db_id` document + attachment storage rollup) plus
  the couch-sitter apps-page **Documents**/**Images** columns (loaded once per
  session; ↻ Usage to refresh).
- Consolidated `cars`: guest-key sprawl (a new per-origin/device key each visit)
  had spawned **17 "My Garage" tenants**. Kept the richest, deleted 14 duplicate
  tenants + 234 stray docs + their change_log, then broadcast the removals.
  Root fix going forward: use a portable signer (extension / nsec.app), one URL.

### 2026-07-03 — document attachments (R2 blob plane)
- Images/binaries now attach to documents via an **R2 bucket**
  (`mycouch-attachments`, binding `ATTACHMENTS`), not D1 — D1's 2 MB row cap +
  revision/broadcast amplification make it unfit for blobs. New crate `cf-r2`
  (dual wasm/native backend, mirrors `cf-d1`); routes in
  `workers/mycouch/src/routes_att.rs`; index table via migration
  `0008_attachments.sql` (applied to remote D1). Worker rebuilt + deployed.
- Routes (all MNA1-authed, db_id registry-checked): `PUT /:db/:id/att/:name`
  (inline upload ≤ `INLINE_MAX_BYTES`, default 1 MiB — 413 above),
  `GET /:db/:id/att/:name` (bytes), `DELETE /:db/:id/att/:name`,
  `GET /:db/:id/att` (list from the D1 index). Deleting a document cascades:
  its R2 prefix `{db_id}/{doc_id}/` and index rows are removed.
- Key namespacing `{db_id}/{doc_id}/{name}` + a validated `name` slug keep a
  request inside its own document. Global quota guard `R2_MAX_BYTES` (default
  ~9 GiB, under the 10 GB free tier) → 507 when full.
- Doc-body pointer convention (client-owned): `{ "image": { "name",
  "content_type", "size", "width", "height" } }`.
- **Pending (Phase 3, not built):** large uploads (> `INLINE_MAX_BYTES`) via
  presigned direct-to-R2 PUT + presigned GET for `<img>`. Requires R2 **S3 API
  credentials** (dashboard → R2 → Manage R2 API Tokens; set as worker secrets
  `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`) + bucket CORS. Until then, clients
  compress images below 1 MiB and use the inline path. Verified end-to-end
  (inline CRUD + list + delete cascade) 2026-07-03.

### 2026-07-02 — db_id authorization from the application registry
- The worker's `parse_db_id` (`workers/mycouch/src/routes.rs`) now authorizes a
  db_id if a non-deleted `application` doc has that `database_name` — the
  couch-sitter Applications registry is the source of truth. So **adding an app
  in the console (Add Application, `database_name` = the db_id) authorizes its
  data plane with no worker redeploy**; no more editing `ALLOWED_DBS` + deploy,
  and no drift between "listed in the console" and "accepts reads/writes".
- `ALLOWED_DBS` stays as a static fallback. The registry set is cached per
  isolate for `DB_CACHE_TTL_MS` (30s) → at most one D1 read per window, not per
  request; a newly-registered app becomes writable within the TTL.
- Registered `cars` as "Car Maintenance" (`database_name=cars`) — it had 81 live
  docs and was in `ALLOWED_DBS` but was never in the app registry, so the console
  didn't list it.

### 2026-07-02 — audit logs endpoint (`auth_logs`)
- New `auth_logs` table (migration `0007_auth_logs.sql`, applied to remote D1) +
  `GET`/`POST /api/auth-logs` in the worker (`workers/mycouch/src/routes_auth_logs.rs`).
  Worker rebuilt + deployed.
- couch-sitter Audit Logs view now calls `/api/auth-logs` (was `/admin/auth-logs`,
  which never existed as a route → the worker parsed `admin` as a db_id and 400'd,
  surfacing as the "failed to fetch" error). The client emits events at login /
  logout / tenant_switch (`js/auth.js::logAuthEvent`); the server attributes
  `user_id`/`pubkey`/`ip`/`timestamp` from the verified MNA1 envelope, so they
  can't be spoofed by the reporter. Stateless MNA1 has no server-observed
  session lifecycle, so a failed *login* can't self-report (nothing to sign the
  report); `status='failed'` rows come from post-auth failures the client sees.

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
