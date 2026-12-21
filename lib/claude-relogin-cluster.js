'use strict';
// #764 - renewing every machine's Claude logins in ONE sitting, and telling the owner when it is due.
//
// Each login has a FIXED deadline about 30 days out, and the owner's click per machine and account
// cannot be scripted. So the server that SERVES the page (the PC the owner sits at) does the rest:
// it starts the renewal on every machine whose login falls due within a window (so they all fall due
// together: one sitting a month), relays each browser redirect to the machine that owns it, and a
// daily rule pushes ONE notice when something is nearly out.
//
// Pure rules first (each unit-tested), then the orchestrator, whose machine access is injected so
// a test drives it with fake peers. The per-machine owner is lib/claude-relogin.js; this file never
// reads a login file and never sees a token.
const { createPeerReads } = require('./peer-reads');

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 25;      // renew every login due within this many days
const RECENT_DAYS = 3;       // ...unless it was renewed within this many
const ALERT_DAYS = 5;        // push a notice when a login is this close (or past)
const MAX_RELAY_RESTARTS = 4; // a login whose relay port cannot be bound is restarted at most this often

/** A request named a machine that is not this one or a cluster peer (the route answers 404). */
class NoSuchMachine extends Error {
  constructor() { super('no such machine'); this.name = 'NoSuchMachine'; }
}

const ACTIVE_PHASES = new Set(['starting', 'waiting', 'delivered', 'verifying']);
const sameEmail = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/** The logins one machine holds, from claudeAccount.status(): the active one with its live numbers,
 *  then the saved ones (the saved copy of the active account is dropped: its numbers are older). */
function loginsOf(accountStatus, now = Date.now()) {
  const out = [];
  const add = (l, active) => {
    if (!l || l.broken || !l.email) return;
    const at = typeof l.refreshExpiresAt === 'number' ? l.refreshExpiresAt : null;
    out.push({
      label: l.label || l.email, email: l.email, organization: l.organization || null, active,
      refreshExpiresAt: at, daysLeft: at === null ? null : Math.round(((at - now) / DAY_MS) * 10) / 10,
    });
  };
  const s = accountStatus || {};
  if (s.active) add(s.active, true);
  for (const l of s.saved || []) if (l && !l.active) add(l, false);
  return out;
}

// #817 - a login is (machine, TARGET, email): the Duet bridge usually holds the same email as the host.
// Only the bridge is named (`target: 'bridge'`); a row, a request and a relay key without it are the host's.
const isBridge = (x) => !!x && x.target === 'bridge';
const targetOf = (x) => (isBridge(x) ? { target: 'bridge' } : {});
const sameLogin = (a, b) => isBridge(a) === isBridge(b) && sameEmail(a.email, b.email);

/** One machine's view as the rules read it. The wire keeps the bridge's logins in fields of their own, so
 *  an orchestrator that predates the bridge can never take one for the host's and renew the wrong login. */
function mergeBridge(v) {
  const host = (list) => (list || []).map((x) => { const { target, ...rest } = x; return rest; });
  const bridge = (list) => (list || []).map((x) => ({ ...x, target: 'bridge' }));
  return {
    logins: [...host(v.logins), ...bridge(v.bridgeLogins)],
    relogins: [...host(v.relogins), ...bridge(v.bridgeRelogins)],
  };
}

function inFlight(machine, login) {
  return (machine.relogins || []).some((r) => sameLogin(r, login) && ACTIVE_PHASES.has(r.phase));
}
function renewedRecently(machine, login, now, recentDays) {
  return (machine.relogins || []).some((r) => sameLogin(r, login) && r.phase === 'installed' && typeof r.finishedAt === 'number' &&
    now - r.finishedAt < recentDays * DAY_MS);
}
const usable = (m) => m && m.reachable && m.supported !== false;

/**
 * Which logins to renew now (edge 14): every login on every reachable, renewal-capable machine whose
 * deadline is within [windowDays], except one already being renewed or renewed within [recentDays].
 * A login with no known deadline is listed as `unknown`, never planned. A renewal is keyed by the email
 * (one folder, one relay), so a machine that holds ONE email in several organizations renews only the
 * ACTIVE one: the others are skipped, in words, never planned twice (the second start would find the first).
 * machines: [{ name, reachable, supported, logins, relogins }]
 */
