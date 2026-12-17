'use strict';
// The web-terminal MCP server without a transport: the four tools and the JSON-RPC answers.
// scripts/wt-mcp.js speaks it over stdio with this machine's own token; scripts/wt-gateway.js
// (#686) speaks it over HTTP with the caller's scoped token. The rules and the text are
// lib/wt-mcp-tools.js; the routes it may send are lib/wt-grants.js. It only ever sends GETs.

const T = require('./wt-mcp-tools');

const HTTP_TIMEOUT_MS = 30000;

class Cancelled extends Error {}

/** `get(route, signal)` against [target]() -> { url, token }, asked at every call (tokens rotate). */
function createGet(target) {
  return async function get(route, signal) {
    if (!T.isAllowedGet(route)) throw new Error(`internal: route not allowed (${route.split('?')[0]})`);
    const t = target();
    const r = await fetch(t.url + route, {
      headers: { Authorization: `Bearer ${t.token}` },
      redirect: 'error',   // a token is never carried to wherever a redirect points
      signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
    });
    if (!r.ok) throw new Error(`${route.split('?')[0].replace(/\/cluster\/[^/]+/, '/cluster/<peer>')} answered HTTP ${r.status}`);
    return r.json();
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** One server. [tools]: the only tools listed and callable. [waitMaxSec]: the longest wt_wait. */
function createMcp({ get, selfId = null, pollMs = T.POLL_MS_DEFAULT, tools = T.TOOLS, waitMaxSec = T.WAIT_MAX_SEC }) {
  /** request id -> AbortController (+ `wait` for a wt_wait), so a cancellation can stop a running call. */
  const inflight = new Map();
  const cluster = (signal) => get('/api/cluster/sessions', signal);

  async function wtSessions(args, signal) {
    const [data, freeze] = await Promise.all([cluster(signal), get('/api/usage-freeze', signal).catch(() => null)]);
    return T.formatSessions(data, freeze, args, selfId);
  }

  async function wtSession(args, signal) {
    const data = await cluster(signal);
    const rows = data.sessions || [];
    const row = T.resolveId(rows, args.id, selfId);
    const recap = await get(`${T.routeBase(row)}/api/sessions/${row.id}/recap`, signal).catch(() => null);
    return T.formatSession(row, rows, recap);
  }

  async function wtRead(args, signal) {
    const what = T.enumArg(args.what, ['transcript', 'terminal'], 'transcript');
    const row = T.resolveId((await cluster(signal)).sessions || [], args.id, selfId);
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
    const started = Date.now();   // the whole call counts, first list included
    const until = T.enumArg(args.until, T.UNTIL, 'change');
    const timeoutSec = Math.min(T.intArg(args.timeoutSec, T.WAIT_DEFAULT_SEC, 10, T.WAIT_MAX_SEC), waitMaxSec);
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
      const r = T.resolveId(rows, a, selfId);
      if (!watched.some((w) => w.id === r.id)) watched.push({ id: r.id, name: T.line(r.name, 40), key: T.stateKey(r), misses: 0, base: T.routeBase(r), row: r });
    }
    if (goneAlready.length) return T.waitResult(goneAlready, 'met at the start');
    // Already true at the start: answer now (idle / needs-you are states, not changes).
    const already = watched.map((w) => ({ w, hit: until === 'idle' && w.row.status === 'idle' ? 'already idle' : until === 'needs-you' && T.needsYou(w.row) ? 'already needs you' : null }))
      .filter((x) => x.hit);
    if (already.length) return T.waitResult(already.map((x) => T.waitHitLine(x.w, x.hit, x.w.row)), 'met at the start');

    const deadline = started + timeoutSec * 1000;
    const downSince = new Map();   // base -> first failed poll time, while it keeps failing
    while (Date.now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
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

  const handlers = { wt_sessions: wtSessions, wt_session: wtSession, wt_read: wtRead, wt_wait: wtWait };
  const offered = new Set(tools.map((t) => t.name));

  /** The JSON-RPC response to [m], or null when there is nothing to answer (a notification,
   *  or a cancelled call). [outer]: an AbortSignal of the transport that also cancels it. */
  async function respond(m, outer) {
    const isRequest = m && typeof m === 'object' && m.id !== undefined && m.id !== null && typeof m.method === 'string';
    if (m && m.method === 'notifications/cancelled') {
      const c = inflight.get(m.params && m.params.requestId);
      if (c) c.abort();
      return null;
    }
    if (!isRequest) return null;   // other notifications (initialized, ...) and responses
    const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    switch (m.method) {
      case 'initialize': {
        const asked = m.params && m.params.protocolVersion;
        return reply({
          protocolVersion: T.PROTOCOL_VERSIONS.includes(asked) ? asked : T.PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'web-terminal', version: T.WT_MCP_VERSION },
          instructions: T.INSTRUCTIONS,
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools });
      case 'tools/call': {
        const name = m.params && m.params.name;
        if (!offered.has(name) || !Object.prototype.hasOwnProperty.call(handlers, name)) return fail(-32602, `unknown tool: ${String(name).slice(0, 60)}`);
        const args = m.params.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {};
        const ctl = new AbortController();
        ctl.wait = name === 'wt_wait';
        const stop = () => ctl.abort();
        if (outer) { if (outer.aborted) stop(); else outer.addEventListener('abort', stop, { once: true }); }
        inflight.set(m.id, ctl);
        try {
          const text = await handlers[name](args, ctl.signal);
          // A cancelled call gets no answer at all (MCP: the receiver SHOULD NOT respond).
          return ctl.signal.aborted ? null : reply({ content: [{ type: 'text', text: T.capText(text) }] });
        } catch (e) {
          if (e instanceof Cancelled || ctl.signal.aborted) return null;
          return reply({ content: [{ type: 'text', text: T.capText(`${name}: ${T.line(e && e.message, 600)}`) }], isError: true });
        } finally {
          inflight.delete(m.id);
          if (outer) outer.removeEventListener('abort', stop);
        }
      }
      default: return fail(-32601, `method not found: ${String(m.method).slice(0, 60)}`);
    }
  }

  /** Stop every running wt_wait (the client went away); a read already running still answers. */
  function abortWaits() { for (const [, c] of inflight) if (c.wait) c.abort(); }

  return { respond, abortWaits };
}

module.exports = { createMcp, createGet, HTTP_TIMEOUT_MS };
