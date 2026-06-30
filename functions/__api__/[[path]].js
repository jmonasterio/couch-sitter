// Pages Function — same-origin proxy to the `mycouch` worker.
//
// Browser issues `/__api__/<rest>`; this Function strips `/__api__/` and
// forwards `<rest>` to the mycouch worker. In production (if ever deployed
// to Pages) the `MYCOUCH` service binding is used. In local dev the
// binding is unavailable, so we fall back to fetching the deployed worker
// URL directly.

const MYCOUCH_REMOTE = 'https://mycouch.throbbing-heart-1d51.workers.dev';

export async function onRequest({ request, env }) {
    const inUrl = new URL(request.url);
    const stripped = inUrl.pathname.replace(/^\/__api__/, '') || '/';

    // Origin discovery — clients call this to learn which origin the
    // mycouch worker will see in `req.url()`, so MNA1 envelopes can be
    // signed against the matching origin (the `u` tag must equal the
    // worker's `req.url()` or it returns `request_mismatch`).
    if (stripped === '/__origin') {
        const origin = env.MYCOUCH ? inUrl.origin : MYCOUCH_REMOTE;
        return new Response(JSON.stringify({ origin }), {
            headers: { 'Content-Type': 'application/json' },
        });
    }

    if (env.MYCOUCH) {
        // Service binding available (deployed Pages or wrangler with local worker).
        const target = new URL(stripped + inUrl.search, inUrl.origin).toString();
        return env.MYCOUCH.fetch(new Request(target, request));
    }

    // Local dev fallback — proxy to the deployed worker.
    const target = new URL(stripped + inUrl.search, MYCOUCH_REMOTE);
    const headers = new Headers(request.headers);
    headers.set('Host', target.hostname);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const init = {
        method: request.method,
        headers,
        redirect: 'manual',
    };
    if (hasBody) {
        // Buffer the body: streaming a request body cross-origin needs
        // `duplex: 'half'`, which isn't universally supported. Admin
        // payloads are small, so reading them in full is fine.
        init.body = await request.arrayBuffer();
    }
    return fetch(target.toString(), init);
}
