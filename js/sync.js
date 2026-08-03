// Sync layer — MyCouch WS client + outbox drain.
//
// Phase C.10 rewrite. Replaces PouchDB.sync with:
//   - WebSocket to `/:db/_ws` for live changes (hello → catchup → change)
//   - Outbox drain posting `PUT /:db/:id` per cf-wire PutDocRequest
//   - HTTP `/changes?since=` fallback poll when the WS can't connect
//
// Wire reference: C:/github/mycouch-rs/crates/cf-wire/src/lib.rs
// Hub URL contract: `ws_url_for` in mycouch-rs hub.rs requires the WS
// envelope's `u` tag to be the RELATIVE path `/:db/_ws[?tenant=T]`.

window.Sync = {
    // --- Transport state ------------------------------------------------
    ws: null,
    url: null,                 // mycouch base URL (no trailing slash, no /db)
    status: 'idle',            // idle | connecting | active | paused | error
    closing: false,

    // --- Reconnect ------------------------------------------------------
    reconnectAttempts: 0,
    reconnectTimer: null,
    RECONNECT_MAX_MS: 30_000,
    RECONNECT_BASE_MS: 500,

    // --- Drain loop -----------------------------------------------------
    drainTimer: null,
    DRAIN_INTERVAL_MS: 800,
    DRAIN_BATCH: 20,
    OUTBOX_MAX_ATTEMPTS: 10,

    // --- Poll fallback --------------------------------------------------
    pollTimer: null,
    POLL_FALLBACK_AFTER_MS: 5_000,   // arm fallback if WS hasn't welcomed by then
    POLL_INTERVAL_MS: 10_000,
    CHANGES_LIMIT: 500,

    // ---------------------------------------------------------------
    // Public API.
    //
    // `setupSync` keeps the legacy signature `(localDb, syncUrl)` because
    // app.js still calls it that way. Both arguments are ignored beyond
    // the URL's base — `localDb` is bound via the global `DB`, and the
    // wire `db_id` is fixed (`DB.DB_ID`) regardless of any trailing path
    // in `syncUrl` (legacy code appended a Pouch IDB name there).
    // ---------------------------------------------------------------
    async setupSync(_localDb, syncUrl) {
        // `syncUrl` is the mycouch base (e.g. same-origin `/__api__` or a
        // full worker URL). `start()` trims trailing slashes; nothing else
        // is stripped — the wire `db_id` (`DB.DB_ID`) is appended downstream.
        return await this.start(String(syncUrl || ''));
    },

    cancelSync() {
        this.stop();
    },

    disableSync() {
        this.stop();
    },

    async start(mycouchBaseUrl) {
        if (!mycouchBaseUrl) {
            console.warn('[Sync] start: missing mycouch base URL');
            return false;
        }
        this.url = mycouchBaseUrl.replace(/\/+$/, '');
        this.closing = false;

        await window.Auth?.waitForAuth(30_000);
        if (!window.Auth?.isAuthenticated()) {
            console.error('[Sync] start: not authenticated');
            this._setStatus('error');
            return false;
        }
        // Heal a wiped local mirror before the first pull — otherwise a
        // stale last_seq makes both the WS catchup and the poll no-ops.
        await DB.recoverSyncCursor();
        // Heal any outbox row stranded at 'inflight' by a prior tab
        // close/reload/crash — it can't self-heal from inside the drain loop.
        await DB.outboxRecoverInflight();
        this._connect();
        this._scheduleDrain(50);
        // Immediate cold-start catch-up over HTTP, independent of the WS.
        // The WS (when it connects) takes over for live updates; when it
        // can't, this seeds Dexie now instead of waiting on reconnect-backoff
        // timing to let the poll fallback fire.
        this._pollChanges();
        return true;
    },

    stop() {
        this.closing = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        if (this.drainTimer) clearTimeout(this.drainTimer);
        if (this.pollTimer) clearTimeout(this.pollTimer);
        this.reconnectTimer = this.drainTimer = this.pollTimer = null;
        if (this.ws) {
            try { this.ws.close(); } catch (_) {}
            this.ws = null;
        }
        this._setStatus('idle');
        window.dispatchEvent(new CustomEvent('db-sync-cancelled'));
    },

    // ---------------------------------------------------------------
    // Legacy compat for app.js.
    // ---------------------------------------------------------------
    getSyncStatus() { return this.status; },
    isSyncActive() { return this.status === 'active'; },
    hasSyncErrors() { return this.status === 'error'; },
    getSyncInfo() {
        return {
            status: this.status,
            isActive: !!this.ws,
            hasErrors: this.hasSyncErrors(),
        };
    },

    // ---------------------------------------------------------------
    // WebSocket connection lifecycle.
    // ---------------------------------------------------------------
    async _connect() {
        if (this.closing) return;
        const dbId = DB.DB_ID;
        const wsBase = this.url.replace(/^http/i, 'ws');
        const wsUrl = `${wsBase}/${dbId}/_ws`;
        // Server's ws_url_for builds the relative path `/db/_ws`, so the
        // `u` tag we sign MUST be relative — full URL would fail to verify.
        const signUrl = `/${dbId}/_ws`;

        let envelope;
        try {
            envelope = await window.Auth.signMna1(signUrl, 'GET');
        } catch (e) {
            console.error('[Sync] envelope sign failed:', e);
            this._scheduleReconnect();
            return;
        }

        this._setStatus('connecting');
        let ws;
        try {
            ws = new WebSocket(wsUrl);
        } catch (e) {
            console.warn('[Sync] WS construct failed:', e.message);
            this._scheduleReconnect();
            return;
        }
        this.ws = ws;
        this._armPollFallback();

        ws.onopen = async () => {
            try {
                const lastSeq = await DB.getLastSeq();
                const clientId = await DB.getClientId();
                const hello = {
                    type: 'hello',
                    auth: envelope,
                    lastSeq: lastSeq | 0,
                };
                if (clientId) hello.clientId = clientId;
                ws.send(JSON.stringify(hello));
            } catch (e) {
                console.error('[Sync] hello failed:', e);
                try { ws.close(); } catch (_) {}
            }
        };
        ws.onmessage = (ev) => { this._onMessage(ev.data); };
        ws.onerror = (e) => {
            console.debug('[Sync] WS error event', e?.type || e);
        };
        ws.onclose = (ev) => {
            this.ws = null;
            if (this.closing) return;
            // 4401 = auth_failed / pubkey_changed (closed deliberately by hub)
            if (ev.code === 4401) {
                console.error('[Sync] WS auth rejected (code 4401):', ev.reason);
                this._setStatus('error');
            } else {
                this._setStatus('paused');
            }
            this._scheduleReconnect();
        };
    },

    _scheduleReconnect() {
        if (this.closing) return;
        this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 8);
        const ms = Math.min(
            this.RECONNECT_MAX_MS,
            this.RECONNECT_BASE_MS * 2 ** this.reconnectAttempts,
        );
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this._connect(), ms);
        this._armPollFallback();
    },

    // ---------------------------------------------------------------
    // Server frame handling.
    // ---------------------------------------------------------------
    async _onMessage(data) {
        let frame;
        try { frame = JSON.parse(data); }
        catch (e) { console.warn('[Sync] bad WS frame', e); return; }

        switch (frame.type) {
            case 'welcome':
                if (frame.clientId) await DB.setClientId(frame.clientId);
                this.reconnectAttempts = 0;
                this._cancelPollFallback();
                this._setStatus('active');
                window.dispatchEvent(new CustomEvent('db-sync-active'));
                break;

            case 'catchup': {
                for (const change of frame.changes || []) {
                    await DB.applyServerChange(change);
                }
                if (typeof frame.last_seq === 'number') {
                    await DB.setLastSeq(frame.last_seq);
                }
                window.dispatchEvent(new CustomEvent('db-sync-change', {
                    detail: { catchup: true, count: (frame.changes || []).length },
                }));
                break;
            }

            case 'change': {
                await DB.applyServerChange(frame);
                if (typeof frame.seq === 'number') {
                    await DB.setLastSeq(frame.seq);
                    this._send({ type: 'ack', seq: frame.seq });
                }
                window.dispatchEvent(new CustomEvent('db-sync-change', {
                    detail: { seq: frame.seq, doc_id: frame.doc_id },
                }));
                break;
            }

            case 'auth_required': {
                try {
                    const signUrl = `/${DB.DB_ID}/_ws`;
                    const reauth = await window.Auth.signMna1(signUrl, 'GET');
                    this._send({ type: 'reauth', auth: reauth });
                } catch (e) {
                    console.error('[Sync] reauth failed:', e);
                }
                break;
            }

            case 'error':
                console.warn('[Sync] server error frame:', frame.code, frame.message);
                if (frame.code === 'unauthorized') {
                    this._setStatus('error');
                }
                break;

            default:
                console.debug('[Sync] unknown frame', frame.type);
        }
    },

    _send(obj) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try { this.ws.send(JSON.stringify(obj)); }
            catch (e) { console.warn('[Sync] send failed', e); }
        }
    },

    // ---------------------------------------------------------------
    // HTTP `/changes` fallback. Armed whenever the WS isn't `active`;
    // disarmed by the `welcome` handler so we don't double-pull.
    // ---------------------------------------------------------------
    _armPollFallback() {
        if (this.closing) return;
        if (this.pollTimer) clearTimeout(this.pollTimer);
        this.pollTimer = setTimeout(() => this._pollChanges(), this.POLL_FALLBACK_AFTER_MS);
    },

    _cancelPollFallback() {
        if (this.pollTimer) clearTimeout(this.pollTimer);
        this.pollTimer = null;
    },

    async _pollChanges() {
        if (this.closing) return;
        // Coalesce overlapping callers (immediate cold-start poll + the
        // armed WS-fallback timer + the periodic loop all funnel here).
        if (this._polling) return;
        this._polling = true;
        // A poll is now authoritative for the next interval; drop any timer
        // that would fire a redundant concurrent poll.
        if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
        try {
            const since = await DB.getLastSeq();
            const url = `${this.url}/${DB.DB_ID}/changes?since=${since}&limit=${this.CHANGES_LIMIT}&include_docs=1`;
            const res = await window.Auth.fetchWithAuth(url, { method: 'GET' });
            if (res.ok) {
                const body = await res.json();
                for (const ch of body.changes || []) {
                    await DB.applyServerChange(ch);
                }
                if (typeof body.last_seq === 'number') {
                    await DB.setLastSeq(body.last_seq);
                }
                window.dispatchEvent(new CustomEvent('db-sync-change', {
                    detail: { polled: true, count: (body.changes || []).length },
                }));
            } else if (res.status === 401) {
                console.error('[Sync] /changes auth rejected');
                this._setStatus('error');
            } else {
                console.debug('[Sync] /changes returned', res.status);
            }
        } catch (e) {
            console.debug('[Sync] /changes transport failed:', e.message);
        } finally {
            // Keep polling until the WS is healthy again.
            if (!this.closing && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
                this.pollTimer = setTimeout(
                    () => this._pollChanges(),
                    this.POLL_INTERVAL_MS,
                );
            }
        }
    },

    // ---------------------------------------------------------------
    // Outbox drain loop.
    //
    // Always running once `start` is called; survives WS disconnects.
    // Each entry is a single REST round-trip — no batching against
    // `/_bulk` yet (would need conflict-fanout handling we don't have).
    // ---------------------------------------------------------------
    _scheduleDrain(delay) {
        if (this.closing) return;
        if (this.drainTimer) clearTimeout(this.drainTimer);
        this.drainTimer = setTimeout(
            () => { this._drainBatch().catch(e => console.warn('[Sync] drain crashed', e)); },
            delay,
        );
    },

    async _drainBatch() {
        if (this.closing) return;
        let drained = 0;
        try {
            if (!window.Auth?.isAuthenticated()) return;
            const entries = await DB.outboxNext(this.DRAIN_BATCH);
            for (const entry of entries) {
                const ok = await this._drainEntry(entry);
                if (ok) drained++;
            }
        } finally {
            // If there's clearly more to do, retry promptly; otherwise
            // back off to the steady-state interval.
            const next = drained === this.DRAIN_BATCH ? 50 : this.DRAIN_INTERVAL_MS;
            this._scheduleDrain(next);
        }
    },

    async _drainEntry(entry) {
        if ((entry.attempts || 0) >= this.OUTBOX_MAX_ATTEMPTS) {
            // NEVER delete an unacked entry — it is the ONLY copy of that
            // mutation, so dropping it destroys user data with no way back.
            // Park it as 'failed': outboxNext() drains only 'pending', so the
            // retry churn stops while the write stays recoverable via
            // DB.outboxRetryFailed().
            console.error('[Sync] outbox entry exceeded retry limit; parking as failed', entry);
            await DB.db.outbox.update(entry.id, { status: 'failed' });
            window.dispatchEvent(new CustomEvent('db-sync-error', {
                detail: { code: 'outbox_failed', doc_id: entry.doc_id },
            }));
            return true;
        }

        await DB.outboxMarkInflight(entry.id);
        const url = `${this.url}/${entry.db_id}/${encodeURIComponent(entry.doc_id)}`;
        const payload = {
            doc_type: entry.doc_type,
            body: entry.body,
        };
        if (entry.tenant_id != null) payload.tenant_id = entry.tenant_id;
        if (entry.ifVersion !== undefined) payload.ifVersion = entry.ifVersion;

        let res;
        try {
            res = await window.Auth.fetchWithAuth(url, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
        } catch (e) {
            // Network failure — requeue without bumping past max.
            console.debug('[Sync] PUT transport failed', e.message);
            await DB.db.outbox.update(entry.id, {
                status: 'pending',
                attempts: (entry.attempts || 0) + 1,
            });
            return false;
        }

        if (res.ok) {
            const json = await res.json().catch(() => ({}));
            await DB.outboxAck(entry.id, {
                version: json.version,
                updated_at: json.updated_at,
            });
            return true;
        }
        if (res.status === 409) {
            const conflict = await res.json().catch(() => ({}));
            const current = conflict && conflict.current;
            // `version: 0` is mycouch's "no such document" payload (cf-d1
            // `empty_doc`: null body, deleted:true). Adopting it would replace
            // a real local row with a tombstone — and when this device holds
            // the only copy, destroy it. The guard can never match either, so
            // drop the guard and let the write insert.
            if (current && current.version === 0) {
                console.warn('[Sync] 409 "no such doc" for', entry.doc_id, '— retrying as a blind write');
                await DB.outboxRequeueBlind(entry.id);
                return false;
            }
            if (current) {
                await DB.outboxConflict(entry.id, current);
                window.dispatchEvent(new CustomEvent('db-sync-conflict', {
                    detail: { doc_id: entry.doc_id, current },
                }));
                return true;
            }
            // Conflict without payload — shouldn't happen but don't burn the row.
            await DB.db.outbox.update(entry.id, {
                status: 'pending',
                attempts: (entry.attempts || 0) + 1,
            });
            return false;
        }
        if (res.status === 401) {
            // Auth window slid out from under us, or signer rejected. The
            // next attempt will sign a fresh envelope; no point burning
            // through retries fast.
            this._setStatus('error');
            await DB.db.outbox.update(entry.id, {
                status: 'pending',
                attempts: (entry.attempts || 0) + 1,
            });
            return false;
        }
        if (res.status === 403) {
            // A 403 on a doc's FIRST write is usually a transient membership
            // race (the tenant_members row isn't visible to this request yet),
            // not a permanent rejection. Dropping the entry here silently
            // destroyed user data in a sibling app — a whole garage of
            // vehicles was written locally, 403'd once, discarded, and never
            // retried. Retry bounded; max-attempts parks rather than deletes.
            console.warn('[Sync] PUT 403 forbidden for', entry.doc_id, '— will retry');
            await DB.db.outbox.update(entry.id, {
                status: 'pending',
                attempts: (entry.attempts || 0) + 1,
            });
            window.dispatchEvent(new CustomEvent('db-sync-error', {
                detail: { code: 'forbidden', doc_id: entry.doc_id },
            }));
            return false;
        }
        // 5xx / unknown — requeue.
        console.warn('[Sync] PUT', res.status, 'for', entry.doc_id);
        await DB.db.outbox.update(entry.id, {
            status: 'pending',
            attempts: (entry.attempts || 0) + 1,
        });
        return false;
    },

    // ---------------------------------------------------------------
    // Status helper. Coalesces redundant transitions into events.
    // ---------------------------------------------------------------
    _setStatus(s) {
        if (this.status === s) return;
        this.status = s;
        if (s === 'paused') {
            window.dispatchEvent(new CustomEvent('db-sync-paused', { detail: { error: null } }));
        } else if (s === 'error') {
            window.dispatchEvent(new CustomEvent('db-sync-error'));
        }
    },
};


if (typeof module !== 'undefined' && module.exports) {
    module.exports = window.Sync;
}
