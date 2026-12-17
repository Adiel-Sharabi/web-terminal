#!/usr/bin/env node
'use strict';
// #686 - the public connector's gateway: MCP (Streamable HTTP) at /wt/mcp, on loopback only;
// `tailscale serve` is what puts it on a public name. docs/MCP.md.
//
// It holds NO credential and NO grant list. The caller's scoped token is checked by
// web-terminal itself on every request (GET /api/scoped-token/self), the tools offered are
// those of the grants it answers with, and every upstream GET carries that same token, so the
// server's door (lib/wt-grants.js) decides again. Nothing here can widen it, and revoking a
// token takes effect on the next request. It needs no npm module and reads no token store.
//
//   node scripts/wt-gateway.js
//
//   WT_GATEWAY_PORT      7690
//   WT_GATEWAY_UPSTREAM  http://127.0.0.1:7681 (loopback only)
//   WT_GATEWAY_ORIGINS   browser origins allowed, comma separated (a request with none is allowed)
//   WT_GATEWAY_LOG       audit file (default: stdout): time, token label, tool, outcome; never content

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const T = require('../lib/wt-mcp-tools');
const { createMcp, createGet } = require('../lib/wt-mcp-server');
const { TOKEN_SHAPE } = require('../lib/wt-grants');

const MCP_PATH = '/wt/mcp';
/** claude.ai cuts a call at 240 s; a wait ends well under that, with room for the reads around it. */
const WAIT_CAP_SEC = 180;
const BODY_MAX = 64 * 1024;
const SELF_TIMEOUT_MS = 10000;
// The failure limit protects web-terminal from load; a 256-bit token cannot be guessed. Past a
// limit a well-shaped token is still checked, within PROBE_MAX: someone who spends that budget
// every minute can still keep a token not accepted yet out (429). Bounded load costs that.
const FAIL_MAX = 20;            // refusals per source address
const FAIL_GLOBAL_MAX = 200;    // and from all of them together: addresses are cheap
const PROBE_MAX = 30;           // past either, how many tokens not accepted yet are still checked
const FAIL_WINDOW_MS = 60000;
const KEYS_MAX = 1000;
const REFUSAL_LINES_MAX = 100;
const DEFAULT_ORIGINS = Object.freeze(['https://claude.ai', 'https://claude.com']);
const DEFAULT_UPSTREAM = 'http://127.0.0.1:7681';
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** A fixed-window counter per key: `full(k)` once [max] were counted in the running window. */
function createCounter(max, windowMs, now) {
  const seen = new Map();
  const live = (k) => { const e = seen.get(k); return e && now() < e.until ? e : null; };
  return {
    full: (k) => { const e = live(k); return Boolean(e && e.n >= max); },
    add(k) {
      let e = live(k);
      if (!e) {
        // Only what expired is dropped: clearing would lift every block. A key there is no
        // room for goes uncounted here; the global budget still counts it.
        if (seen.size >= KEYS_MAX) for (const [key, old] of seen) if (now() >= old.until) seen.delete(key);
        if (seen.size >= KEYS_MAX) return;
        e = { n: 0, until: now() + windowMs };
        seen.set(k, e);
      }
      e.n += 1;
    },
  };
}

/** Who is asking, for the failure limit: the address the serving proxy appended, else the socket's. */
function sourceOf(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : String(req.socket.remoteAddress || '');
}

function end(res, status, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end();
}
function json(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** The body as text, or null once it passes [max]. */
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > max) return resolve(null);
    // A request already torn down emits nothing more: without these the promise never settles.
    if (req.destroyed) return reject(new Error('aborted'));
    req.on('close', () => reject(new Error('aborted')));   // after 'end' this changes nothing
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > max) { req.pause(); resolve(null); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('aborted')));
  });
}

