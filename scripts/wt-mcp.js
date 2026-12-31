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
// It only ever sends GETs to the routes lib/wt-mcp-tools.js ALLOWED_GETS lists, and five POSTs: a
// start REQUEST (wt_start, #739), a message REQUEST (wt_send, #756), a close REQUEST (wt_close, #772), an Azure DevOps REQUEST
// (wt_ado, #777) and a hot-restart REQUEST (wt_restart, #763; ALLOWED_POSTS), which the server files as cards for the owner and which
// start, type, close, write or restart nothing until the owner approves them in the app, but for the two the owner may let the bridge
// do without (lib/mc-no-approve.js: a message, a hot restart).
//
// TWO MODES, one code path (a "door" is the server one request goes to):
//   LOCAL (default): the one door is this machine's server, with its bearer token (one labelled `client:wt-mcp` when there
//   is one, else the newest; the POSTs need that label and send nothing without it); a remote session is read, and the
//   Mission Control authority is reached, through this server's own /cluster/<peer>/api proxy.
//   REMOTE (#772; env WT_MCP_CONFIG names a config file, even an empty one - it never falls back to local): the bridge lives
//   on another box and holds ONE or TWO scoped `bridge` tokens (#769) in that file's care. Reads fail over from the first
//   server to the second; a request goes DIRECT to the authority's own origin with that server's own token (the proxy hop is
//   local-only: a request is never forwarded to a peer). Nothing else is read: no api-tokens.json, no cluster-tokens.json.
//   lib/wt-mcp-remote.js holds the config, token and authority rules.

const fs = require('fs');
const readline = require('readline');
const api = require('./wt-api');
const T = require('../lib/wt-mcp-tools');
const R = require('../lib/wt-mcp-remote');
const grants = require('../lib/wt-grants');

const POLL_MS = Math.max(10, Number(process.env.WT_MCP_POLL_MS) || T.POLL_MS_DEFAULT);
const SELF = process.env.WT_SESSION_ID ? String(process.env.WT_SESSION_ID).toLowerCase() : null;
const TOKEN_LABEL = 'client:wt-mcp';
const HTTP_TIMEOUT_MS = 30000;
const START_POLL_MS = Math.max(10, Number(process.env.WT_MCP_START_POLL_MS) || T.START_POLL_MS_DEFAULT);
/** A request's status is read this many times on a transient failure before the call gives up: 14 s in all, because a hot reload
 *  keeps the server away for about 6 s (hot-reload.log). A read that has taken STATUS_GRACE_MS is not tried again. */
const STATUS_TRIES = 8;
const STATUS_RETRY_MS = Math.min(START_POLL_MS, 2000);
const STATUS_GRACE_MS = Math.max(10, Number(process.env.WT_MCP_STATUS_GRACE_MS) || 20000);

/** request id -> AbortController (+ `wait` for a wt_wait, wt_start, wt_send or wt_close), so notifications/cancelled can stop a running call. */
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

// ---------------------------------------------------------------- doors

/** This machine's own server: the only door of local mode. */
const LOCAL_DOOR = Object.freeze({ name: 'this server', origin: null, remote: false, index: -1, entry: null });

/** What one tool call works with, read NOW (the config file is re-read on every call: tokens and servers are replaced by hand).
 *  Local: one door. Remote: the config's one or two doors in file order, and its pinned authority (an origin) or null.
 *  Throws R.ConfigRefusal (one plain line) when the config is unusable. */
function context() {
  if (process.env.WT_MCP_CONFIG === undefined) return { remote: false, doors: [LOCAL_DOOR], pinned: null };
  const cfg = R.loadConfig(process.env.WT_MCP_CONFIG, fs.readFileSync);
  const doors = cfg.servers.map((e) => ({ name: e.name, origin: e.origin, remote: true, index: e.index, entry: e }));
  return { remote: true, doors, pinned: cfg.authority ? doors.find((d) => d.origin === cfg.authority) || null : null };
}

/** The authority this PROCESS learnt from a 409 answer (a door's name): only the first one tried next time, never trusted:
 *  the door's own answer decides every time. */
let learntAuthority = null;