function planRenewal(machines, { now = Date.now(), windowDays = WINDOW_DAYS, recentDays = RECENT_DAYS } = {}) {
  const planned = [];
  const skipped = [];
  const unknown = [];
  for (const m of machines || []) {
    if (!usable(m)) continue;
    const perEmail = new Map();
    for (const l of (m.logins || []).filter((x) => !isBridge(x))) { // organizations are a host matter
      const k = String(l.email).toLowerCase();
      perEmail.set(k, (perEmail.get(k) || 0) + 1);
    }
    for (const l of m.logins || []) {
      const row = { machine: m.name, email: l.email, label: l.label, daysLeft: l.daysLeft, ...targetOf(l) };
      if (l.refreshExpiresAt === null || l.refreshExpiresAt === undefined) { unknown.push(row); continue; }
      if (l.refreshExpiresAt - now > windowDays * DAY_MS) { skipped.push({ ...row, why: 'not due yet' }); continue; }
      if (perEmail.get(String(l.email).toLowerCase()) > 1 && !l.active) {
        skipped.push({ ...row, why: 'the same email is in another organization on this machine: only its active login is renewed (make this one active first)' });
        continue;
      }
      if (inFlight(m, l)) { skipped.push({ ...row, why: 'already being renewed' }); continue; }
      if (renewedRecently(m, l, now, recentDays)) { skipped.push({ ...row, why: 'renewed recently' }); continue; }
      planned.push(row);
    }
  }
  return { planned, skipped, unknown };
}

