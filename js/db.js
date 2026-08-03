// Database layer — Dexie + outbox + MyCouch wire shapes (cf-wire).
//
// Phase D.12 rewrite. Replaces PouchDB. Same DAL surface so app.js is
// untouched. sync.js drains `outbox` against the new REST/WS protocol;
// tenant-manager.js consumes Dexie tables directly.
//
// Wire reference: C:/github/mycouch-rs/crates/cf-wire/src/lib.rs
//
// couch-sitter is the admin console for `application` / `tenant` / `user`
// docs. Tenant CRUD is the cross-app concern (PLAN.md risk #4): tenants
// authored here live on db_id='couch-sitter' server-side and Roady reads
// them via REST `/api/my-tenants`. Single WS to `/couch-sitter/_ws`
// covers our own fan-out; no second-WS-to-users-db is needed because
// users live on db_id='users' but the admin tool doesn't watch user
// docs live (D.13 may revisit).
//
// Internal storage shape (Dexie `documents` table) = wire `Document` plus
// a `pending` flag (number of unacked outbox ops on this row). Legacy app
// shape — `{ _id, type, applicationId?, tenantIds?, ... deletedAt? }` — is
// reconstructed at the DAL boundary so consumers don't see wire framing.

const DB = {
    // --- Dexie handles ---------------------------------------------------
    db: null,           // Dexie: documents + outbox + meta for the active scope
    optionsDb: null,    // Dexie: local-only kv store (never synced)

    // --- Scope ----------------------------------------------------------
    DB_ID: 'couch-sitter',    // wire db_id this client speaks for
    currentRemoteUrl: null,
    currentUsername: null,

    // --- Sync status (forwarded from window.Sync via getSyncStatus()) -----

    // ---------------------------------------------------------------
    // URL hash + identity (preserved from the PouchDB version so existing
    // IndexedDB names line up across the cutover).
    // ---------------------------------------------------------------
    hashRemoteUrl(url) {
        let canonicalized = url
            .toLowerCase()
            .replace(/\/$/, '')
            .split('?')[0]
            .split('#')[0];
        let hash = 0;
        for (let i = 0; i < canonicalized.length; i++) {
            const char = canonicalized.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash;
        }
        return Math.abs(hash).toString(16).slice(-8);
    },

    setRemoteIdentity(remoteUrl, username) {
        this.currentRemoteUrl = remoteUrl;
        this.currentUsername = username;
        console.log(`📍 DB: Remote identity set - URL: ${remoteUrl}, User: ${username}`);
    },

    init() {
        let dbName;
        if (this.currentRemoteUrl && this.currentUsername) {
            const urlHash = this.hashRemoteUrl(this.currentRemoteUrl);
            // Per-(remote, user) scoped store. (Pre-cutover this used a
            // `pouchdb-local-` prefix to avoid colliding with leftover
            // PouchDB IDBs; PouchDB is gone, so the name now reflects the
            // actual backend. Renaming orphaned old IDBs — clients re-sync
            // from the server on next boot.)
            dbName = `mycouch-local-${urlHash}-${this.currentUsername}`;
            console.log(`📦 DB: Using scoped database - ${dbName}`);
        } else {
            // Transient pre-identity store, before a remote/user is known.
            dbName = 'mycouch-fallback';
            console.log(`📦 DB: Using fallback database - ${dbName}`);
        }

        const dx = new Dexie(dbName);
        dx.version(1).stores({
            // documents — keyed by doc_id; compound indexes serve the
            // type+deleted scans used by every getAllX() call. (couch-sitter
            // is an admin tool that lists across tenants, so the index does
            // NOT include tenant_id — see _listByType.)
            documents: '&doc_id, [doc_type+deleted], doc_type, updated_at',
            // outbox — append-only queue of pending mutations.
            outbox: '++id, doc_id, status, enqueued_at',
            // meta — tiny kv: last_seq, client_id, active_tenant_id.
            meta: '&key',
        });
        this.db = dx;

        const opt = new Dexie('couch_sitter_options');
        opt.version(1).stores({ kv: '&key' });
        this.optionsDb = opt;
    },

    getDb() {
        // Compat shim. PouchDB-era callers grabbed the raw db here. Dexie
        // exposes a different API; any caller that hits .sync()/.put() on
        // this MUST be rewritten — those go through DB.<resource>() now.
        return this.db;
    },

    // ---------------------------------------------------------------
    // Local-only options (never synced).
    // ---------------------------------------------------------------
    async getOptions() {
        const row = await this.optionsDb.kv.get('app_options');
        return row?.value || {};
    },

    async saveOptions(options) {
        await this.optionsDb.kv.put({ key: 'app_options', value: options });
    },

    // ---------------------------------------------------------------
    // Meta — last_seq, client_id. Used by sync.js.
    // ---------------------------------------------------------------
    async getLastSeq() {
        const r = await this.db.meta.get('last_seq');
        return r?.value || 0;
    },
    async setLastSeq(seq) {
        await this.db.meta.put({ key: 'last_seq', value: seq });
    },
    async getClientId() {
        const r = await this.db.meta.get('client_id');
        return r?.value || null;
    },
    async setClientId(id) {
        await this.db.meta.put({ key: 'client_id', value: id });
    },
    // Cold-start cursor recovery. An empty documents store paired with a
    // non-zero last_seq means the local mirror was lost (cleared IDB rows,
    // or the historical apply bug that wiped the store) while the cursor
    // survived — incremental sync would then pull nothing forever. Reset
    // the cursor so the next catchup/poll re-seeds from seq 0. Safe: a
    // fresh DB is 0/0 (no-op) and a full re-pull is a few hundred docs.
    async recoverSyncCursor() {
        const [docCount, lastSeq] = await Promise.all([
            this.db.documents.count(),
            this.getLastSeq(),
        ]);
        if (docCount === 0 && lastSeq > 0) {
            console.warn(`[DB] documents empty but last_seq=${lastSeq} — resetting cursor for full re-sync`);
            await this.setLastSeq(0);
        }
    },

    // ---------------------------------------------------------------
    // Sync lifecycle — forwarded to window.Sync. Kept here so app.js's
    // existing DB.setupSync()/DB.cancelSync()/DB.getSyncStatus() calls
    // continue to work without code changes.
    // ---------------------------------------------------------------
    async setupSync(couchDbUrl) {
        return await window.Sync?.setupSync(null, couchDbUrl);
    },
    cancelSync() {
        window.Sync?.cancelSync();
    },
    getSyncStatus() {
        return window.Sync?.getSyncStatus() || 'idle';
    },

    // ---------------------------------------------------------------
    // Wire <-> legacy shape conversion.
    //
    // Wire Document = { db_id, doc_id, doc_type, tenant_id?, body,
    //                   version, updated_at, updated_by, deleted }
    // Legacy app doc = { _id, type, ...body, deletedAt? }
    //
    // couch-sitter docs (application/tenant/user) are not tenant-scoped
    // in the app's mental model, so we don't surface tenant_id on the
    // legacy view. Server may still set it; we just keep it on the wire
    // row.
    // ---------------------------------------------------------------
    _toLegacy(row) {
        if (!row) return null;
        const legacy = { ...(row.body || {}) };
        legacy._id = row.doc_id;
        legacy.type = row.doc_type;
        // Server version exposed under a non-clashing name so app code
        // that round-trips a doc (read → mutate → save) doesn't accidentally
        // wipe it. The legacy _rev is gone — version is the LWW key.
        legacy._version = row.version;
        return legacy;
    },

    _splitLegacy(legacy) {
        const { _id, _rev, _version, type, ...body } = legacy;
        return {
            doc_id: _id,
            doc_type: type,
            body,
        };
    },

    // ---------------------------------------------------------------
    // Internal write path. All mutating DAL methods funnel here.
    //
    // Atomically:
    //   1. Read current row to compute ifVersion + new optimistic version.
    //   2. Upsert documents row (version bumped, body replaced, pending++).
    //   3. Append an outbox entry carrying the full PutDocRequest payload.
    //
    // For a fresh doc, current is undefined → ifVersion omitted, version=1.
    // ---------------------------------------------------------------
    async _putLocal({ doc_id, doc_type, tenant_id, body, deleted }) {
        const now = Date.now();
        let result;
        await this.db.transaction('rw', this.db.documents, this.db.outbox, async () => {
            const current = await this.db.documents.get(doc_id);
            const ifVersion = current ? current.version : undefined;
            const newVersion = (current?.version || 0) + 1;

            const row = {
                doc_id,
                db_id: this.DB_ID,
                doc_type,
                tenant_id: tenant_id ?? null,
                body,
                version: newVersion,
                updated_at: now,
                updated_by: '', // populated server-side; outbox drain uses authed pubkey
                deleted: deleted ? 1 : 0, // Dexie indexes booleans poorly; persist as 0/1
                pending: (current?.pending || 0) + 1,
            };
            await this.db.documents.put(row);

            const entry = {
                op: deleted ? 'delete' : 'put',
                db_id: this.DB_ID,
                doc_id,
                doc_type,
                tenant_id: tenant_id ?? null,
                body,             // also carried on deletes so a soft-delete
                                  // restore through resurrection still works
                ifVersion,        // undefined ⇒ blind first write
                localVersion: newVersion,
                status: 'pending',
                enqueued_at: now,
                attempts: 0,
            };
            await this.db.outbox.add(entry);
            result = row;
        });
        return { ok: true, id: doc_id, version: result.version };
    },

    // ---------------------------------------------------------------
    // Outbox surface — consumed by sync.js.
    // ---------------------------------------------------------------
    async outboxNext(limit = 20) {
        return await this.db.outbox
            .where('status').equals('pending')
            .limit(limit)
            .toArray();
    },

    async outboxMarkInflight(id) {
        await this.db.outbox.update(id, { status: 'inflight' });
    },

    // A tab close/reload/crash between outboxMarkInflight() and the response
    // strands the row at status='inflight' forever — outboxNext() only ever
    // selects 'pending', so the write is applied locally but never sent, and
    // its pending counter never returns to 0. Sweep on every sync start.
    async outboxRecoverInflight() {
        const n = await this.db.outbox
            .where('status').equals('inflight')
            .modify({ status: 'pending' });
        if (n) console.warn(`[DB] recovered ${n} stranded in-flight outbox entr${n === 1 ? 'y' : 'ies'}`);
        return n || 0;
    },

    // Flip parked ('failed') entries back to 'pending'. An entry only reaches
    // 'failed' after exhausting retries, and it is the ONLY copy of that
    // mutation, so it is never discarded automatically — recovery is explicit.
    async outboxRetryFailed() {
        const n = await this.db.outbox
            .where('status').equals('failed')
            .modify({ status: 'pending', attempts: 0 });
        return n || 0;
    },

    // Re-queue an entry as a BLIND write (guard removed). Used when the server
    // answers a guarded write with its "no such document" conflict payload
    // (version 0): the guard can never match, so retrying unchanged loops
    // forever, and adopting that empty doc would wipe the local row.
    async outboxRequeueBlind(id) {
        await this.db.transaction('rw', this.db.outbox, async () => {
            const e = await this.db.outbox.get(id);
            if (!e) return;
            delete e.ifVersion;
            delete e.base;
            e.status = 'pending';
            e.attempts = (e.attempts || 0) + 1;
            await this.db.outbox.put(e);
        });
    },

    /**
     * Server accepted the mutation. Replace the optimistic row's version
     * with the server-assigned one and decrement pending.
     */
    async outboxAck(id, { version, updated_at }) {
        await this.db.transaction('rw', this.db.documents, this.db.outbox, async () => {
            const entry = await this.db.outbox.get(id);
            if (!entry) return;
            const row = await this.db.documents.get(entry.doc_id);
            if (row && row.version === entry.localVersion) {
                row.version = version;
                row.updated_at = updated_at;
                row.pending = Math.max(0, (row.pending || 1) - 1);
                await this.db.documents.put(row);
            } else if (row) {
                row.pending = Math.max(0, (row.pending || 1) - 1);
                await this.db.documents.put(row);
            }
            await this.db.outbox.delete(id);
        });
    },

    /**
     * 409 from server. `current` is the authoritative wire Document.
     * Default policy: server wins (LWW). Drop the optimistic mutation,
     * replace the local row with the server's, and let sync.js report
     * the conflict for UI surfacing if needed.
     */
    async outboxConflict(id, current) {
        await this.db.transaction('rw', this.db.documents, this.db.outbox, async () => {
            const entry = await this.db.outbox.get(id);
            if (!entry) return;
            const row = {
                doc_id: current.doc_id,
                db_id: current.db_id,
                doc_type: current.doc_type,
                tenant_id: current.tenant_id ?? null,
                body: current.body,
                version: current.version,
                updated_at: current.updated_at,
                updated_by: current.updated_by,
                deleted: current.deleted ? 1 : 0,
                pending: 0,
            };
            await this.db.documents.put(row);
            await this.db.outbox.delete(id);
        });
    },

    /**
     * Apply a server-pushed change (WS `change`/`catchup` or HTTP `/changes`).
     * The server inlines the current doc body for live writes and for
     * `include_docs=1` feeds; deleted entries carry no body. No-op if a local
     * pending mutation already holds a version >= the incoming one.
     */
    async applyServerChange(change) {
        await this.db.transaction('rw', this.db.documents, async () => {
            const row = await this.db.documents.get(change.doc_id);
            const decision = decideServerChange(change, row);
            if (decision.action === 'skip') return;
            if (decision.action === 'delete') {
                if (row) await this.db.documents.delete(change.doc_id);
                return;
            }
            // action === 'put'
            const incoming = decision.doc;
            await this.db.documents.put({
                doc_id: incoming.doc_id,
                db_id: incoming.db_id,
                doc_type: incoming.doc_type,
                tenant_id: incoming.tenant_id ?? null,
                body: incoming.body,
                version: incoming.version,
                updated_at: incoming.updated_at,
                updated_by: incoming.updated_by,
                deleted: incoming.deleted ? 1 : 0,
                pending: 0,
            });
        });
    },

    // ---------------------------------------------------------------
    // Query helpers. Admin tool: no currentTenant scoping; lists are
    // global across tenants.
    // ---------------------------------------------------------------
    async _listByType(doc_type, { deleted = false } = {}) {
        const flag = deleted ? 1 : 0;
        const rows = await this.db.documents
            .where('[doc_type+deleted]')
            .equals([doc_type, flag])
            .toArray();
        return rows.map(r => this._toLegacy(r));
    },

    // ---------------------------------------------------------------
    // Applications
    // ---------------------------------------------------------------
    async getAllApplications() {
        const items = await this._listByType('application');
        return items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    },

    async getDeletedApplications() {
        const items = await this._listByType('application', { deleted: true });
        return items.sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at));
    },

    async getApplication(id) {
        const row = await this.db.documents.get(id);
        return row ? this._toLegacy(row) : null;
    },

    async addApplication(app) {
        const doc_id = 'app_' + Date.now();
        const body = {
            name: app.name,
            description: app.description || '',
            database_name: app.databaseName || app.name.toLowerCase().replace(/\s+/g, '_'),
            created_at: new Date().toISOString(),
        };
        return await this._putLocal({
            doc_id,
            doc_type: 'application',
            tenant_id: null,
            body,
            deleted: false,
        });
    },

    async updateApplication(app) {
        const { doc_id, doc_type, body } = this._splitLegacy(app);
        body.updated_at = new Date().toISOString();
        // Strip any leftover Clerk fields lingering on old docs.
        delete body.clerkIssuerId;
        delete body.clerkSecretKey;
        return await this._putLocal({
            doc_id, doc_type, tenant_id: null, body, deleted: !!body.deleted_at,
        });
    },

    async deleteApplication(id) {
        const row = await this.db.documents.get(id);
        const body = { ...(row?.body || {}), deleted_at: new Date().toISOString() };
        return await this._putLocal({
            doc_id: id,
            doc_type: 'application',
            tenant_id: null,
            body,
            deleted: true,
        });
    },

    async restoreApplication(id) {
        const row = await this.db.documents.get(id);
        const body = { ...(row?.body || {}) };
        delete body.deleted_at;
        return await this._putLocal({
            doc_id: id,
            doc_type: 'application',
            tenant_id: null,
            body,
            deleted: false,
        });
    },

    // ---------------------------------------------------------------
    // Tenants
    //
    // The cross-app concern (PLAN risk #4). couch-sitter is the
    // authoring side; tenants live on db_id='couch-sitter' and Roady
    // reads them via `GET /api/my-tenants`. We write through the local
    // outbox like any other doc — the wire PUT lands on the same row
    // the server-side tenant routes would touch. tenant_members is NOT
    // maintained by this path: D.13 will re-route tenant CRUD through
    // `Auth.fetchWithAuth('/api/tenants/...')` so ownership/membership
    // gets created server-side. Until then, locally-authored tenants
    // are visible to the author but not to other users.
    // ---------------------------------------------------------------
    async getAllTenants() {
        const items = await this._listByType('tenant');
        return items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    },

    async getDeletedTenants() {
        const items = await this._listByType('tenant', { deleted: true });
        return items.sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at));
    },

    async getTenant(id) {
        const row = await this.db.documents.get(id);
        return row ? this._toLegacy(row) : null;
    },

    // Tenant mutations go through TenantManager → `/api/tenants/*` so the
    // server populates `tenant_members` + ownership. The generic doc PUT
    // path would skip that business logic. Reads (getAllTenants etc.) keep
    // hitting Dexie — the WS broadcast from the tenant-routes write lands
    // there via `applyServerChange`.
    async addTenant(tenant, applicationId) {
        const tm = window.tenantManager;
        if (!tm) throw new Error('TenantManager not initialized — sign in first');
        const t = await tm.createTenant({
            name: tenant.name,
            description: tenant.description || undefined,
            application_id: applicationId || undefined,
        });
        return { ok: true, id: t._id || t.tenant_id, version: t.version };
    },

    async updateTenant(tenant) {
        const tm = window.tenantManager;
        if (!tm) throw new Error('TenantManager not initialized — sign in first');
        const patch = {};
        if (tenant.name !== undefined) patch.name = tenant.name;
        if (tenant.description !== undefined) patch.description = tenant.description;
        const t = await tm.updateTenant(tenant._id, patch);
        return { ok: true, id: t._id || t.tenant_id, version: t.version };
    },

    async deleteTenant(id) {
        const tm = window.tenantManager;
        if (!tm) throw new Error('TenantManager not initialized — sign in first');
        await tm.deleteTenant(id);
        return { ok: true, id };
    },

    async restoreTenant(id) {
        const row = await this.db.documents.get(id);
        const body = { ...(row?.body || {}) };
        delete body.deletedAt;
        return await this._putLocal({
            doc_id: id,
            doc_type: 'tenant',
            tenant_id: id,
            body,
            deleted: false,
        });
    },

    // ---------------------------------------------------------------
    // Users
    //
    // Server-side users live on db_id='users' (B.7 note). The admin
    // tool's `users` view is a local mirror under db_id='couch-sitter'
    // until D.13 / E.14 reconcile. addUser still co-creates a personal
    // tenant, matching the PouchDB-era contract; the two writes go to
    // separate outbox entries (no cross-doc atomicity).
    // ---------------------------------------------------------------
    async getAllUsers() {
        const items = await this._listByType('user');
        return items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    },

    async getUsersByApplication(applicationId) {
        const tenants = await this.getAllTenants();
        const appTenantIds = new Set(
            tenants
                .filter(t => t.application_id === applicationId)
                .map(t => t._id),
        );
        const users = await this.getAllUsers();
        return users
            .filter(u => Array.isArray(u.tenant_ids) && u.tenant_ids.some(tid => appTenantIds.has(tid)))
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    },

    async getDeletedUsers() {
        const items = await this._listByType('user', { deleted: true });
        return items.sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at));
    },

    async getUser(id) {
        const row = await this.db.documents.get(id);
        return row ? this._toLegacy(row) : null;
    },

    async addUser(user, applicationId) {
        const personalTenantId = 'tenant_' + Date.now();
        const userId = 'user_' + (Date.now() + 1);
        const now = new Date().toISOString();

        const tenantBody = {
            name: (user.name || user.email) + ' (Personal)',
            description: 'Personal tenant',
            application_id: applicationId || null,
            is_personal: true,
            user_id: userId,
            created_at: now,
        };
        await this._putLocal({
            doc_id: personalTenantId,
            doc_type: 'tenant',
            tenant_id: personalTenantId,
            body: tenantBody,
            deleted: false,
        });

        const userBody = {
            email: user.email,
            name: user.name,
            personal_tenant_id: personalTenantId,
            tenant_ids: [personalTenantId],
            created_at: now,
        };
        return await this._putLocal({
            doc_id: userId,
            doc_type: 'user',
            tenant_id: null,
            body: userBody,
            deleted: false,
        });
    },

    async updateUser(user) {
        const { doc_id, doc_type, body } = this._splitLegacy(user);
        body.updated_at = new Date().toISOString();
        // personal_tenant_id and tenant_ids are managed via the dedicated
        // membership methods; updateUser MUST NOT clobber them.
        return await this._putLocal({
            doc_id, doc_type, tenant_id: null, body, deleted: !!body.deleted_at,
        });
    },

    async deleteUser(id) {
        const row = await this.db.documents.get(id);
        const body = { ...(row?.body || {}), deleted_at: new Date().toISOString() };
        const result = await this._putLocal({
            doc_id: id,
            doc_type: 'user',
            tenant_id: null,
            body,
            deleted: true,
        });
        // Cascade-delete the personal tenant — same UX as the PouchDB version.
        if (body.personal_tenant_id) {
            try {
                const tRow = await this.db.documents.get(body.personal_tenant_id);
                if (tRow) {
                    const tBody = { ...(tRow.body || {}), deleted_at: new Date().toISOString() };
                    await this._putLocal({
                        doc_id: body.personal_tenant_id,
                        doc_type: 'tenant',
                        tenant_id: body.personal_tenant_id,
                        body: tBody,
                        deleted: true,
                    });
                }
            } catch (err) {
                console.warn('Could not delete personal tenant:', err);
            }
        }
        return result;
    },

    async restoreUser(id) {
        const row = await this.db.documents.get(id);
        const body = { ...(row?.body || {}) };
        delete body.deleted_at;
        const result = await this._putLocal({
            doc_id: id,
            doc_type: 'user',
            tenant_id: null,
            body,
            deleted: false,
        });
        if (body.personal_tenant_id) {
            try {
                const tRow = await this.db.documents.get(body.personal_tenant_id);
                if (tRow) {
                    const tBody = { ...(tRow.body || {}) };
                    delete tBody.deleted_at;
                    await this._putLocal({
                        doc_id: body.personal_tenant_id,
                        doc_type: 'tenant',
                        tenant_id: body.personal_tenant_id,
                        body: tBody,
                        deleted: false,
                    });
                }
            } catch (err) {
                console.warn('Could not restore personal tenant:', err);
            }
        }
        return result;
    },

    async addUserToTenant(userId, tenantId) {
        const row = await this.db.documents.get(userId);
        if (!row) return null;
        const body = { ...(row.body || {}) };
        if (!Array.isArray(body.tenant_ids)) body.tenant_ids = [];
        if (body.tenant_ids.includes(tenantId)) return null;
        body.tenant_ids.push(tenantId);
        return await this._putLocal({
            doc_id: userId,
            doc_type: 'user',
            tenant_id: null,
            body,
            deleted: !!body.deleted_at,
        });
    },

    async removeUserFromTenant(userId, tenantId) {
        const row = await this.db.documents.get(userId);
        if (!row) return null;
        const body = { ...(row.body || {}) };
        if (body.personal_tenant_id === tenantId) {
            throw new Error('Cannot remove user from personal tenant');
        }
        if (!Array.isArray(body.tenant_ids)) return null;
        const before = body.tenant_ids.length;
        body.tenant_ids = body.tenant_ids.filter(tid => tid !== tenantId);
        if (body.tenant_ids.length === before) return null;
        return await this._putLocal({
            doc_id: userId,
            doc_type: 'user',
            tenant_id: null,
            body,
            deleted: !!body.deleted_at,
        });
    },

    async getTenantsForUser(userId) {
        const userRow = await this.db.documents.get(userId);
        if (!userRow || !Array.isArray(userRow.body?.tenant_ids)) return [];
        const out = [];
        for (const tid of userRow.body.tenant_ids) {
            const t = await this.db.documents.get(tid);
            if (t && !t.deleted) out.push(this._toLegacy(t));
        }
        return out;
    },
};

// Initialize on load — same lifecycle as the PouchDB version. App.js calls
// DB.setRemoteIdentity() + DB.init() again once auth lands; the second
// init() rebinds to the scoped database name. Dexie's constructor is cheap
// and the unscoped `mycouch-fallback` database is never written to in
// the authed path, so the throwaway is harmless.
DB.init();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = DB;
} else {
    window.DB = DB;
}
