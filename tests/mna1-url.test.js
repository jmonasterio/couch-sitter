'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signUrlForMna1 } = require('../js/mna1-url.js');

const WORKER = 'https://mycouch.throbbing-heart-1d51.workers.dev';

test('relative WS signing paths pass through untouched', () => {
    assert.equal(signUrlForMna1('/couch-sitter/_ws', WORKER), '/couch-sitter/_ws');
    assert.equal(
        signUrlForMna1('/couch-sitter/_ws?tenant=t_abc', WORKER),
        '/couch-sitter/_ws?tenant=t_abc',
    );
});

test('strips /__api__ prefix when no sign-origin is set', () => {
    assert.equal(
        signUrlForMna1('http://127.0.0.1:8788/__api__/api/my-tenants', null),
        'http://127.0.0.1:8788/api/my-tenants',
    );
});

test('rewrites origin to the worker and does NOT leak the dev port', () => {
    // Regression: assigning `.host` without a port left `:8788` in place.
    assert.equal(
        signUrlForMna1('http://127.0.0.1:8788/__api__/api/my-tenants', WORKER),
        'https://mycouch.throbbing-heart-1d51.workers.dev/api/my-tenants',
    );
});

test('preserves the query string through the rewrite', () => {
    assert.equal(
        signUrlForMna1(
            'http://127.0.0.1:8788/__api__/api/changes?since=42&limit=10',
            WORKER,
        ),
        'https://mycouch.throbbing-heart-1d51.workers.dev/api/changes?since=42&limit=10',
    );
});

test('honors an explicit non-default port in the sign-origin', () => {
    assert.equal(
        signUrlForMna1('http://127.0.0.1:8788/__api__/api/my-tenants', 'http://localhost:9999'),
        'http://localhost:9999/api/my-tenants',
    );
});

test('bare /__api__ collapses to root path', () => {
    assert.equal(
        signUrlForMna1('http://127.0.0.1:8788/__api__', WORKER),
        'https://mycouch.throbbing-heart-1d51.workers.dev/',
    );
});

test('absolute URL without the prefix only gets its origin rewritten', () => {
    assert.equal(
        signUrlForMna1('http://127.0.0.1:8788/api/my-tenants', WORKER),
        'https://mycouch.throbbing-heart-1d51.workers.dev/api/my-tenants',
    );
});

test('same-origin sign target is a no-op on origin, prefix still stripped', () => {
    assert.equal(
        signUrlForMna1('http://127.0.0.1:8788/__api__/api/my-tenants', 'http://127.0.0.1:8788'),
        'http://127.0.0.1:8788/api/my-tenants',
    );
});
