#!/usr/bin/env node
'use strict';
// web-terminal MCP server (stdio): lets a Claude Code session list, read and wait on the
// sessions of every machine in the cluster at the lowest token cost. docs/MCP.md.
//
//   claude mcp add --scope user wt -- node C:/dev/web-terminal/scripts/wt-mcp.js
//
// A thin client: every rule (auth, the cluster merge, the peer proxy, status and reason) stays
// with the server; the text it returns and the wait rule are lib/wt-mcp-tools.js. It speaks
// newline-delimited JSON-RPC 2.0 by hand (initialize, ping, tools/list, tools/call,
// notifications/cancelled) instead of adding the MCP SDK as a 4th runtime dependency of a
// server whose cold restart is gated on check-deps.js. stdout carries the protocol only.
//
// It only ever sends GETs to the routes lib/wt-mcp-tools.js ALLOWED_GETS lists, with this
// machine's bearer token (one labelled `client:wt-mcp` when there is one, else the newest);
// a remote session is read through this server's own /cluster/<peer>/api proxy.

const readline = require('readline');
const path = require('path');
const api = require('./wt-api');
const T = require('../lib/wt-mcp-tools');

const VERSION = (() => { try { return require(path.join(api.ROOT, 'package.json')).version || '0'; } catch { return '0'; } })();
const POLL_MS = Math.max(10, Number(process.env.WT_MCP_POLL_MS) || T.POLL_MS_DEFAULT);
const SELF = process.env.WT_SESSION_ID ? String(process.env.WT_SESSION_ID).toLowerCase() : null;
const TOKEN_LABEL = 'client:wt-mcp';
const HTTP_TIMEOUT_MS = 30000;

/** request id -> AbortController (+ `wait` for a wt_wait), so notifications/cancelled can stop a running call. */
const inflight = new Map();
let closing = false;
/** Once closing and idle, let the process END ON ITS OWN (no process.exit): on Windows (node 24)
 *  process.exit() right after a fetch aborts with libuv "Assertion failed: !(handle->flags &
 *  UV_HANDLE_CLOSING), src\win\async.c" (exit 0xC0000409, measured 3/3). Every wait is aborted,
 *  readline is closed and the HTTP timeouts are unref'd, so nothing keeps the loop alive but
 *  fetch's idle keep-alive sockets (a few seconds). */
function exitWhenIdle() { if (closing && inflight.size === 0) process.stdout.end(); }

class Cancelled extends Error {}

function send(o) { process.stdout.write(JSON.stringify(o) + '\n'); }

