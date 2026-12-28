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
//
// (#767) The URL is judged BEFORE anything connects. Callers build `base + path` from strings, some of them decoded
// request wildcards (the cluster proxy), and `new URL` below rewrites what it is given: it folds dot segments (also as
// %2e / %2E), reads a backslash as '/', strips tabs and newlines and drops a '#' fragment, so the path that was sent
// was not the path that was built. A request that is not the plain `/api/...` path it was given is refused with a 400
// and a fixed body that never echoes the path.
const http = require('http');
const https = require('https');

const REFUSED_BODY = JSON.stringify({ error: 'Bad path' });
// A control character anywhere, or a space or control character LAST: the parser strips both (tabs and newlines inside, a trailing
// space at the end) before it folds dot segments, so `.. ` would be read as `..`.
const UNSAFE = /[\u0000-\u001f\u007f]|[\u0000-\u0020]$/;
// scheme://authority (no userinfo, no backslash), the path - which must be /api/... - and an optional query.
const SHAPE = /^[hH][tT][tT][pP][sS]?:\/\/[^/?#\\@]+(\/api\/[^?#]*)(\?[^#]*)?$/;
const DECODE_ROUNDS = 5;

/** Why [url] is not a plain `/api/...` request, or null when it is. One rule for the whole path: no segment is
 *  `.` or `..` however it is spelled (raw, %2e, double-encoded), none holds a backslash (raw or %5c), only the last
 *  may be empty; no control character anywhere and no space last; '#' and userinfo are not in the shape at all. The query is data. Anything
 *  that passes parses to the same origin and the same segments (tests/cluster-fetch.spec.js proves it by enumeration). */
function peerUrlProblem(url) {
  if (typeof url !== 'string' || UNSAFE.test(url)) return 'shape';
  const m = SHAPE.exec(url);
  if (!m) return 'shape';
  const segments = m[1].split('/');
  for (let i = 1; i < segments.length; i++) {
    if (segments[i] === '') { if (i === segments.length - 1) continue; return 'empty segment'; }
    // Judged as sent AND as the peer, which decodes it too, will read it: a segment is checked after each decode.
    let seg = segments[i];
    for (let round = 0; ; round++) {
      if (seg === '.' || seg === '..' || seg.includes('\\')) return 'dot or backslash segment';
      if (round === DECODE_ROUNDS || !seg.includes('%')) break;
      let next;
      try { next = decodeURIComponent(seg); } catch { break; } // a malformed escape is data, not a dot
      if (next === seg) break;
      seg = next;
    }
  }
  return null;
}

function clusterFetch(url, opts = {}) {
  // Resolved, not rejected: nothing was sent, so this is not an unreachable peer; to every caller it reads as the
  // peer's own 400 (the cluster proxy relays it as one).
  if (peerUrlProblem(url)) return Promise.resolve({ ok: false, status: 400, body: REFUSED_BODY, refused: true });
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
      // #913, #988 - decode as one stream: a character split between two chunks must not become U+FFFD
      // (a cloud session's messages are kept).
      response.setEncoding('utf8');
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

module.exports = { clusterFetch, peerUrlProblem };
