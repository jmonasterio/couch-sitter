#!/usr/bin/env python3
"""purge-test-tenants.py — hard-delete throwaway tenants (and everything they
own) from the live mycouch D1.

Why this exists
---------------
A browser E2E run against a clean profile is a brand-new nostr identity to the
backend. First boot sees zero tenants from `/api/my-tenants`, so
`tenant-manager.js` mints a personal tenant ("My Garage" / "My Property" /
"My Band") and the app seeds its catalog into it. The dev servers proxy
`/__api__/*` to the DEPLOYED worker, so all of that lands in production D1 and
nothing ever removes it. In cars no login is even involved: `identity.js::_mint`
makes a device key on the first visit. Left alone it grows by a tenant plus
5-60 documents per run.

Prevention is the pinned E2E identity (`~/.config/mycouch-rs/e2e.key`) seeded
into the app's identity storage before first paint — see each app's AGENTS.md.
This script is the janitor for what already accumulated and for tests that
legitimately must exercise the first-run/minting path.

What it deletes (hard DELETE, not a tombstone — this is garbage collection,
there is no client left that needs to observe a tombstone):
    documents (the tenant doc + every doc carrying its tenant_id, any db_id)
    doc_revisions / mutations / attachments for those docs
    change_log, tenant_members, invitations, auth_logs rows for the tenant
    client_checkpoints for identities that owned only purged tenants

It deliberately does NOT touch `user` docs — there are only a handful, they
predate this whole flow, and they are not keyed to a tenant.

Selection: a tenant is a candidate iff NO kept identity is a member of it.
Kept identities are KEEP_HASHES below plus anything passed with --keep.
Everything else is, by construction, an account that logged in once from a
throwaway key. Nothing selects on tenant NAME — a test tenant and a real one
are both called "My Garage"; membership is the only honest discriminator.

Usage
-----
    scripts/purge-test-tenants.py                 # dry run: list candidates
    scripts/purge-test-tenants.py --apply         # back up, then delete
    scripts/purge-test-tenants.py --keep <hash>   # spare another identity
    scripts/purge-test-tenants.py --also <hash>   # purge a normally-kept one

Requires wrangler + the Cloudflare creds (`/c/github/cf-infra/.env`, loaded
automatically). Reads are always safe; only --apply writes, and it exports a
full backup to mycouch-rs/backups/ first.

The delete goes straight at D1, which never runs worker code, so the purge ends
by calling the signed `POST /api/broadcast-delete` to re-emit the delete frames
— open admin tabs drop the rows live instead of showing ghosts. That step needs
`mycouch-rs/scripts/sign.py` and its dev key; if it fails the purge still stands
and a reload fixes the display.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request

D1_NAME = "mycouch"
REGISTRY_DB = "couch-sitter"
WORKER = os.environ.get(
    "MYCOUCH_URL", "https://mycouch.throbbing-heart-1d51.workers.dev"
).rstrip("/")

# Identities whose tenants are real data. `owner_user_hash` is
# sha256(pubkey_hex_lowercase); find one with:
#   SELECT user_hash, COUNT(*) FROM tenant_members GROUP BY 1 ORDER BY 2 DESC
KEEP_HASHES = {
    # The human. Owns Go Scarlet (roady), My Garage (cars), My Property (house).
    "c8e1c6c63efcc39fd6d7d52e4ce542ebe9f6b84c6c96d4b0c7bcd88f7f233eb5",
    # The pinned E2E identity (~/.config/mycouch-rs/e2e.key). Reused by every
    # browser test so they stop minting a tenant per run; its tenants are
    # test data but they are BOUNDED (one per app), which is the entire point.
    "0fcef20ce204f8fdab20f57a1c8712bf892f656d5f68d948613b1e368a272d24",
}

# Tenants that must survive regardless of membership.
KEEP_TENANTS = {"tenant_couch_sitter_admins"}

ENV_FILE = pathlib.Path(os.environ.get("CF_ENV", "C:/github/cf-infra/.env"))
RS_DIR = pathlib.Path(os.environ.get("MYCOUCH_RS_DIR", "C:/github/mycouch-rs"))


# --- wrangler ------------------------------------------------------------
#
# Resolve wrangler's JS entry and run it under node directly. The npm shim on
# Windows is a .cmd, which CreateProcess cannot exec, and routing through
# `cmd.exe /c` makes cmd re-tokenize the whole line — which mangles a
# --command "SELECT ..." argument. node + a real path has no such surface.

def _wrangler_argv() -> list[str]:
    shim = shutil.which("wrangler")
    if not shim:
        sys.exit("error: wrangler not on PATH")
    js = pathlib.Path(shim).parent / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    if js.exists():
        node = shutil.which("node") or "node"
        return [node, str(js)]
    return [shim]


def _cf_env() -> dict:
    env = dict(os.environ)
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text().splitlines():
            m = re.match(r"\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$", line)
            if m and not line.lstrip().startswith("#"):
                env[m.group(1)] = m.group(2).strip().strip('"').strip("'")
    if "CLOUDFLARE_API_TOKEN" not in env:
        sys.exit(f"error: CLOUDFLARE_API_TOKEN not set and not found in {ENV_FILE}")
    return env


def d1(args: list[str]) -> str:
    cmd = _wrangler_argv() + ["d1"] + args
    r = subprocess.run(cmd, capture_output=True, text=True, env=_cf_env(), cwd=str(RS_DIR))
    if r.returncode != 0:
        sys.exit(f"error: wrangler failed\n{r.stdout}\n{r.stderr}")
    return r.stdout


def query(sql: str) -> list[dict]:
    out = d1(["execute", D1_NAME, "--remote", "--json", "--command", sql])
    m = re.search(r"\[\s*{.*}\s*\]", out, re.S)
    if not m:
        sys.exit(f"error: no JSON in wrangler output:\n{out}")
    return json.loads(m.group(0))[0]["results"]


# --- signed worker call (for the post-purge Hub fan-out) -----------------
#
# A raw D1 DELETE never runs worker code, so `notify_change` never fires and
# open admin tabs keep showing ghosts of the purged rows until a reload.
# `POST /api/broadcast-delete` re-emits the delete frames with no DB writes
# (DEPLOY.md "Already deleted via raw D1?").

def _sign_module():
    sdir = RS_DIR / "scripts"
    if not (sdir / "sign.py").exists():
        sys.exit(f"error: sign.py not found under {sdir}; set MYCOUCH_RS_DIR")
    sys.path.insert(0, str(sdir))
    import sign  # type: ignore

    return sign


def broadcast_delete(by_db: dict[str, list[str]]) -> None:
    sign = _sign_module()
    secret = sign.load_or_create_secret()
    url = f"{WORKER}/api/broadcast-delete"
    for db_id, doc_ids in by_db.items():
        for i in range(0, len(doc_ids), 100):
            payload = {"db_id": db_id, "doc_ids": doc_ids[i : i + 100]}
            body = json.dumps(payload, separators=(",", ":")).encode()
            req = urllib.request.Request(url, data=body, method="POST")
            req.add_header("Authorization", sign.sign_envelope(secret, "POST", url, body))
            req.add_header("Content-Type", "application/json")
            # Cloudflare's edge 403s the default Python-urllib UA (code 1010).
            req.add_header("User-Agent", "mycouch-purge-test-tenants/1.0")
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    r.read()
            except urllib.error.HTTPError as e:
                # Cosmetic step: a stale admin tab is not worth failing a purge.
                # 403 is the normal answer today — `broadcast_delete` gates on
                # `is_admin`, and the worker ships with `ADMIN_PUBKEYS = ""`, so
                # the endpoint is closed until the dev key's pubkey is added.
                print(f"warn: broadcast-delete {db_id} failed ({e.code}) — reload admin tabs")
                return
    print("broadcast-delete sent — open admin tabs drop the rows live")


# --- selection -----------------------------------------------------------

def sql_list(values) -> str:
    if not values:
        return "('')"
    return "(" + ",".join("'" + v.replace("'", "''") + "'" for v in values) + ")"


def candidates(keep_hashes: set[str]) -> list[dict]:
    tenants = query(
        "SELECT doc_id, json_extract(body,'$.name') name,"
        " json_extract(body,'$.application_id') app,"
        " json_extract(body,'$.owner_user_hash') owner, deleted"
        f" FROM documents WHERE db_id='{REGISTRY_DB}' AND doc_type='tenant'"
    )
    members = query("SELECT tenant_id, user_hash FROM tenant_members")
    kept_member_of = {m["tenant_id"] for m in members if m["user_hash"] in keep_hashes}

    counts = {
        r["tenant_id"]: r
        for r in query(
            "SELECT tenant_id, COUNT(*) docs, SUM(length(body)) bytes"
            f" FROM documents WHERE tenant_id IS NOT NULL AND db_id<>'{REGISTRY_DB}'"
            " GROUP BY 1"
        )
    }

    out = []
    for t in tenants:
        tid = t["doc_id"]
        if tid in KEEP_TENANTS or tid in kept_member_of or t["owner"] in keep_hashes:
            continue
        c = counts.get(tid, {})
        t["docs"] = c.get("docs", 0)
        t["bytes"] = c.get("bytes", 0) or 0
        out.append(t)
    return sorted(out, key=lambda t: (-t["docs"], t["app"] or "", t["doc_id"]))


def doc_keys(tids: list[str]) -> dict[str, list[str]]:
    """Every (db_id, doc_id) about to vanish, grouped by db_id — collected
    BEFORE the delete so the post-purge Hub fan-out has something to name."""
    T = sql_list(tids)
    rows = query(
        f"SELECT db_id, doc_id FROM documents WHERE tenant_id IN {T}"
        f" UNION ALL SELECT db_id, doc_id FROM documents"
        f" WHERE db_id='{REGISTRY_DB}' AND doc_id IN {T}"
    )
    by_db: dict[str, list[str]] = {}
    for r in rows:
        by_db.setdefault(r["db_id"], []).append(r["doc_id"])
    return by_db


# --- deletion ------------------------------------------------------------

def purge_sql(tids: list[str], hashes: list[str]) -> str:
    T = sql_list(tids)
    H = sql_list(hashes)
    # Order matters: everything that resolves rows THROUGH `documents` runs
    # before `documents` itself is emptied of them.
    return "\n".join(
        [
            f"DELETE FROM attachments WHERE (db_id, doc_id) IN"
            f" (SELECT db_id, doc_id FROM documents WHERE tenant_id IN {T});",
            f"DELETE FROM doc_revisions WHERE (db_id, doc_id) IN"
            f" (SELECT db_id, doc_id FROM documents WHERE tenant_id IN {T});",
            f"DELETE FROM mutations WHERE (db_id, doc_id) IN"
            f" (SELECT db_id, doc_id FROM documents WHERE tenant_id IN {T});",
            f"DELETE FROM doc_revisions WHERE (db_id, doc_id) IN"
            f" (SELECT '{REGISTRY_DB}', doc_id FROM documents"
            f"  WHERE db_id='{REGISTRY_DB}' AND doc_id IN {T});",
            f"DELETE FROM change_log WHERE tenant_id IN {T};",
            f"DELETE FROM change_log WHERE db_id='{REGISTRY_DB}' AND doc_id IN {T};",
            f"DELETE FROM invitations WHERE tenant_id IN {T};",
            f"DELETE FROM tenant_members WHERE tenant_id IN {T};",
            f"DELETE FROM auth_logs WHERE tenant_id IN {T};",
            f"DELETE FROM documents WHERE tenant_id IN {T};",
            f"DELETE FROM documents WHERE db_id='{REGISTRY_DB}' AND doc_id IN {T};",
            f"DELETE FROM client_checkpoints WHERE user_hash IN {H};",
        ]
    )


def surviving_hashes(purged: set[str], keep_hashes: set[str]) -> list[str]:
    """Identities that owned ONLY purged tenants — safe to forget their sync
    cursors. An identity still holding a surviving tenant keeps its rows."""
    members = query("SELECT tenant_id, user_hash FROM tenant_members")
    by_hash: dict[str, set[str]] = {}
    for m in members:
        by_hash.setdefault(m["user_hash"], set()).add(m["tenant_id"])
    return [
        h for h, tids in by_hash.items()
        if h not in keep_hashes and tids and tids <= purged
    ]


def backup() -> pathlib.Path:
    d = RS_DIR / "backups"
    d.mkdir(parents=True, exist_ok=True)
    stamp = _dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    out = d / f"mycouch-pre-purge-{stamp}.sql"
    d1(["export", D1_NAME, "--remote", "--output", str(out)])
    if not out.exists() or out.stat().st_size == 0:
        sys.exit("error: backup export produced nothing — refusing to delete")
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--apply", action="store_true", help="actually delete (default: dry run)")
    ap.add_argument("--keep", action="append", default=[], metavar="HASH",
                    help="spare this user_hash's tenants (repeatable)")
    ap.add_argument("--also", action="append", default=[], metavar="HASH",
                    help="purge a normally-kept user_hash (repeatable)")
    args = ap.parse_args()

    keep = (KEEP_HASHES | set(args.keep)) - set(args.also)
    rows = candidates(keep)
    if not rows:
        print("nothing to purge — no tenant outside the keep set")
        return 0

    print(f"{'tenant_id':<44} {'app':<10} {'docs':>5}  {'kb':>5}  name")
    for t in rows:
        print(
            f"{t['doc_id']:<44} {(t['app'] or '-'):<10} {t['docs']:>5}"
            f"  {t['bytes'] / 1024:>5.1f}  {t['name']}"
            + ("  [tombstoned]" if t["deleted"] else "")
        )
    tids = [t["doc_id"] for t in rows]
    print(
        f"\n{len(rows)} tenants, {sum(t['docs'] for t in rows)} payload documents,"
        f" {sum(t['bytes'] for t in rows) / 1024:.1f} KB of bodies"
    )

    hashes = surviving_hashes(set(tids), keep)
    sql = purge_sql(tids, hashes)

    if not args.apply:
        print("\ndry run — nothing deleted. Re-run with --apply.")
        return 0

    keys = doc_keys(tids)
    b = backup()
    print(f"\nbackup: {b} ({b.stat().st_size / 1024:.0f} KB)")
    f = RS_DIR / "workers" / D1_NAME / "_purge.sql"
    f.write_text(sql)
    try:
        print(d1(["execute", D1_NAME, "--remote", "--file", str(f)]))
    finally:
        f.unlink(missing_ok=True)

    left = candidates(keep)
    print(f"remaining candidates after purge: {len(left)}")
    broadcast_delete(keys)
    return 0 if not left else 1


if __name__ == "__main__":
    sys.exit(main())