function createGateway({ upstream = DEFAULT_UPSTREAM, origins = DEFAULT_ORIGINS, log = () => {}, pollMs, waitCapSec = WAIT_CAP_SEC, now = Date.now, onHandled = () => {} } = {}) {
  const base = new URL(upstream);
  if (base.protocol !== 'http:' || !LOOPBACK.has(base.hostname) || base.pathname !== '/' || base.search || base.username || base.password) {
    throw new Error('upstream must be http://127.0.0.1:<port>: the caller\'s token goes nowhere else');
  }
  const url = base.origin;
  const allowedOrigins = new Set(origins);
  const failures = createCounter(FAIL_MAX, FAIL_WINDOW_MS, now);
  const allFailures = createCounter(FAIL_GLOBAL_MAX, FAIL_WINDOW_MS, now);
  const probes = createCounter(PROBE_MAX, FAIL_WINDOW_MS, now);
  const refusalLines = createCounter(REFUSAL_LINES_MAX, FAIL_WINDOW_MS, now);
  /** Hashes of tokens the server has accepted: another caller's failures never block them. */
  const known = new Set();
  const audit = (...fields) => log([new Date(now()).toISOString(), ...fields].join('\t'));
  const refusal = (why) => { if (!refusalLines.full('*')) { refusalLines.add('*'); audit('-', '-', `denied: ${why}`); } };

  /** The token's label and grants as web-terminal states them; null when it refuses the token. */
  async function whoIs(token) {
    const r = await fetch(`${url}/api/scoped-token/self`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(SELF_TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) { await r.arrayBuffer(); return null; }
    if (!r.ok) { await r.arrayBuffer(); throw new Error(`self answered ${r.status}`); }
    const j = await r.json();
    return { label: String(j.label || ''), grants: Array.isArray(j.grants) ? j.grants : [] };
  }

  // Everything that can be refused is refused before the body is read.
  async function handle(req, res) {
    if (String(req.url || '').split('?')[0] !== MCP_PATH) return end(res, 404);
    const { origin } = req.headers;
    // A refusal leaves the body unread, so the connection goes with it.
    const close = { Connection: 'close' };
    if (origin !== undefined && !allowedOrigins.has(origin)) { refusal('origin'); return end(res, 403, close); }
    if (req.method !== 'POST') return end(res, 405, { Allow: 'POST' });

    const source = sourceOf(req);
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
    const token = bearer && TOKEN_SHAPE.test(bearer[1]) ? bearer[1] : null;
    const hash = token ? crypto.createHash('sha256').update(token).digest('hex') : null;
    if ((failures.full(source) || allFailures.full('*')) && !known.has(hash)) {
      // It may be the owner's first call from an address others have used up (claude.ai sends
      // every user from the same few), so a well-shaped token is still checked, a few a minute.
      if (!token || probes.full('*')) return end(res, 429, { 'Retry-After': '60', ...close });
      probes.add('*');
    }
    let who = null;
    if (token) {
      try { who = await whoIs(token); } catch { return end(res, 503, { 'Retry-After': '10' }); }
    }
    if (!who) {
      known.delete(hash);
      failures.add(source);
      allFailures.add('*');
      refusal('token');
      return end(res, 401, { 'WWW-Authenticate': 'Bearer', ...close });
    }
    known.add(hash);
    if (res.destroyed) return undefined;   // the caller left while the token was being checked

    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return end(res, 415);
    const body = await readBody(req, BODY_MAX);
    if (body === null) return end(res, 413, { Connection: 'close' });
    let m;
    try { m = JSON.parse(body); } catch { return json(res, 400, rpcError(null, -32700, 'parse error')); }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return json(res, 400, rpcError(null, -32600, 'send one JSON-RPC message; batches are not supported'));
    const version = req.headers['mcp-protocol-version'];
    if (version !== undefined && m.method !== 'initialize' && !T.PROTOCOL_VERSIONS.includes(version)) {
      return json(res, 400, rpcError(m.id === undefined ? null : m.id, -32600, 'unsupported MCP-Protocol-Version'));
    }

    // One server per POST: a `notifications/cancelled` names a call this one never saw, so over
    // HTTP it does nothing. Hanging up is what cancels a call (below).
    const mcp = createMcp({
      get: createGet(() => ({ url, token })), tools: T.toolsFor(who.grants, waitCapSec), waitMaxSec: waitCapSec, pollMs,
    });
    // Nothing resumes a lost response, so a caller that hung up cancels its call.
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableEnded) gone.abort(); });
    const t0 = now();
    const reply = await mcp.respond(m, gone.signal);
    if (m.method === 'tools/call') {
      const name = m.params && m.params.name;
      const tool = Object.prototype.hasOwnProperty.call(T.TOOL_GRANTS, name) ? name : 'unknown';
      const asked = m.id !== undefined && m.id !== null;   // without an id nothing is run
      const outcome = !asked ? 'ignored' : !reply ? 'cancelled' : reply.error ? 'refused' : reply.result.isError ? 'error' : 'ok';
      audit(who.label, tool, outcome, `${now() - t0}ms`);
    }
    return reply ? json(res, 200, reply) : end(res, 202);
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(() => end(res, 500)).finally(onHandled); });
  server.requestTimeout = 30000;   // to receive a request; a wait's answer is not limited by it
  server.maxConnections = 100;
  return server;
}

function main() {
  const port = Number(process.env.WT_GATEWAY_PORT) || 7690;
  const file = process.env.WT_GATEWAY_LOG;
  const log = file ? (l) => fs.appendFile(file, l + '\n', () => {}) : (l) => process.stdout.write(l + '\n');
  const origins = process.env.WT_GATEWAY_ORIGINS
    ? process.env.WT_GATEWAY_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_ORIGINS;
  const server = createGateway({ upstream: process.env.WT_GATEWAY_UPSTREAM || DEFAULT_UPSTREAM, origins, log });
  // Loopback only, and not configurable: the public side is the serving proxy's job.
  server.listen(port, '127.0.0.1', () => log(`${new Date().toISOString()}\tlistening on 127.0.0.1:${port}`));
}

if (require.main === module) main();

module.exports = { createGateway, createCounter, MCP_PATH, WAIT_CAP_SEC, BODY_MAX, FAIL_MAX, FAIL_GLOBAL_MAX, PROBE_MAX };
