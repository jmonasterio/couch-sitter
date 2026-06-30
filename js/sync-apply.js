// Sync apply-decision — pure, no Dexie, no globals.
//
// Decides what to do with a server-pushed change given the local row (if
// any). Extracted from `db.js#applyServerChange` so the branching — which
// silently broke once (every change treated as invalidation, wiping the
// local store) — is pinned by tests.
//
// The server inlines the current doc body for live writes and for
// `include_docs=1` change feeds; deleted entries carry no body. Decision:
//   - 'skip'   : a local pending mutation already holds version >= incoming,
//                OR a non-deleted change arrived without an inlined body
//                (feed wasn't hydrated) — never drop good local data.
//   - 'delete' : the change is a tombstone.
//   - 'put'    : apply the inlined doc body.
//
// Loaded as a plain <script> (attaches to the global) and as CommonJS (tests).

(function (root, factory) {
    const api = factory();
    const g = typeof globalThis !== 'undefined' ? globalThis : root;
    g.decideServerChange = api.decideServerChange;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(this, function () {
    function decideServerChange(change, row) {
        if (row && row.pending > 0 && row.version >= change.version) {
            return { action: 'skip', reason: 'pending_newer' };
        }
        if (change.deleted) {
            return { action: 'delete' };
        }
        if (!change.doc) {
            return { action: 'skip', reason: 'no_body' };
        }
        return { action: 'put', doc: change.doc };
    }

    return { decideServerChange };
});