/** One GET to an allowed route on this machine's server. Throws on a non-2xx. */
async function get(route, signal) {
  if (!T.isAllowedGet(route)) throw new Error(`internal: route not allowed (${route.split('?')[0]})`);
  const t = api.target(undefined, { preferLabel: TOKEN_LABEL });   // re-read every call: tokens rotate
  const r = await fetch(t.url + route, {
    headers: { Authorization: `Bearer ${t.token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
  });
  if (!r.ok) throw new Error(`${route.split('?')[0].replace(/\/cluster\/[^/]+/, '/cluster/<peer>')} answered HTTP ${r.status}`);
  return r.json();
}

const cluster = (signal) => get('/api/cluster/sessions', signal);

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

// ---------------------------------------------------------------- tools

async function wtSessions(args, signal) {
  const [data, freeze] = await Promise.all([cluster(signal), get('/api/usage-freeze', signal).catch(() => null)]);
  return T.formatSessions(data, freeze, args, SELF);
}

async function wtSession(args, signal) {
  const data = await cluster(signal);
  const rows = data.sessions || [];
  const row = T.resolveId(rows, args.id, SELF);
  const recap = await get(`${T.routeBase(row)}/api/sessions/${row.id}/recap`, signal).catch(() => null);
  return T.formatSession(row, rows, recap);
}

async function wtRead(args, signal) {
  const what = T.enumArg(args.what, ['transcript', 'terminal'], 'transcript');
  const row = T.resolveId((await cluster(signal)).sessions || [], args.id, SELF);
  const base = `${T.routeBase(row)}/api/sessions/${row.id}`;
  if (what === 'transcript') {
    const limit = T.intArg(args.limit, T.TURNS_DEFAULT, 1, T.TURNS_MAX);
    const before = args.before ? `&before=${encodeURIComponent(String(args.before))}` : '';
    return T.formatTranscript(await get(`${base}/transcript?limit=${limit}${before}`, signal), limit);
  }
  const n = T.intArg(args.limit, T.TERMINAL_DEFAULT, 1, T.TERMINAL_MAX);
  const { total } = await get(`${base}/scrollback?offset=999999999&limit=1`, signal);
  // Raw scrollback is mostly escapes: read 4x, clean, keep the last n characters.
  const raw = Math.min(n * 4, 524288);
  const page = await get(`${base}/scrollback?offset=${T.tailOffset(total, raw)}&limit=${raw}`, signal);
  return T.formatTerminal(T.trimSurrogate(page.data), total, n);
}

async function wtWait(args, signal) {
  const until = T.enumArg(args.until, T.UNTIL, 'change');
  const timeoutSec = T.intArg(args.timeoutSec, T.WAIT_DEFAULT_SEC, 10, T.WAIT_MAX_SEC);
  if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > 20) throw new Error('ids: give 1 to 20 session ids');
  const rows = (await cluster(signal)).sessions || [];
  const watched = [];
  const goneAlready = [];
  for (const a of args.ids) {
    const full = String(a || '').trim().toLowerCase();
    // A FULL id no machine lists is already gone when that is what was asked; a prefix stays an error.
    if (until === 'gone' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(full) && !rows.some((r) => r.id === full)) {
      goneAlready.push(`${full.slice(0, 8)}: already gone (on no machine that answered)`);
      continue;
    }
    const r = T.resolveId(rows, a, SELF);
    if (!watched.some((w) => w.id === r.id)) watched.push({ id: r.id, name: T.line(r.name, 40), key: T.stateKey(r), misses: 0, base: T.routeBase(r), row: r });
  }
  if (goneAlready.length) return T.waitResult(goneAlready, 'met at the start');
  // Already true at the start: answer now (idle / needs-you are states, not changes).
  const already = watched.map((w) => ({ w, hit: until === 'idle' && w.row.status === 'idle' ? 'already idle' : until === 'needs-you' && T.needsYou(w.row) ? 'already needs you' : null }))
    .filter((x) => x.hit);
  if (already.length) return T.waitResult(already.map((x) => T.waitHitLine(x.w, x.hit, x.w.row)), 'met at the start');

  const started = Date.now();
  const deadline = started + timeoutSec * 1000;
  const downSince = new Map();   // base -> first failed poll time, while it keeps failing
  while (Date.now() < deadline) {
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
    if (signal.aborted) throw new Cancelled();
    const bases = [...new Set(watched.map((w) => w.base))];
    const lists = new Map();
    await Promise.all(bases.map(async (b) => {
      try {
        const list = await get(`${b}/api/sessions`, signal);
        if (!Array.isArray(list)) throw new Error('not a list');
        lists.set(b, list);
        downSince.delete(b);
      } catch {
        if (signal.aborted) return;
        if (!downSince.has(b)) downSince.set(b, Date.now());
      }
    }));
    if (signal.aborted) throw new Cancelled();
    const hits = [];
    for (let i = 0; i < watched.length; i++) {
      const w = watched[i];
      const list = lists.get(w.base);
      const row = list ? list.find((r) => r && r.id === w.id) || null : null;
      const v = T.judge(w, until, Boolean(list), row);
      watched[i] = { ...v.w, row: row || w.row };
      if (v.hit) hits.push(T.waitHitLine(w, v.hit, row));
    }
    if (hits.length) return T.waitResult(hits, `met after ${Math.round((Date.now() - started) / 1000)} s`);
  }
  const now = watched.map((w) => `${w.id.slice(0, 8)} "${w.name}" ${(w.now || w.key).split('|')[0]}`);
  const down = [...downSince.entries()].map(([b, t]) => `${b ? 'peer' : 'this server'} unreachable since ${new Date(t).toISOString()}`);
  return T.waitResult(now, `timeout after ${timeoutSec} s: nothing met "${until}"` + (down.length ? `; ${down.join('; ')}` : '') + '. Now:');
}

const HANDLERS = { wt_sessions: wtSessions, wt_session: wtSession, wt_read: wtRead, wt_wait: wtWait };

// ---------------------------------------------------------------- protocol

async function onMessage(m) {
  const isRequest = m && typeof m === 'object' && m.id !== undefined && m.id !== null && typeof m.method === 'string';
  if (m && m.method === 'notifications/cancelled') {
    const c = inflight.get(m.params && m.params.requestId);
    if (c) c.abort();
    return;
  }
  if (!isRequest) return;   // other notifications (initialized, ...) and responses: nothing to answer
  const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize': {
      const asked = m.params && m.params.protocolVersion;
      return reply({
        protocolVersion: T.PROTOCOL_VERSIONS.includes(asked) ? asked : T.PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'web-terminal', version: VERSION },
        instructions: T.INSTRUCTIONS,
      });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: T.TOOLS });
    case 'tools/call': {
      const name = m.params && m.params.name;
      const fn = Object.prototype.hasOwnProperty.call(HANDLERS, name) ? HANDLERS[name] : null;
      if (!fn) return fail(-32602, `unknown tool: ${String(name).slice(0, 60)}`);
      const args = m.params.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {};
      const ctl = new AbortController();
      ctl.wait = name === 'wt_wait';
      inflight.set(m.id, ctl);
      try {
        const text = await fn(args, ctl.signal);
        if (!ctl.signal.aborted) reply({ content: [{ type: 'text', text: T.capText(text) }] });
      } catch (e) {
        // A cancelled call gets no answer at all (MCP: the receiver SHOULD NOT respond).
        if (!(e instanceof Cancelled) && !ctl.signal.aborted) {
          reply({ content: [{ type: 'text', text: T.capText(`${name}: ${T.line(e && e.message, 600)}`) }], isError: true });
        }
      } finally {
        inflight.delete(m.id);
        exitWhenIdle();
      }
      return undefined;
    }
    default: return fail(-32601, `method not found: ${String(m.method).slice(0, 60)}`);
  }
}

function main() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (l) => {
    if (!l.trim()) return;
    let m;
    try { m = JSON.parse(l); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    if (Array.isArray(m)) return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batches are not supported' } });
    onMessage(m).catch((e) => process.stderr.write(`wt-mcp: ${e && e.message}\n`));
  });
  // The client went away: stop every wait (nobody is left to want it), let a read already
  // running answer, then exit, so no orphan keeps polling.
  rl.on('close', () => {
    closing = true;
    for (const [, c] of inflight) if (c.wait) c.abort();
    exitWhenIdle();
  });
}

if (require.main === module) main();

module.exports = { onMessage, HANDLERS };
