#!/usr/bin/env python3
"""new-app.py — register a new application (and thereby authorize its db_id)
in the mycouch `couch-sitter` registry, from the command line.

Why this exists
---------------
An `application` doc in db `couch-sitter` is the *source of truth* for db_id
authorization: `workers/mycouch/src/routes.rs::db_id_authorized` treats any
non-deleted application's `database_name` as an authorized db_id. So creating
the doc is the whole job — no worker redeploy, no `ALLOWED_DBS` edit. Until
the doc exists, every data-plane call answers
`400 {"error":"bad_request","message":"unknown db_id ..."}`.

The write goes THROUGH the worker (`PUT /couch-sitter/:id`), not through
`wrangler d1 execute`, for the same reason `live-delete.sh` does: only the
worker path runs `notify_change()`, so an open admin console tab picks the new
app up live instead of on refresh. Raw D1 writes are invisible to connected
clients.

Usage
-----
    scripts/new-app.py "Band Name"                      # db defaults to band_name
    scripts/new-app.py "Band Name" --db band-name
    scripts/new-app.py "Band Name" -d "Name generator" --db band-name
    scripts/new-app.py --list                           # show the registry
    scripts/new-app.py "X" --dry-run                    # validate, write nothing
    scripts/new-app.py "X" --json                       # machine-readable result

Exit codes: 0 ok | 2 usage/validation | 3 duplicate | 4 server/verify failure.

Requires: python on PATH and `mycouch-rs/scripts/sign.py` (MNA1 signing, dev
key at ~/.config/mycouch-rs/dev.key). Deliberately does NOT need wrangler or
the Cloudflare credentials — every read and write is a signed worker call.
Env overrides: MYCOUCH_URL, MYCOUCH_RS_DIR.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

WORKER = os.environ.get(
    "MYCOUCH_URL", "https://mycouch.throbbing-heart-1d51.workers.dev"
).rstrip("/")
REGISTRY_DB = "couch-sitter"

# `db_id_authorized` caches the registry per isolate for DB_CACHE_TTL_MS
# (30s, routes.rs). A brand-new app is therefore invisible to already-warm
# isolates for up to that long, so the post-write probe must be patient.
DB_CACHE_TTL_S = 30

# db_ids that the router would shadow or that are structurally invalid as a
# path segment. `/api/*`, `/__tenants`, `/__users` are real routes matched
# before `/:db/:id`, so an app claiming them would be unreachable.
RESERVED = {"api", "health", "__tenants", "__users"}
DB_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")


def _sign_module():
    """Import sign_envelope/load_or_create_secret from the mycouch-rs tree."""
    default = pathlib.Path(__file__).resolve().parents[2] / "mycouch-rs"
    rsdir = pathlib.Path(os.environ.get("MYCOUCH_RS_DIR", default))
    sdir = rsdir / "scripts"
    if not (sdir / "sign.py").exists():
        sys.exit(
            f"error: sign.py not found under {sdir}\n"
            "       set MYCOUCH_RS_DIR to the mycouch-rs checkout"
        )
    sys.path.insert(0, str(sdir))
    import sign  # type: ignore

    return sign


_sign = _sign_module()
_SECRET = None


def call(method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    """Signed request to the worker. Returns (status, parsed-json-or-{})."""
    global _SECRET
    if _SECRET is None:
        _SECRET = _sign.load_or_create_secret()
    url = f"{WORKER}{path}"
    body = (
        json.dumps(payload, separators=(",", ":")).encode() if payload is not None else None
    )
    # The envelope binds method+URL (+body hash), so sign the exact final URL.
    auth = _sign.sign_envelope(_SECRET, method, url, body)
    req = urllib.request.Request(url, data=body, method=method.upper())
    req.add_header("Authorization", auth)
    # Cloudflare's edge answers the default `Python-urllib/x.y` UA with a
    # 403 "error code: 1010" before the Worker ever runs. Any ordinary UA
    # clears it.
    req.add_header("User-Agent", "mycouch-new-app/1.0")
    if body is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"error": raw.decode("utf-8", "replace")[:400]}


def fetch_apps() -> list[dict]:
    """Every application doc in the registry, one entry per doc.

    The changes feed is a per-revision log, so a doc edited N times appears N
    times. Key by doc_id and let the highest seq win — otherwise the listing
    shows phantom duplicates and the dup-check can trip on a stale revision.
    """
    latest: dict[str, dict] = {}
    since = 0
    while True:
        st, data = call(
            "GET",
            f"/{REGISTRY_DB}/changes?since={since}&limit=500&include_docs=1",
        )
        if st != 200:
            sys.exit(f"error: registry read failed ({st}): {json.dumps(data)}")
        changes = data.get("changes") or []
        for c in changes:
            doc = c.get("doc") or {}
            if doc.get("doc_type") == "application":
                latest[doc["doc_id"]] = doc
        if len(changes) < 500:
            break
        since = data.get("last_seq", since)
    return list(latest.values())


def slugify(name: str) -> str:
    """Derive a db_id from a display name.

    Close to the console's version (app.js saveApplication) but it KEEPS
    hyphens, which the console strips. Three of the six live db_ids
    (`couch-sitter`, `roady-staging`, `band-name`) contain a hyphen, so the
    console's rule would silently mangle the names actually in use —
    `new-app.py "band-name"` must not quietly register `bandname`.
    """
    return re.sub(r"[^a-z0-9_-]", "", re.sub(r"\s+", "_", name.strip().lower()))


def cmd_list() -> int:
    apps = fetch_apps()
    live = [a for a in apps if not a.get("deleted")]
    dead = [a for a in apps if a.get("deleted")]
    w = max([len(a["body"].get("database_name", "")) for a in live] + [8])
    print(f"{'DB_ID'.ljust(w)}  {'NAME'.ljust(20)}  DOC_ID")
    for a in sorted(live, key=lambda a: a["body"].get("database_name", "")):
        b = a["body"]
        print(
            f"{b.get('database_name','').ljust(w)}  "
            f"{(b.get('name') or '')[:20].ljust(20)}  {a['doc_id']}"
        )
    print(f"\n{len(live)} authorized db_id(s) from the registry"
          + (f", {len(dead)} trashed" if dead else ""))
    print("plus static built-ins: roady, couch-sitter, users (routes.rs ALLOWED_DBS)")
    return 0


def probe_authorized(db_id: str, deadline_s: int) -> tuple[bool, int, dict]:
    """Poll the data plane until the new db_id is accepted, or time out."""
    end = time.time() + deadline_s
    st, data = 0, {}
    while True:
        st, data = call("GET", f"/{db_id}/changes?limit=1")
        if st == 200 or time.time() >= end:
            return st == 200, st, data
        time.sleep(2)


def main() -> int:
    ap = argparse.ArgumentParser(
        prog="new-app.py",
        description="Register a mycouch application / authorize its db_id.",
    )
    ap.add_argument("name", nargs="?", help="human-readable application name")
    ap.add_argument("--db", help="database_name / db_id (default: slug of name)")
    ap.add_argument("-d", "--description", default="", help="optional description")
    ap.add_argument("--list", action="store_true", help="list the registry and exit")
    ap.add_argument("--dry-run", action="store_true", help="validate only, write nothing")
    ap.add_argument("--force", action="store_true",
                    help="proceed even if database_name is already registered")
    ap.add_argument("--json", action="store_true", help="emit the result as JSON")
    args = ap.parse_args()

    if args.list:
        return cmd_list()
    if not args.name or not args.name.strip():
        ap.error("name is required (or use --list)")

    name = args.name.strip()
    derived = args.db is None
    db_id = (args.db or slugify(name)).strip()
    if derived and db_id != name and not args.json:
        print(f"note: db_id derived from name -> {db_id!r} (override with --db)")

    if not db_id:
        print(f"error: cannot derive a db_id from {name!r}; pass --db", file=sys.stderr)
        return 2
    if not DB_NAME_RE.match(db_id):
        print(
            f"error: invalid db_id {db_id!r}\n"
            "       must match ^[a-z0-9][a-z0-9_-]{0,62}$ "
            "(lowercase, digits, '_' or '-', not leading)",
            file=sys.stderr,
        )
        return 2
    if db_id in RESERVED or db_id.startswith("__"):
        print(
            f"error: db_id {db_id!r} is shadowed by a worker route "
            f"(reserved: {', '.join(sorted(RESERVED))}, and any '__' prefix)",
            file=sys.stderr,
        )
        return 2

    existing = [
        a for a in fetch_apps()
        if not a.get("deleted") and a["body"].get("database_name") == db_id
    ]
    if existing and not args.force:
        e = existing[0]
        print(
            f"error: db_id {db_id!r} is already registered as "
            f"{e['body'].get('name')!r} ({e['doc_id']}) — already authorized, "
            "nothing to do. Use --force to add a second registry entry.",
            file=sys.stderr,
        )
        return 3

    doc_id = f"app_{int(time.time() * 1000)}"
    now_iso = _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="milliseconds").replace(
        "+00:00", "Z"
    )
    # Field set matches what the console writes (db.js addApplication) so the
    # Applications list renders this doc identically to a UI-created one.
    payload = {
        "doc_type": "application",
        "tenant_id": None,
        "body": {
            "name": name,
            "description": args.description,
            "database_name": db_id,
            "created_at": now_iso,
        },
    }

    if args.dry_run:
        out = {"dry_run": True, "doc_id": doc_id, "url": f"{WORKER}/{REGISTRY_DB}/{doc_id}",
               "payload": payload}
        print(json.dumps(out, indent=2) if args.json
              else f"dry-run: would PUT {REGISTRY_DB}/{doc_id}\n"
                   f"{json.dumps(payload, indent=2)}")
        return 0

    st, data = call("PUT", f"/{REGISTRY_DB}/{doc_id}", payload)
    if st not in (200, 201):
        print(f"error: PUT failed ({st}): {json.dumps(data)}", file=sys.stderr)
        return 4

    # Verify for real: the registry row must be readable, and the data plane
    # must actually accept the new db_id (the point of the exercise).
    gst, gdata = call("GET", f"/{REGISTRY_DB}/{doc_id}")
    ok_doc = gst == 200 and (gdata.get("doc") or gdata).get("doc_id") == doc_id
    ok_db, pst, pdata = probe_authorized(db_id, DB_CACHE_TTL_S + 8)

    result = {
        "ok": bool(ok_doc and ok_db),
        "doc_id": doc_id,
        "db_id": db_id,
        "name": name,
        "version": data.get("version"),
        "registry_read": gst,
        "data_plane": pst,
    }
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(f"registered  {name!r}")
        print(f"  doc       {REGISTRY_DB}/{doc_id} (v{data.get('version')})")
        print(f"  db_id     {db_id}")
        print(f"  registry  GET /{REGISTRY_DB}/{doc_id} -> {gst}")
        if ok_db:
            print(f"  dataplane GET /{db_id}/changes -> 200 "
                  f"(last_seq={pdata.get('last_seq', 0)}) — authorized")
        else:
            print(f"  dataplane GET /{db_id}/changes -> {pst}: {json.dumps(pdata)}")
    if not ok_db:
        print(
            f"warn: doc written but the data plane still refuses {db_id!r} after "
            f"{DB_CACHE_TTL_S + 8}s; retry the probe shortly (registry cache is "
            "per-isolate).",
            file=sys.stderr,
        )
        return 4
    return 0


if __name__ == "__main__":
    sys.exit(main())