/** One call to an allowed route on [door] -> {status, json} (json undefined when the body was not JSON). A GET must match
 *  ALLOWED_GETS; a POST, ALLOWED_POSTS; a remote door also the bridge grant. Never throws on a status, except (remote) R.DoorRefused
 *  for a 401/403 or a redirect (never retried, never followed) and R.DoorDown when the server cannot be reached. */
async function request(door, method, route, body, signal) {
  const allowed = method === 'GET' ? T.isAllowedGet(route) : method === 'POST' && T.isAllowedPost(route);
  if (!allowed) throw new Error(`internal: ${method} route not allowed (${route.split('?')[0]})`);
  const json = { ...(body ? { 'Content-Type': 'application/json' } : {}) };
  if (!door.remote) {
    // Re-read every call: tokens rotate. A request to the owner is filed ONLY with this server's own token: the
    // owner's Approve is refused for the credential that asked, so a request filed with the newest token
    // (maybe the owner's companion) could never be approved.
    const t = api.target(undefined, method === 'POST' && route !== T.USAGE_ROUTE ? { onlyLabel: TOKEN_LABEL } : { preferLabel: TOKEN_LABEL });
    const r = await fetch(t.url + route, {
      method,
      headers: { Authorization: `Bearer ${t.token}`, ...json },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
    });
    return { status: r.status, json: await r.json().catch(() => undefined) };
  }
  // Remote: the bridge's own grant is the second gate (a route outside it is a bug here, not a 403 read as "token refused").
  if (!grants.isAllowed(['bridge'], method, route)) throw new Error(`internal: ${method} route not in the bridge grant (${route.split('?')[0]})`);
  const token = R.readToken(door.entry, process.env, fs.readFileSync);
  let r;
  try {
    // redirect:'manual': a 3xx is never followed, so the token cannot be carried to another origin. It goes ONLY to door.origin.
    r = await fetch(door.origin + route, {
      method,
      redirect: 'manual',
      headers: { Authorization: `Bearer ${token}`, ...json },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
    });
  } catch (e) {
    if (signal.aborted) throw e;   // our own cancel, not a server fault
    throw new R.DoorDown(door.name, e, R.notSent(e));
  }
  const drain = () => (r.body ? r.body.cancel().catch(() => {}) : undefined);
  if (r.status >= 300 && r.status < 400) { await drain(); throw new R.DoorRefused(door.name, R.redirectLine(door.entry)); }
  if (r.status === 401 || r.status === 403) {
    await drain();
    // On a route the entry server only PROXIES to a peer, the status may be the PEER's (the entry server's own token for it expired):
    // it is the bridge token being refused only if the entry server's own door refuses it too. Probe one non-proxied route to tell.
    if (!R.isProxiedRoute(route)) throw new R.DoorRefused(door.name, R.refusedLine(door.entry));
    await request(door, 'GET', '/api/cluster/sessions', undefined, signal);
    return { status: r.status, json: undefined };
  }
  return { status: r.status, json: await r.json().catch(() => undefined) };
}

/** One GET to an allowed route on [door]. Throws on a non-2xx; (remote) a 5xx from the entry server itself is R.DoorDown, so a read can go on
 *  at the other server (a status on a route proxied to a peer is the PEER's: a plain error that names it). */
async function get(door, route, signal) {
  const r = await request(door, 'GET', route, undefined, signal);
  const proxied = door.remote && R.isProxiedRoute(route);
  // A 5xx on a proxied route is the PEER's (the entry server just answered the list): never "this entry server is down".
  if (door.remote && !proxied && r.status >= 500) throw new R.DoorDown(door.name, Object.assign(new Error(`HTTP ${r.status}`), { httpStatus: r.status }), false);
  if (r.status < 200 || r.status > 299) throw new Error(`${route.split('?')[0].replace(/\/cluster\/[^/]+/, '/cluster/<peer>')} answered HTTP ${r.status}${proxied ? ` (a peer behind ${door.name})` : ''}`);
  if (r.json === undefined) throw new Error(`${route.split('?')[0]} answered something that is not JSON`);
  return r.json;
}

const cluster = (door, signal) => get(door, '/api/cluster/sessions', signal);

/** Run [fn(door)] on the doors in order; the first that answers wins -> `{out, note}` (note: which doors were skipped, or null).
 *  Only an unreachable door is skipped: a door that answered with a refusal (token, redirect) or an error of its own ends the
 *  call at once, because failing over would hide a config fault. Local mode has one door that never reports "down". */
