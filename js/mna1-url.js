// MNA1 signing-URL derivation — pure, no I/O, no globals beyond `URL`.
//
// The MNA1 envelope's `u` tag MUST equal the URL the mycouch worker sees in
// `req.url()`, or verification returns `request_mismatch`. The browser talks
// to the worker through the same-origin `/__api__` Pages proxy, which:
//   1. strips the `/__api__` path prefix, and
//   2. (local dev) forwards to the deployed worker at a *different* origin.
// So the signed URL must have the prefix removed and, when a sign-origin is
// known, its origin rewritten to the worker's.
//
// Loaded as a plain <script> (attaches to the global) and as a CommonJS
// module (for `node:test`). No build step.

(function (root, factory) {
    const api = factory();
    // Browser / worker global.
    const g = typeof globalThis !== 'undefined' ? globalThis : root;
    g.signUrlForMna1 = api.signUrlForMna1;
    // Node (tests).
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(this, function () {
    // Derive the URL to sign from the request URL and an optional worker
    // sign-origin.
    //
    // - Relative paths (WS signing paths like `/couch-sitter/_ws`) are
    //   returned verbatim — they carry no prefix and bypass the transform.
    // - Absolute http(s) URLs get `/__api__` stripped from the path.
    // - When `signOrigin` is set, the origin (protocol + hostname + port) is
    //   replaced with the worker's. Port is set explicitly: assigning `.host`
    //   without a port leaves the original port in place (WHATWG URL
    //   semantics), which would leak e.g. `:8788` into the signed `u`.
    // - On any parse failure, the original URL is returned unchanged.
    function signUrlForMna1(requestUrl, signOrigin) {
        if (!/^https?:\/\//i.test(requestUrl)) return requestUrl;
        try {
            const u = new URL(requestUrl);
            u.pathname = u.pathname.replace(/^\/__api__/, '') || '/';
            if (signOrigin) {
                const o = new URL(signOrigin);
                u.protocol = o.protocol;
                u.hostname = o.hostname;
                u.port = o.port;
            }
            return u.toString();
        } catch (_) {
            return requestUrl;
        }
    }

    return { signUrlForMna1 };
});