const pad = (n) => String(n).padStart(2, '0');
/** The local calendar day, `YYYY-MM-DD`: the unit of "one notice a day". */
function dayKey(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dueWhen(daysLeft) {
  if (daysLeft < 0) return 'expired';
  if (daysLeft < 1) return 'in under a day';
  const d = Math.floor(daysLeft);
  return `in ${d} day${d === 1 ? '' : 's'}`;
}

/**
 * The daily notice: due = a login within [alertDays] of its deadline (one already past counts), on a
 * reachable machine, with no renewal in flight. ONE a day (`lastAlertDay`), none while nothing is due.
 * Returns { send, due, day, message } - `message` is the ntfy payload.
 */
function alertDecision({ machines, now = Date.now(), alertDays = ALERT_DAYS, lastAlertDay = null, publicUrl = null } = {}) {
  const due = [];
  for (const m of machines || []) {
    if (!m || !m.reachable) continue;
    for (const l of m.logins || []) {
      if (typeof l.refreshExpiresAt !== 'number') continue;
      if (l.refreshExpiresAt - now > alertDays * DAY_MS) continue;
      if (inFlight(m, l)) continue;
      due.push({ machine: m.name, label: l.label, email: l.email, daysLeft: l.daysLeft, ...targetOf(l) });
    }
  }
  due.sort((a, b) => a.daysLeft - b.daysLeft);
  const day = dayKey(now);
  const send = due.length > 0 && lastAlertDay !== day;
  const base = publicUrl ? String(publicUrl).replace(/\/+$/, '') : null;
  const lines = due.slice(0, 8).map((d) => `${d.machine}: ${isBridge(d) ? `Duet bridge (${d.label})` : d.label} ${dueWhen(d.daysLeft)}`);
  if (due.length > 8) lines.push(`and ${due.length - 8} more`);
  const message = due.length ? {
    title: 'Claude logins need renewing',
    message: `${lines.join('; ')}. Open web-terminal on a PC and press Renew logins.`,
    priority: 4,
    tags: ['key'],
    click: base ? `${base}/claude-logins` : undefined,
  } : null;
  return { send, due, day, message };
}

/**
 * @param {object} deps
 * @param {{name: string}} deps.self
 * @param {{view: Function, start: Function, deliver: Function, cancel: Function}} deps.local   this machine's relogin owner (async);
 *        `cancel(email)` ends one login on this machine
 * @param {() => Array<{name: string, url: string}>} deps.peers
 * @param {(peer, method: string, path: string, body?: object) => Promise<{ok: boolean, status: number, json: object}>} deps.callPeer
 *        rejects when the peer cannot be reached
 * @param {{ensure: Function, status: Function}} deps.relay
 */
function createOrchestrator(deps) {
  const now = deps.now || Date.now;
  const reads = deps.reads || createPeerReads();
  const log = deps.log || ((m) => console.log(`[claude-relogin] ${m}`));
  const opts = () => ({ windowDays: WINDOW_DAYS, recentDays: RECENT_DAYS, alertDays: ALERT_DAYS, ...(deps.options ? deps.options() : {}) });
  const relayFailed = new Map(); // key -> reason: a login whose relay could not be bound after every restart

  async function localMachine() {
    try {
      const v = await deps.local.view();
      return { name: deps.self.name, self: true, reachable: true, supported: v.support ? v.support.ok : true, reason: v.support && !v.support.ok ? v.support.reason : undefined,
        ...mergeBridge(v), error: v.error };
    } catch (e) {
      return { name: deps.self.name, self: true, reachable: true, supported: false, reason: e.message, logins: [], relogins: [] };
    }
  }

  // One peer, one record, never a throw (#715: a down peer is answered from its last record at once).
  function peerMachine(peer) {
    return reads.read(peer.url, async () => {
      let r;
      try { r = await deps.callPeer(peer, 'GET', '/api/claude-account/relogin'); } catch (e) {
        return { online: false, name: peer.name, reachable: false, reason: e && e.message ? e.message : 'unreachable', logins: [], relogins: [] };
      }
      if (r.status === 404) return { online: true, name: peer.name, reachable: true, supported: false, reason: 'update this machine', logins: [], relogins: [] };
      if (r.status === 401 || r.status === 403) return { online: false, needsAuth: true, name: peer.name, reachable: false, reason: 'no valid login for this machine', logins: [], relogins: [] };
      if (!r.ok) return { online: false, name: peer.name, reachable: false, reason: `answered ${r.status}`, logins: [], relogins: [] };
      const v = r.json || {};
      return { online: true, name: peer.name, reachable: true, supported: v.support ? v.support.ok : true, reason: v.support && !v.support.ok ? v.support.reason : undefined,
        ...mergeBridge(v) };
    }).then((rec) => ({ name: peer.name, url: peer.url, ...rec, reachable: rec.reachable !== false && rec.online !== false }));
  }

  /** Every machine's logins and renewals; a machine that cannot answer is listed, never waited on. */
  async function machines() {
    const peers = (deps.peers() || []).filter((p) => p && p.url && p.name);
    return Promise.all([localMachine(), ...peers.map(peerMachine)]);
  }

  const keyOf = (machine, login) => `${machine}|${isBridge(login) ? 'bridge|' : ''}${String(login.email).toLowerCase()}`;
  const peerNamed = (name) => (deps.peers() || []).find((p) => p && p.name === name);

  // A peer that predates the bridge ignores `target` and would act on its HOST login: ask it what it is NOW
  // (a rollback since the page was drawn counts) before any bridge request is sent to it.
  async function requireBridge(peer, login) {
    if (!isBridge(login)) return;
    const r = await deps.callPeer(peer, 'GET', '/api/claude-account/relogin');
    if (!r.ok || !r.json || !Array.isArray(r.json.bridgeLogins)) throw new Error('that machine does not report a Duet bridge login: update this machine');
  }

  async function startOn(machine, login, restart) {
    const { email } = login;
    if (machine.self) return deps.local.start(email, { restart, ...targetOf(login) });
    const peer = peerNamed(machine.name);
    if (!peer) throw new NoSuchMachine();
    await requireBridge(peer, login);
    const r = await deps.callPeer(peer, 'POST', '/api/claude-account/relogin/start', { email, restart: !!restart, ...targetOf(login) });
    if (!r.ok) throw new Error((r.json && r.json.error) || `answered ${r.status}`);
    return r.json;
  }

  /**
   * Bind the browser PC's relay for every PEER login waiting on a port. A port that cannot be bound
   * (Windows holds it back, or another program has it) restarts THAT peer's login for a new port,
   * at most MAX_RELAY_RESTARTS times, then it is reported and left (edge 3).
   */
  async function syncRelay(list) {
    const ms = list || await machines();
    const targets = [];
    const byKey = new Map();
    for (const m of ms) {
      if (m.self || !m.reachable) continue;
      for (const r of m.relogins || []) {
        if (r.phase !== 'waiting' || !Number.isInteger(r.port)) continue;
        const key = keyOf(m.name, r);
        targets.push({ key, port: r.port });
        byKey.set(key, { machine: m, relogin: r });
      }
    }
    const results = await deps.relay.ensure(targets);
    for (const key of [...relayFailed.keys()]) if (!byKey.has(key)) relayFailed.delete(key); // the login ended
    for (const res of results) {
      if (res.ok) { relayFailed.delete(res.key); continue; }
      const { machine, relogin } = byKey.get(res.key);
      if ((relogin.attempt || 1) >= MAX_RELAY_RESTARTS) {
        relayFailed.set(res.key, `port ${res.port} cannot be listened on here (${res.error}) after ${relogin.attempt} tries`);
        continue;
      }
      log(`relay port ${res.port} for ${machine.name} failed (${res.error}); asking it for a new one`);
      try { await startOn(machine, relogin, true); } catch (e) { relayFailed.set(res.key, `restart failed: ${e.message}`); }
    }
    return results;
  }

  /** The page's view: every machine, and what the relay is doing. Also re-binds the relay (a hot reload forgets it). */
  async function overview() {
    const ms = await machines();
    try { await syncRelay(ms); } catch (e) { log(`relay sync failed: ${e.message}`); }
    return {
      at: now(), self: deps.self.name, options: opts(), machines: ms,
      relay: deps.relay.status(), relayFailed: Object.fromEntries(relayFailed),
    };
  }

  /** Start every renewal that is due (edge 14). `only`: [{ machine?, email?, target? }] narrows it (an email
   *  without a target means the host's login); `force` ignores the window. */
  async function renew({ only, force } = {}) {
    const ms = await machines();
    const o = opts();
    const plan = planRenewal(ms, { now: now(), windowDays: force ? Infinity : o.windowDays, recentDays: force ? 0 : o.recentDays });
    const wanted = Array.isArray(only) && only.length ? plan.planned.filter((p) => only.some((w) => (!w.machine || w.machine === p.machine) && (!w.email || sameEmail(w.email, p.email)) &&
      (w.target ? isBridge(w) === isBridge(p) : !w.email || !isBridge(p)))) : plan.planned;
    const settled = await Promise.allSettled(wanted.map(async (p) => {
      const machine = ms.find((m) => m.name === p.machine);
      return { ...p, state: await startOn(machine, p, false) };
    }));
    const started = settled.map((s, i) => (s.status === 'fulfilled'
      ? { machine: wanted[i].machine, email: wanted[i].email, ...targetOf(wanted[i]), ok: true, state: s.value.state }
      : { machine: wanted[i].machine, email: wanted[i].email, ...targetOf(wanted[i]), ok: false, error: s.reason && s.reason.message ? s.reason.message : String(s.reason) }));
    try { await syncRelay(); } catch (e) { log(`relay sync failed: ${e.message}`); }
    return { started, skipped: plan.skipped, unknown: plan.unknown };
  }

  /** Cancel one machine's login for [email]: this machine through `local.cancel`, a peer through its
   *  cancel route. An unknown machine rejects with NoSuchMachine. Resolves the resulting state. */
  async function cancel({ machine, email, target }) {
    if (machine === deps.self.name) return deps.local.cancel(email, targetOf({ target }).target);
    const peer = peerNamed(machine);
    if (!peer) throw new NoSuchMachine();
    await requireBridge(peer, { target });
    const r = await deps.callPeer(peer, 'POST', '/api/claude-account/relogin/cancel', { email, ...targetOf({ target }) });
    if (!r.ok) throw new Error((r.json && r.json.error) || `answered ${r.status}`);
    return r.json;
  }

  /** A browser redirect reached this PC's relay for [key]: hand it to the machine that owns the login. */
  async function onCallback(key, { code, state }) {
    const sep = key.indexOf('|');
    const peer = peerNamed(key.slice(0, sep));
    if (!peer) return { ok: false, error: 'unknown machine' };
    try {
      const rest = key.slice(sep + 1);
      const bridge = rest.startsWith('bridge|'); // an email holds no '|'
      const r = await deps.callPeer(peer, 'POST', '/api/claude-account/relogin/deliver',
        { email: bridge ? rest.slice('bridge|'.length) : rest, code, state, ...(bridge ? { target: 'bridge' } : {}) });
      return r.ok ? { ok: true } : { ok: false, error: (r.json && r.json.error) || `answered ${r.status}` };
    } catch (e) { return { ok: false, error: e && e.message ? e.message : 'unreachable' }; }
  }

  /** The daily rule. [getLastDay]/[setLastDay] persist the day of the last notice; [notify] sends it. */
  async function dailyCheck({ getLastDay, setLastDay, notify, publicUrl }) {
    const o = opts();
    const d = alertDecision({ machines: await machines(), now: now(), alertDays: o.alertDays, lastAlertDay: getLastDay(), publicUrl });
    if (!d.send) return { sent: false, due: d.due.length };
    await notify(d.message);
    setLastDay(d.day);
    return { sent: true, due: d.due.length, message: d.message };
  }

  return { overview, renew, cancel, syncRelay, onCallback, dailyCheck, machines };
}

module.exports = {
  loginsOf, planRenewal, alertDecision, dayKey, createOrchestrator, NoSuchMachine,
  WINDOW_DAYS, RECENT_DAYS, ALERT_DAYS, MAX_RELAY_RESTARTS,
};