async function reading(ctx, signal, fn) {
  const down = [];
  for (const door of ctx.doors) {
    try {
      const out = await fn(door);
      return { out, note: down.length ? R.skipNote(down, door.name) : null };
    } catch (e) {
      if (!(e instanceof R.DoorDown) || signal.aborted) throw e;
      down.push(door.name);
    }
  }
  throw new R.AllDown(down);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

// ---------------------------------------------------------------- tools

async function wtSessions(args, signal) {
  const ctx = context();
  const { out, note } = await reading(ctx, signal, async (door) => {
    const since = args.since === undefined ? '' : `?since=${encodeURIComponent(String(args.since))}`;
    const [data, freeze] = await Promise.all([get(door, `/api/cluster/sessions${since}`, signal), get(door, '/api/usage-freeze', signal).catch(() => null)]);
    return T.formatSessions(data, freeze, args, SELF);
  });
  return T.withNote(out, note);
}

async function wtSession(args, signal) {
  const ctx = context();
  const question = args.question === undefined ? null : T.intArg(args.question, 1, 1, 99);
  const { out, note } = await reading(ctx, signal, async (door) => {
    const rows = (await cluster(door, signal)).sessions || [];
    const row = T.resolveId(rows, args.id, SELF);
    const base = `${T.routeBase(row)}/api/sessions/${row.id}`;
    const [recap, open] = await Promise.all([question === null ? get(door, `${base}/recap`, signal).catch(() => null) : null,
      row.waitingFor === 'question' ? get(door, `${base}/pending-question`, signal).catch(() => null) : null]);
    return T.formatSession(row, rows, recap, Date.now(), { question, screen: T.screenQuestions(open) });
  });
  return T.withNote(out, note);
}

async function wtRead(args, signal) {
  const ctx = context();
  const what = T.enumArg(args.what, ['transcript', 'terminal'], 'transcript');
  const final = T.finalArg(args);
  const one = final ? null : T.turnArgs(args);
  const { out, note } = await reading(ctx, signal, async (door) => {
    const row = T.resolveId((await cluster(door, signal)).sessions || [], args.id, SELF);
    const base = `${T.routeBase(row)}/api/sessions/${row.id}`;
    if (final) return T.formatFinal(row, await get(door, `${base}/recap?full=1`, signal));
    if (what === 'transcript') {
      const limit = one ? (one.at ? T.TURNS_ANCHORED : one.turn) : T.intArg(args.limit, T.TURNS_DEFAULT, 1, T.TURNS_MAX);
      const before = args.before ? `&before=${encodeURIComponent(String(args.before))}` : '';
      const page = await get(door, `${base}/transcript?limit=${limit}${before}`, signal);
      return one ? T.formatTurn(page, one) : T.formatTranscript(page, limit);
    }
    const n = T.intArg(args.limit, T.TERMINAL_DEFAULT, 1, T.TERMINAL_MAX);
    const { total } = await get(door, `${base}/scrollback?offset=999999999&limit=1`, signal);
    // Raw scrollback is mostly escapes: read 4x, clean, keep the last n characters.
    const raw = Math.min(n * 4, 524288);
    const want = T.tailOffset(total, raw);
    const page = await get(door, `${base}/scrollback?offset=${want}&limit=${raw}`, signal);
    // A server that drops the query (a peer behind a proxy without #678's fix) answers the HEAD of the scrollback: never label it the tail.
    if (page.offset !== want) throw new Error(`the server answered scrollback offset ${T.line(page.offset, 12)}, not the ${want} asked for (an older server drops the query, or the scrollback shrank between the two reads): the tail was not read, try again`);
    return T.formatTerminal(T.trimSurrogate(page.data), total, n);
  });
  return T.withNote(out, note);
}

/** Did poll error [e] mean the SERVER could not be reached (not: it answered with an error, or its peer is down)? */
const unreachable = (e) => e instanceof R.DoorDown && !(e.cause && e.cause.httpStatus);

async function wtWait(args, signal) {
  const ctx = context();
  const until = T.enumArg(args.until, T.UNTIL, 'change');
  const timeoutSec = T.intArg(args.timeoutSec, T.WAIT_DEFAULT_SEC, 10, T.WAIT_MAX_SEC);
  if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > 20) throw new Error('ids: give 1 to 20 session ids');
  const first = await reading(ctx, signal, async (door) => ({ door, rows: (await cluster(door, signal)).sessions || [] }));
  let current = first.out.door;
  const rows = first.out.rows;
  const notes = first.note ? [first.note] : [];
  const done = (text) => T.withNote(text, notes.join('; '));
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
    if (!watched.some((w) => w.id === r.id)) watched.push({ id: r.id, name: T.line(r.name, 40), key: T.stateKey(r), asked: T.questionsOf(r).map((q) => q.text), misses: 0, row: r });
  }
  if (goneAlready.length) return done(T.waitResult(goneAlready, 'met at the start'));
  // Already true at the start: answer now (idle / needs-you are states, not changes).
  const already = watched.map((w) => ({ w, hit: until === 'idle' && w.row.status === 'idle' ? 'already idle' : until === 'needs-you' && T.blockedOnYou(w.row) ? 'already needs you' : null }))
    .filter((x) => x.hit);
  if (already.length) return done(T.waitResult(already.map((x) => T.waitHitLine(x.w, x.hit, x.w.row)), 'met at the start'));

  // Where each watched session is polled FROM, relative to the CURRENT door: '' = the door's own server, else its proxy to a peer.
  // A session the current door's view does not list is "not listed" (no verdict), never a miss.
  const baseMap = (view) => new Map(view.map((r) => [r.id, T.routeBase(r)]));
  let baseOf = baseMap(rows);
  const started = Date.now();
  const deadline = started + timeoutSec * 1000;
  const downSince = new Map();   // door|base -> {at, label}: first failed poll time, while it keeps failing
  const labelOf = (door, b) => (ctx.remote ? `${door.name}${b ? ' (a peer)' : ''}` : (b ? 'peer' : 'this server'));
  while (Date.now() < deadline) {
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
    if (signal.aborted) throw new Cancelled();
    const bases = [...new Set(watched.filter((w) => baseOf.has(w.id)).map((w) => baseOf.get(w.id)))];
    const lists = new Map();
    const fails = [];
    await Promise.all(bases.map(async (b) => {
      const key = `${current.name}|${b}`;
      try {
        const list = await get(current, `${b}/api/sessions`, signal);
        if (!Array.isArray(list)) throw new Error('not a list');
        lists.set(b, list);
        downSince.delete(key);
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof R.DoorRefused || e instanceof R.ConfigRefusal) throw e;   // a revoked token or a broken config mid-wait: say so
        fails.push(e);
        if (!downSince.has(key)) downSince.set(key, { at: Date.now(), label: labelOf(current, b) });
      }
    }));
    if (signal.aborted) throw new Cancelled();
    // The door itself cannot be reached and nothing could be read from it: go on at the other one (once per round).
    if (ctx.doors.length > 1 && bases.length && lists.size === 0 && fails.some(unreachable)) {
      const next = ctx.doors.find((d) => d !== current);
      try {
        const view = (await cluster(next, signal)).sessions || [];
        notes.push(`${current.name} unreachable, continuing on ${next.name}`);
        current = next;
        baseOf = baseMap(view);
        continue;
      } catch (e) {
        if (signal.aborted) throw new Cancelled();
        if (e instanceof R.DoorRefused || e instanceof R.ConfigRefusal) throw e;
        if (!downSince.has(`${next.name}|`)) downSince.set(`${next.name}|`, { at: Date.now(), label: labelOf(next, '') });
      }
    }
    const hits = [];
    for (let i = 0; i < watched.length; i++) {
      const w = watched[i];
      const b = baseOf.get(w.id);
      const list = b === undefined ? undefined : lists.get(b);
      const row = list ? list.find((r) => r && r.id === w.id) || null : null;
      const v = T.judge(w, until, Boolean(list), row);
      watched[i] = { ...v.w, row: row || w.row };
      if (v.hit) hits.push(T.waitHitLine(w, v.hit, row));
    }
    if (hits.length) return done(T.waitResult(hits, `met after ${Math.round((Date.now() - started) / 1000)} s`));
  }
  // The row of the LAST poll that answered (kept in the loop above), not the key captured at the start: `judge` only
  // refreshes the key on a change, so for until idle / needs-you the start key said "working" about a session now waiting.
  const now = watched.map((w) => `${w.id.slice(0, 8)} "${w.name}" ${T.statusOf(w.row)}${T.questionsOf(w.row).length ? `, holds ${T.questionsOf(w.row).length} open question(s): wt_session shows them` : ''}`);
  const down = [...downSince.values()].map((d) => `${d.label} unreachable since ${new Date(d.at).toISOString()}`);
  return done(T.waitResult(now, `timeout after ${timeoutSec} s: nothing met "${until}"` + (down.length ? `; ${down.join('; ')}` : '') + '. Now:'));
}

