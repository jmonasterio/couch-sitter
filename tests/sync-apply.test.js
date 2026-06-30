'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decideServerChange } = require('../js/sync-apply.js');

function tenantDoc(version = 1) {
    return {
        doc_id: 'tenant_19e6',
        db_id: 'couch-sitter',
        doc_type: 'tenant',
        tenant_id: 'tenant_19e6',
        body: { name: 'Go Scarlet' },
        version,
        updated_at: 1000,
        updated_by: 'u_hash',
        deleted: false,
    };
}

test('cold start: inlined doc with no local row → put (reproduces the empty-tab bug)', () => {
    const change = { doc_id: 'tenant_19e6', version: 1, deleted: false, doc: tenantDoc(1) };
    const d = decideServerChange(change, undefined);
    assert.equal(d.action, 'put');
    assert.equal(d.doc.body.name, 'Go Scarlet');
});

test('tombstone change → delete', () => {
    const change = { doc_id: 'tenant_19e6', version: 2, deleted: true };
    assert.deepEqual(decideServerChange(change, tenantDoc(1)), { action: 'delete' });
});

test('non-deleted change WITHOUT inlined body → skip, never drop local data', () => {
    // The old code deleted the local row here ("invalidation, re-fetch later"),
    // but reads are local-only so the doc vanished forever.
    const change = { doc_id: 'tenant_19e6', version: 3, deleted: false, doc: undefined };
    const local = { ...tenantDoc(2), pending: 0 };
    const d = decideServerChange(change, local);
    assert.equal(d.action, 'skip');
    assert.equal(d.reason, 'no_body');
});

test('local pending mutation at >= incoming version → skip (no clobber)', () => {
    const change = { doc_id: 'tenant_19e6', version: 2, deleted: false, doc: tenantDoc(2) };
    const local = { ...tenantDoc(2), pending: 1, version: 2 };
    const d = decideServerChange(change, local);
    assert.equal(d.action, 'skip');
    assert.equal(d.reason, 'pending_newer');
});

test('local pending but server version is newer → put (server wins)', () => {
    const change = { doc_id: 'tenant_19e6', version: 5, deleted: false, doc: tenantDoc(5) };
    const local = { ...tenantDoc(2), pending: 1, version: 2 };
    const d = decideServerChange(change, local);
    assert.equal(d.action, 'put');
    assert.equal(d.doc.version, 5);
});

test('tombstone wins even with a clean (non-pending) local row', () => {
    const change = { doc_id: 'tenant_19e6', version: 4, deleted: true };
    const local = { ...tenantDoc(3), pending: 0 };
    assert.deepEqual(decideServerChange(change, local), { action: 'delete' });
});
