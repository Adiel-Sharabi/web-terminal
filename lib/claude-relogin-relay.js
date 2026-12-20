'use strict';
// #764 - the loopback relay on the PC whose browser the owner uses.
//
// A renewal on ANOTHER machine ends with the browser redirecting to http://localhost:<port>/callback,
// where <port> is a port that machine's login listens on - on THIS PC that address is nothing. So this
// server listens on the same port on its own loopback, takes the browser's one request, and hands the
// two values in it (code, state) to onCallback, which passes them to the machine that owns the login
// (lib/claude-relogin-cluster.js). For this server's OWN machine no relay is needed: its login listens
// on that port itself.
//
// What it will and will not do:
//  * binds 127.0.0.1 AND ::1 (a browser tries either) and nothing else - never an outside address;
//  * answers ONLY `GET /callback` carrying exactly `code` and `state` (parseCallbackUrl): any other
//    path is 404, any other method 405; the query is never logged and never echoed;
//  * a port already held by another process (EADDRINUSE) or refused (EACCES: a Windows excluded
//    range) is that target's failure, reported - the other process's listener is never touched;
//  * an 8 h ceiling closes everything.
//
// HOT-RELOAD ONLY: loaded by server.js, never by pty-worker.js.
const http = require('http');
const { parseCallbackUrl } = require('./claude-relogin');

const CEILING_MS = 8 * 60 * 60 * 1000;
const FAMILIES = [{ host: '127.0.0.1', required: true }, { host: '::1', required: false }];
// IPv6 simply absent on this PC: not a failure.
const NO_IPV6 = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

function listen(handler, port, host) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.once('error', (e) => resolve({ error: e.code || e.message }));
    server.listen({ port, host, exclusive: true }, () => {
      server.removeAllListeners('error');
      server.on('error', () => { /* a later socket error never takes the server down */ });
      resolve({ server });
    });
  });
}

/**
 * @param {object} deps
 * @param {(key: string, cb: {code: string, state: string}) => Promise<{ok: boolean, error?: string}>} deps.onCallback
 */
function createRelay({ onCallback, ceilingMs = CEILING_MS, listenFn = listen } = {}) {
  const bound = new Map(); // key -> { port, servers: http.Server[] }
  let timer = null;

  function handlerFor(key) {
    return (req, res) => {
      const fail = (status, text) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(text); };
      const url = String(req.url || '');
      if (!/^\/callback(\?|$)/.test(url)) return fail(404, 'Not found');
      if (req.method !== 'GET') { res.setHeader('allow', 'GET'); return fail(405, 'Method not allowed'); }
      const cb = parseCallbackUrl(url);
      if (!cb.ok) return fail(400, 'This is not a Claude login callback');
      Promise.resolve().then(() => onCallback(key, { code: cb.code, state: cb.state })).then((r) => {
        if (r && r.ok) fail(200, 'Login passed on - you can close this tab.');
        else fail(502, `The login could not be passed on${r && r.error ? ` (${String(r.error).slice(0, 120)})` : ''}. Start the renewal again.`);
      }, () => fail(502, 'The login could not be passed on. Start the renewal again.'));
    };
  }

  async function bind(key, port) {
    const servers = [];
    for (const fam of FAMILIES) {
      const r = await listenFn(handlerFor(key), port, fam.host);
      if (r.server) { servers.push(r.server); continue; }
      if (!fam.required && NO_IPV6.has(r.error)) continue;
      // The other family's listener is ours: close it; the foreign one is never touched.
      for (const s of servers) s.close();
      return { ok: false, error: r.error };
    }
    bound.set(key, { port, servers });
    return { ok: true };
  }
  function release(key) {
    const b = bound.get(key);
    if (!b) return;
    for (const s of b.servers) { try { s.close(); } catch { /* closing */ } }
    bound.delete(key);
  }
  function arm() {
    if (timer || !bound.size) return;
    timer = setTimeout(close, ceilingMs);
    if (timer.unref) timer.unref();
  }
  function disarm() { if (timer && !bound.size) { clearTimeout(timer); timer = null; } }

  /** Listen for each target { key, port }; a key no longer wanted stops listening. Idempotent.
   *  Resolves one { key, port, ok, error? } per target. */
  async function ensure(targets) {
    const wanted = new Map((targets || []).map((t) => [t.key, t]));
    for (const key of [...bound.keys()]) {
      const t = wanted.get(key);
      if (!t || bound.get(key).port !== t.port) release(key);
    }
    const holder = (port) => [...bound.entries()].find(([, b]) => b.port === port);
    const out = [];
    for (const t of wanted.values()) {
      if (!Number.isInteger(t.port) || t.port < 1024 || t.port > 65535) { out.push({ key: t.key, port: t.port, ok: false, error: 'EINVAL' }); continue; }
      if (bound.has(t.key)) { out.push({ key: t.key, port: t.port, ok: true }); continue; }
      // Two logins that drew the same port cannot both be relayed: the second one restarts for a new port.
      if (holder(t.port)) { out.push({ key: t.key, port: t.port, ok: false, error: 'EADDRINUSE' }); continue; }
      const r = await bind(t.key, t.port);
      out.push(r.ok ? { key: t.key, port: t.port, ok: true } : { key: t.key, port: t.port, ok: false, error: r.error });
    }
    if (bound.size) arm(); else disarm();
    return out;
  }
  function status() { return [...bound.entries()].map(([key, b]) => ({ key, port: b.port })); }
  function close() {
    for (const key of [...bound.keys()]) release(key);
    disarm();
  }

  return { ensure, status, close };
}

module.exports = { createRelay };