// ---------------------------------------------------------------- requests to the owner: wt_start (#739), wt_send (#756), wt_close (#772), wt_ado (#777), wt_restart (#763)

/** [method] [path] on the Mission Control authority -> `{r, door, base}`: the answer, the door it came from and the proxy prefix
 *  that reached it ('' = that door's own server).
 *  LOCAL: this server when it is the authority, else (it answers 409 {role:'peer', authority}) the authority through this
 *  server's cluster proxy.
 *  REMOTE: no proxy. The entry servers are asked directly, each with its own token: the pinned `authority` first, else the one
 *  learnt earlier, else file order. An answer that is not a 409 is the authority's; a 409 names it (it must be one of the entry
 *  servers, or nothing is filed); a target that is the asker, or says "not me" itself, is a disagreement (nothing is filed).
 *  A POST that may have reached a server (a timeout, a reset) is NEVER sent again: only a refused or unresolvable connect is
 *  skipped. [kind] words the unreachable-inbox lines. */
async function findAuthority(ctx, method, path, body, signal, kind) {
  if (!ctx.remote) {
    const r = await request(LOCAL_DOOR, method, path, body, signal);
    const via = r.status === 409 ? T.authorityBase(r.json) : null;
    if (!via) return { r, door: LOCAL_DOOR, base: '' };
    return { r: await request(LOCAL_DOOR, method, via + path, body, signal), door: LOCAL_DOOR, base: via };
  }
  const isPost = method === 'POST';
  const attempt = async (door) => {
    try {
      const r = await request(door, method, path, body, signal);
      // A 5xx says nothing about who the authority is (a proxy in front of a server that restarts): a read goes on, as for a down one.
      return !isPost && r.status >= 500 ? { down: door.name } : { r };
    } catch (e) {
      if (!(e instanceof R.DoorDown) || signal.aborted) throw e;
      if (isPost && !e.notSent) throw new Error(R.inboxDownLine(kind, false));
      return { down: door.name };
    }
  };
  const learnt = ctx.doors.find((d) => d.name === learntAuthority);
  const order = ctx.pinned ? [ctx.pinned] : learnt ? [learnt, ...ctx.doors.filter((d) => d !== learnt)] : ctx.doors;
  const downNames = [];
  for (const door of order) {
    const a = await attempt(door);
    if (a.down) { downNames.push(a.down); continue; }
    const peer = R.peerAnswer(a.r.status, a.r.json);
    if (!peer) { learntAuthority = door.name; return { r: a.r, door, base: '' }; }
    if (door === ctx.pinned) throw new Error(R.disagreeLine());
    const target = R.matchAuthority(ctx.doors, peer);
    if (!target) throw new Error(R.noEntryLine());
    if (target === door) throw new Error(R.disagreeLine());
    const b = await attempt(target);
    if (b.down) throw isPost ? new Error(R.inboxDownLine(kind, true)) : new R.AllDown([target.name]);
    if (R.peerAnswer(b.r.status, b.r.json)) throw new Error(R.disagreeLine());
    learntAuthority = target.name;
    return { r: b.r, door: target, base: '' };
  }
  throw isPost ? new Error(R.inboxDownLine(kind, true)) : new R.AllDown(downNames);
}

