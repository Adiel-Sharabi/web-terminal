'use strict';
// The ONE helper every server-to-peer request goes through (cluster fan-out, Mission Control
// reads, the cluster proxy, token renewal, leases). Resolves {ok, status, body}; rejects when the
// peer cannot be reached or does not answer in time.
//
// `timeout` bounds two things (#715):
//  * the wait for the ANSWER, from the moment the request starts: DNS, connect, TLS and the peer's
//    own work. `request.setTimeout` alone never covered this: Node arms it only once the socket has
//    connected, so a peer that is down (its SYN unanswered) cost whatever the OS gave up at, never
//    the timeout asked (measured 5 s for an asked 3 s, and Windows' own connect gives up at 21 s);
//  * after the answer starts, each quiet gap in its body (the idle timer). A body that keeps
//    arriving is never cut, however long it takes: the cluster proxy relays large answers.
const http = require('http');
const https = require('https');

function clusterFetch(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;
    const timeout = opts.timeout || 5000;

    const reqOpts = {
      method: opts.method || 'GET',
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      headers: Object.assign({}, opts.headers || {}),
      rejectUnauthorized: false, // Tailscale certs are valid but we're lenient
      ...(opts.lookup ? { lookup: opts.lookup } : {}),
    };
    if (opts.body) reqOpts.headers['Content-Length'] = Buffer.byteLength(opts.body);

    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; clearTimeout(deadline); reject(e); } };
    const r = lib.request(reqOpts, response => {
      clearTimeout(deadline);
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => { settled = true; resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, body }); });
      response.on('error', fail);
    });
    const deadline = setTimeout(() => { fail(new Error('Timeout')); r.destroy(); }, timeout);
    if (deadline.unref) deadline.unref();

    r.setTimeout(timeout, () => { fail(new Error('Timeout')); r.destroy(); });
    r.on('error', fail);
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

module.exports = { clusterFetch };