const startError = (r) => T.line(r.json && r.json.error, 400) || 'no reason given';

/** Why a start request was refused, with the project ids when the project was the problem (local mode: a remote bridge may not read
 *  /api/mc/projects, so it says the server's words alone). */
async function startRefusal(ctx, r, signal) {
  let text = `the start request was NOT filed (HTTP ${r.status}): ${startError(r)}`;
  if (!ctx.remote && r.status === 400 && /project/i.test(startError(r))) {
    const p = await findAuthority(ctx, 'GET', '/api/mc/projects', undefined, signal, 'start').catch(() => null);
    const list = p && p.r.status === 200 ? T.startProjectsLine(p.r.json) : null;
    if (list) text += `\n${list}`;
  }
  return text;
}

/** Did fetch itself fail (this machine's server is away or did not answer in time), rather than a rule of ours? */
const fetchFailed = (e) => (e instanceof TypeError && Boolean(e.cause)) || (e && e.name === 'TimeoutError');

/** Numbers the tries of one status read: true before each try (after a pause from the second on), false once STATUS_TRIES are
 *  used or STATUS_GRACE_MS have passed (a server that hangs costs HTTP_TIMEOUT_MS a try, so the count alone is no limit). */
function statusTries(signal) {
  const started = Date.now();
  let n = 0;
  return async () => {
    if (n && (n >= STATUS_TRIES || Date.now() - started > STATUS_GRACE_MS)) return false;
    if (n++) { await sleep(STATUS_RETRY_MS, signal); if (signal.aborted) throw new Cancelled(); }
    return true;
  };
}

/** Finds the authority with the first status read of the earlier request [id] (a GET, so it may be sent again). A server that cannot be
 *  reached, or answers a 5xx of its own, is asked again as in readStatus: a hot reload must not end the call. An answer, a refusal
 *  and a disagreement are final. [where] words the giving up. */
async function findByStatus(ctx, kind, id, signal, where) {
  const next = statusTries(signal);
  let last;
  while (await next()) {
    try {
      const A = await findAuthority(ctx, 'GET', `/api/mc/${kind}-request/${id}`, undefined, signal, kind);
      if (A.base || A.r.status < 500) return A;
      last = new Error(`HTTP ${A.r.status}`);
    } catch (e) {
      if (signal.aborted || !(e instanceof R.AllDown || fetchFailed(e))) throw e;
      last = e;
    }
  }
  throw new Error(where(last.message));
}

/** One read of request [id]'s status on authority [A], tried again (statusTries) while the failure is transient (an unreachable server,
 *  a 5xx, an unreadable answer); never again on a refusal of the token (thrown) or a 404. [first] is an answer already in hand
 *  for the first try. -> {st} | {missing: true} | {failed: Error}. */
async function readStatus(A, kind, id, signal, first) {
  let last = new Error('no answer');
  const next = statusTries(signal);
  for (let i = 0; await next(); i++) {
    let r;
    try { r = i === 0 && first ? first : await request(A.door, 'GET', `${A.base}/api/mc/${kind}-request/${id}`, undefined, signal); } catch (e) {
      if (e instanceof Cancelled || signal.aborted || e instanceof R.DoorRefused || e instanceof R.ConfigRefusal) throw e;
      last = e;
      continue;
    }
    if (r.status === 404) return { missing: true };
    if (r.status === 200 && r.json) return { st: r.json };
    if (r.status >= 500 || r.status === 200) { last = new Error(`HTTP ${r.status}`); continue; }
    return { failed: new Error(`the status read answered HTTP ${r.status}: ${startError(r)}`) };
  }
  return { failed: last };
}

/** File a [kind] request with [body] (or look at the earlier one [id]) and wait up to [waitSec] for the owner's
 *  answer: the waiting is here, not in the agent's turns. [refusal] words a refused filing. -> the status answer. */
async function askOwner(ctx, { kind, tool, id, body, waitSec, refusal }, signal) {
  const filing = !id;
  let A;
  let first = null;
  const where = filing
    ? (why) => `request ${id} was filed, but reading its status failed (${T.line(why, 200)}); check it with ${tool} request=${id}`
    : (why) => `reading the status of ${kind} request ${id} failed (${T.line(why, 200)}); try ${tool} request=${id} again. Nothing was filed by this call`;
  if (filing) {
    A = await findAuthority(ctx, 'POST', `/api/mc/${kind}-request`, body, signal, kind);
    const r = A.r;
    if (r.status !== 202 || !r.json || !T.START_ID_RE.test(String(r.json.id))) {
      // A 2xx whose answer cannot be read may still have filed it: never say "NOT filed" about that.
      if (r.status >= 200 && r.status < 300) throw new Error(`the owner's inbox answered HTTP ${r.status}, but its answer could not be read: the ${kind} request may or may not have been filed; ask the owner before filing again`);
      // A 502 or 504 is a proxy's: the server behind it may have taken the POST before the connection failed.
      if (r.status === 502 || r.status === 504) throw new Error(R.inboxDownLine(kind, false));
      throw new Error(await refusal(r));
    }
    id = r.json.id;
  } else {
    // The authority-finding read IS the one status read.
    A = await findByStatus(ctx, kind, id, signal, where);
    first = A.r;
  }
  const gone = filing ? () => where('it is not on the owner\'s inbox') : () => `no ${kind} request ${id} on the owner's inbox (cleared, or never filed). Nothing was filed by this call`;
  const read = async (firstAnswer) => {
    try { return await readStatus(A, kind, id, signal, firstAnswer); } catch (e) {
      if (e instanceof Cancelled || signal.aborted) throw e;
      throw new Error(where(e && e.message));   // a refused token or a broken config mid-way: its own line, with the filing claim that is true
    }
  };
  const deadline = Date.now() + waitSec * 1000;
  let res = await read(first);
  for (;;) {
    if (res.missing) throw new Error(gone());
    if (res.failed) throw new Error(where(res.failed.message));
    if (res.st.status !== 'pending' || Date.now() >= deadline) return res.st;
    await sleep(Math.min(START_POLL_MS, Math.max(0, deadline - Date.now())), signal);
    if (signal.aborted) throw new Cancelled();
    res = await read(null);
  }
}

async function wtStart(args, signal) {
  const ctx = context();
  const a = T.startArgs(args, SELF, ctx.remote);
  return T.formatStart(await askOwner(ctx, { kind: 'start', tool: 'wt_start', id: a.id, body: a.body, waitSec: a.waitSec, refusal: (r) => startRefusal(ctx, r, signal) }, signal));
}

async function wtSend(args, signal) {
  const ctx = context();
  const a = T.sendArgs(args, SELF, ctx.remote);
  let body;
  let note = null;
  if (!a.request) {
    const read = await reading(ctx, signal, async (door) => T.resolveId((await cluster(door, signal)).sessions || [], a.id, SELF, 8).id);
    note = read.note;
    body = { session: read.out, text: a.text, ...(a.answer ? { answer: true } : {}), ...(a.from ? { from: a.from } : {}) };
  }
  const st = await askOwner(ctx, { kind: 'message', tool: 'wt_send', id: a.request, body, waitSec: a.waitSec,
    refusal: (r) => `the message request was NOT filed (HTTP ${r.status}): ${startError(r)}` }, signal);
  return T.withNote(T.formatSend(st), note);
}

async function wtClose(args, signal) {
  const ctx = context();
  const a = T.closeArgs(args, SELF, ctx.remote);
  let body;
  let note = null;
  if (!a.request) {
    const read = await reading(ctx, signal, async (door) => T.resolveId((await cluster(door, signal)).sessions || [], a.id, SELF, 8).id);
    note = read.note;
    body = T.closeBody(read.out, a.from);
  }
  const st = await askOwner(ctx, { kind: 'close', tool: 'wt_close', id: a.request, body, waitSec: a.waitSec,
    refusal: (r) => `the close request was NOT filed (HTTP ${r.status}): ${startError(r)}`
      + (r.status === 409 && r.json && T.START_ID_RE.test(String(r.json.id)) ? `. Check it: wt_close request=${r.json.id}` : '') }, signal);
  return T.withNote(T.formatClose(st), note);
}

async function wtAdo(args, signal) {
  const ctx = context();
  const a = T.adoArgs(args, SELF);
  return T.formatAdo(await askOwner(ctx, { kind: 'ado', tool: 'wt_ado', id: a.request, body: a.body, waitSec: a.waitSec,
    refusal: (r) => `the Azure DevOps request was NOT filed (HTTP ${r.status}): ${startError(r)}` }, signal));
}

async function wtRestart(args, signal) {
  const ctx = context();
  const a = T.restartArgs(args, SELF, ctx.remote);
  return T.formatRestart(await askOwner(ctx, { kind: 'restart', tool: 'wt_restart', id: a.request, body: a.body, waitSec: a.waitSec,
    refusal: (r) => `the restart request was NOT filed (HTTP ${r.status}): ${startError(r)}` }, signal));
}

/** A cloud chat's token totals, into the ledger. The server keeps one total per source + id, so unlike a request it may be sent again:
 *  a server that does not answer is passed over for the other one. */
async function wtUsage(args, signal) {
  const { out, note } = await reading(context(), signal, async (door) => {
    const r = await request(door, 'POST', T.USAGE_ROUTE, args, signal);
    if (door.remote && r.status >= 500) throw new R.DoorDown(door.name, Object.assign(new Error(`HTTP ${r.status}`), { httpStatus: r.status }), false);
    if (r.status !== 200) throw new Error(`NOT recorded (HTTP ${r.status}): ${startError(r)}`);
    return r.json && r.json.changed === false ? 'unchanged' : 'recorded';
  });
  return T.withNote(out, note);
}

const HANDLERS = { wt_sessions: wtSessions, wt_session: wtSession, wt_read: wtRead, wt_wait: wtWait, wt_start: wtStart, wt_send: wtSend, wt_close: wtClose, wt_ado: wtAdo, wt_restart: wtRestart, wt_usage: wtUsage };

// ---------------------------------------------------------------- protocol

/** The JSON-RPC answer to the request [m], or null when it gets none (a cancelled call: MCP says the receiver SHOULD NOT
 *  respond). [ctl] stops the call. [tools] is the whole list: a tool that is not in it is unknown. Shared by stdio (below)
 *  and HTTP (scripts/wt-gateway.js). */
async function respond(m, ctl, tools = T.TOOLS) {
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
      const fn = tools.some((t) => t.name === name) && Object.prototype.hasOwnProperty.call(HANDLERS, name) ? HANDLERS[name] : null;
      if (!fn) return fail(-32602, `unknown tool: ${String(name).slice(0, 60)}`);
      const args = m.params.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {};
      try {
        T.unknownArgs(name, args);
        const text = await fn(args, ctl.signal);
        return ctl.signal.aborted ? null : reply({ content: [{ type: 'text', text: T.capText(text, undefined, T.capOf(name, args)) }] });
      } catch (e) {
        if (e instanceof Cancelled || ctl.signal.aborted) return null;
        return reply({ content: [{ type: 'text', text: T.capText(`${name}: ${T.line(e && e.message, 600)}`) }], isError: true });
      }
    }
    default: return fail(-32601, `method not found: ${String(m.method).slice(0, 60)}`);
  }
}

async function onMessage(m) {
  const isRequest = m && typeof m === 'object' && m.id !== undefined && m.id !== null && typeof m.method === 'string';
  if (m && m.method === 'notifications/cancelled') {
    const c = inflight.get(m.params && m.params.requestId);
    if (c) c.abort();
    return;
  }
  if (!isRequest) return;   // other notifications (initialized, ...) and responses: nothing to answer
  const ctl = new AbortController();
  const name = m.method === 'tools/call' && m.params ? m.params.name : null;
  ctl.wait = ['wt_wait', 'wt_start', 'wt_send', 'wt_close', 'wt_ado', 'wt_restart'].includes(name);
  if (name) inflight.set(m.id, ctl);
  try {
    const answer = await respond(m, ctl);
    if (answer) send(answer);
  } finally {
    if (name) { inflight.delete(m.id); exitWhenIdle(); }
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

const TOUCH_EVERY_MS = 12 * 60 * 60 * 1000;
/** REMOTE: use every entry server's own token once now, and twice a day. A token near its end renews when it is used, and in daily
 *  work only the first server that answers is asked, so the other one's would end unused. A server that is off, or refuses, is
 *  tried again next time; that server tells the owner itself when its token nears its end. */
function touchDoors() {
  const once = async () => {
    let doors = [];
    try { const c = context(); if (c.remote) doors = c.doors; } catch { return; } // an unusable config is said by the next call
    await Promise.all(doors.map((d) => request(d, 'GET', '/api/scoped-token/self', undefined, new AbortController().signal).catch(() => {})));
  };
  setInterval(once, TOUCH_EVERY_MS).unref();
  return once();
}

if (require.main === module) main();

module.exports = { onMessage, respond, touchDoors, HANDLERS };
