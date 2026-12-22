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
const MORNING_HOUR = 8;       // #797: nothing starts by itself before this local hour, whatever the quiet hours say

/** A request named a machine that is not this one or a cluster peer (the route answers 404). */
class NoSuchMachine extends Error {
  constructor() { super('no such machine'); this.name = 'NoSuchMachine'; }
}

const ACTIVE_PHASES = new Set(['starting', 'waiting', 'delivered', 'verifying']);
const RESTARTABLE_PHASES = new Set(['wrong-account', 'expired', 'refused', 'failed', 'cancelled']);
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
function alertDecision({ machines, now = Date.now(), alertDays = ALERT_DAYS, lastAlertDay = null, publicUrl = null, includeContent = true } = {}) {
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
    // includeContent off (#848): no machine or account name leaves; the words say only that a renewal is wanted.
    message: includeContent ? `${lines.join('; ')}. Open web-terminal on a PC and press Renew logins.` : 'Claude logins need renewing. Open web-terminal on a PC and press Renew logins.',
    priority: 4,
    tags: ['key'],
    click: base ? `${base}/claude-logins` : undefined,
  } : null;
  return { send, due, day, message };
}

// What a machine says about who may act for the cluster (#797): booleans only, never device data.
// An older peer says nothing: it is never a candidate (canNotify stays false) and never frozen.
function actorFacts(v) {
  return { canNotify: !!(v && v.canNotify === true), auto: !(v && v.auto === false), frozen: !!(v && v.frozen === true) };
}

const byName = (a, b) => String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase());
/**
 * D1 (#797): the ONE machine that starts renewals by itself and sends the notice - among the reachable,
 * renewal-capable machines that have a registered push device and have not switched it off
 * (config relogin.auto), the first by name, case-insensitive. Every machine computes the same answer from
 * the same overview, so a split network at worst yields two actors (idempotent: see autoPlan).
 */
function pickActor(machines) {
  const c = (machines || []).filter((m) => usable(m) && m.canNotify === true && m.auto !== false).sort(byName);
  return c.length ? c[0].name : null;
}
/** Why there is no actor, in words, for the overview. */
function noActorReason(machines) {
  const ms = (machines || []).filter(usable);
  if (!ms.length) return 'no machine can renew logins';
  if (!ms.some((m) => m.canNotify === true)) return 'no machine has a registered push device, so nobody could be told: nothing is started by itself';
  return 'every machine with a push device has relogin.auto turned off';
}

const latestRelogin = (machine, login) => (machine.relogins || [])
  .filter((r) => sameLogin(r, login))
  .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] || null;
const WRONG_ACCOUNT_PER_DAY = 2;
const loginKey = (machine, login) => `${machine}|${isBridge(login) ? 'bridge|' : ''}${String(login.email).toLowerCase()}`;

/**
 * D2 + edge cases 3-6 (#797): what the actor starts on this tick. Pure.
 *  - the candidates are planRenewal's (every login in the window on a reachable machine, none in flight or
 *    just renewed), so one sitting a month; but nothing starts unless one of them is within [alertDays]
 *    (or past its deadline);
 *  - a renewal that ended `wrong-account` is started again at once, at most WRONG_ACCOUNT_PER_DAY a day per
 *    login (`wrong`: key -> { day, count });
 *  - any other ended one (expired, refused, failed, cancelled) waits for the next calendar day: no retry loop;
 *  - that restart does not wait for a login within [alertDays]: it is the sitting already under way;
 *  - a machine under a usage freeze is skipped (its install runs a test `claude -p`), and named.
 * `blocked` = the DUE logins that will not be started now (frozen, or held after a failed try): the notice
 * names them when nothing else reached waiting. A cancelled one is the owner's own choice, not listed.
 * Returns { start: [{machine, email, target?, daysLeft, wrong}], held, blocked, frozen: [machine], unreachable: [machine] }.
 */
function autoPlan({ machines, now = Date.now(), alertDays = ALERT_DAYS, windowDays = WINDOW_DAYS, recentDays = RECENT_DAYS, wrong = {} } = {}) {
  const today = dayKey(now);
  const plan = planRenewal(machines, { now, windowDays, recentDays });
  const eligible = [];
  const held = [];
  const blocked = [];
  const frozen = new Set();
  const isDue = (p) => typeof p.daysLeft === 'number' && p.daysLeft <= alertDays;
  const block = (p, why) => { if (isDue(p)) blocked.push({ machine: p.machine, email: p.email, ...targetOf(p), why }); };
  for (const p of plan.planned) {
    const m = (machines || []).find((x) => x.name === p.machine);
    if (m && m.frozen) { frozen.add(m.name); block(p, 'usage freeze'); continue; }
    const last = m ? latestRelogin(m, p) : null;
    let isWrong = false;
    if (last && !ACTIVE_PHASES.has(last.phase) && last.phase !== 'installed') {
      const w = wrong[loginKey(p.machine, p)];
      const used = w && w.day === today ? w.count : 0;
      if (last.phase === 'wrong-account' && used < WRONG_ACCOUNT_PER_DAY) isWrong = true;
      // An expiry is the end of the day it was STARTED on: nobody clicked for 8 hours, often past midnight.
      else if (typeof last.finishedAt === 'number' && dayKey(last.phase === 'expired' && last.createdAt ? last.createdAt : last.finishedAt) === today) {
        held.push({ ...p, why: `${last.phase} today: tried again tomorrow` });
        if (last.phase !== 'cancelled') block(p, `${last.phase} today`);
        continue;
      }
    }
    eligible.push({ ...p, wrong: isWrong });
  }
  return {
    start: eligible.some(isDue) ? eligible : eligible.filter((p) => p.wrong),
    held,
    blocked,
    frozen: [...frozen].sort(),
    unreachable: (machines || []).filter((m) => m && !m.reachable).map((m) => m.name).sort(),
  };
}

/**
 * D3 (#797): the owner's notice. Sent when a renewal waits for the click and none went out today; it names
 * the accounts and machines, and says what was not started (unreachable, usage freeze). [includeContent]
 * false (ntfy.includeContent) keeps every name off the relay: the words say only that a click is wanted.
 * [problems] = due logins that could not be started. With nothing waiting and nothing under way, THEY are
 * the notice (`problem: true`), once a day on a mark of their own (`lastProblemDay`), so it never uses up
 * the day's notice that carries the link. It has no link (ceilingAt 0).
 * Pure. Returns { send, problem, day, waiting, title, message, ceilingAt }.
 */
function noticeDecision({ machines, now = Date.now(), lastNoticeDay = null, lastProblemDay = null, problems = [], includeContent = true } = {}) {
  const day = dayKey(now);
  const waiting = [];
  let ceilingAt = 0;
  for (const m of machines || []) {
    if (!m || !m.reachable) continue;
    for (const r of m.relogins || []) {
      if (r.phase !== 'waiting') continue;
      waiting.push({ machine: m.name, email: r.email, ...targetOf(r) });
      ceilingAt = Math.max(ceilingAt, r.ceilingAt || 0);
    }
  }
  const frozen = (machines || []).filter((m) => m && m.reachable && m.frozen).map((m) => m.name).sort();
  const unreachable = (machines || []).filter((m) => m && !m.reachable).map((m) => m.name).sort();
  const underWay = (machines || []).some((m) => m && m.reachable && (m.relogins || []).some((r) => ACTIVE_PHASES.has(r.phase)));
  const problem = !underWay && problems.length > 0 && lastNoticeDay !== day && lastProblemDay !== day;
  const send = problem || (waiting.length > 0 && lastNoticeDay !== day);
  const notStarted = problems.slice(0, 6).map((p) => `${isBridge(p) ? 'Duet bridge on ' : ''}${p.machine}: ${p.email} (${p.why})`).join('; ');
  if (problem) {
    return {
      send, problem, day, waiting, ceilingAt: 0, contentFree: !includeContent, title: 'Claude logins could not start',
      message: includeContent ? `Due, and not started: ${notStarted}. Open Claude logins on your PC.`
        : 'Claude logins are due but could not be started. Open Claude logins on your PC.',
    };
  }
  const title = 'Claude logins need your click';
  let message = 'Open Claude logins on your PC and click Authorize.';
  if (includeContent) {
    const byAcct = new Map();
    for (const w of waiting) {
      const k = w.email.toLowerCase();
      if (!byAcct.has(k)) byAcct.set(k, { email: w.email, machines: [] });
      byAcct.get(k).machines.push(isBridge(w) ? `Duet bridge on ${w.machine}` : w.machine);
    }
    const parts = [...byAcct.values()].slice(0, 6).map((a) => `${a.email} (${a.machines.join(', ')})`);
    message = `Authorize ${parts.join('; ')}. Open Claude logins on your PC.`;
    if (unreachable.length) message += ` Not reachable, not started: ${unreachable.join(', ')}.`;
    if (frozen.length) message += ` Usage freeze, not started: ${frozen.join(', ')}.`;
    if (notStarted) message += ` Could not start: ${notStarted}.`;
  }
  return { send, problem, day, waiting, title, message, ceilingAt, contentFree: !includeContent }; // #848: how the words were made
}

/** A restart named a machine and email that no renewal in the overview matches (the page's link may only restart a listed one). */
class NotListed extends Error {
  constructor() { super('no such renewal'); this.name = 'NotListed'; }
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
        ...mergeBridge(v), error: v.error, ...actorFacts(v) };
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
        ...mergeBridge(v), ...actorFacts(v) };
    }).then((rec) => ({ name: peer.name, url: peer.url, ...rec, reachable: rec.reachable !== false && rec.online !== false }));
  }

  /** Every machine's logins and renewals; a machine that cannot answer is listed, never waited on. */
  async function machines() {
    const peers = (deps.peers() || []).filter((p) => p && p.url && p.name);
    return Promise.all([localMachine(), ...peers.map(peerMachine)]);
  }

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
        const key = loginKey(m.name, r);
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
    const actor = pickActor(ms);
    return {
      at: now(), self: deps.self.name, options: opts(), machines: ms,
      relay: deps.relay.status(), relayFailed: Object.fromEntries(relayFailed),
      auto: actor ? { actor } : { actor: null, why: noActorReason(ms) },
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
  async function dailyCheck({ getLastDay, setLastDay, notify, publicUrl, includeContent = true }) {
    const o = opts();
    const d = alertDecision({ machines: await machines(), now: now(), alertDays: o.alertDays, lastAlertDay: getLastDay(), publicUrl, includeContent });
    if (!d.send) return { sent: false, due: d.due.length };
    await notify(d.message);
    setLastDay(d.day);
    return { sent: true, due: d.due.length, message: d.message };
  }

  /**
   * Restart ONE renewal that the overview lists (the page's signed link may do only this, #797 D5): the machine
   * and email must be in a fresh listing, or it throws NotListed - nothing a caller names is started otherwise.
   */
  async function restartListed({ machine, email, target }) {
    if (typeof machine !== 'string' || typeof email !== 'string') throw new NotListed();
    const ms = await machines();
    const m = ms.find((x) => x.name === machine && x.reachable);
    const login = { email, ...targetOf({ target }) };
    const mine = (m && m.relogins || []).filter((r) => sameLogin(r, login));
    if (!m || !mine.length) throw new NotListed();
    // The page offers Restart only on a finished renewal that did not install: the server holds the same line, so a link
    // cannot wipe a login the owner has already approved (delivered / verifying) or start over one still waiting.
    if (mine.some((r) => ACTIVE_PHASES.has(r.phase)) || !mine.some((r) => RESTARTABLE_PHASES.has(r.phase) || r.code === 'wrong-account' || r.code === 'wrong-org')) throw new NotListed();
    // restart:false - a failed, retryable login is already approved: it is tested again, never wiped for a new click.
    const state = await startOn(m, login, false);
    try { await syncRelay(); } catch (e) { log(`relay sync failed: ${e.message}`); }
    return { state };
  }

  /** The latest ceiling of the renewals waiting for a click: when a link minted now must end. 0 = none waits. */
  async function waitingCeiling() {
    return noticeDecision({ machines: await machines(), now: now() }).ceilingAt;
  }

  /**
   * The actor's tick (#797 D1-D3): if THIS machine is the actor (and relogin.auto is on, and it is not quiet
   * hours), start what autoPlan says, then send the day's notice once. Everything here is idempotent: a
   * renewal in flight is never started again (planRenewal), so two machines that both think they act at worst
   * send two notices. [deps.autoState] = { load(), save(o) } keeps { noticeDay, wrong } across a restart.
   */
  let ticking = false; // one tick at a time on this machine: a slow tick must not be overtaken by the next (two notices, two starts)
  async function autoTick() {
    if (ticking) return { acted: false, why: 'a tick is already running' };
    ticking = true;
    try { return await autoTickOnce(); } finally { ticking = false; }
  }
  async function autoTickOnce() {
    const ms = await machines();
    const actor = pickActor(ms);
    if (!actor) return { acted: false, why: noActorReason(ms) };
    if (actor !== deps.self.name) return { acted: false, why: `${actor} acts` };
    if (deps.autoEnabled && !deps.autoEnabled()) return { acted: false, why: 'relogin.auto is off here' };
    if (deps.quiet && deps.quiet()) return { acted: false, why: 'quiet hours' };
    if (new Date(now()).getHours() < MORNING_HOUR) return { acted: false, why: 'before the morning hour' };
    const st = (deps.autoState && deps.autoState.load()) || {};
    const wrong = st.wrong && typeof st.wrong === 'object' ? st.wrong : {};
    const o = opts();
    const t = now();
    const today = dayKey(t);
    const plan = autoPlan({ machines: ms, now: t, alertDays: o.alertDays, windowDays: o.windowDays, recentDays: o.recentDays, wrong });
    const started = [];
    await Promise.all(plan.start.map(async (p) => {
      const machine = ms.find((m) => m.name === p.machine);
      if (p.wrong) { const k = loginKey(p.machine, p); const w = wrong[k]; wrong[k] = { day: today, count: (w && w.day === today ? w.count : 0) + 1 }; }
      let error;
      try {
        const state = await startOn(machine, p, false);
        if (state && RESTARTABLE_PHASES.has(state.phase)) error = state.error || state.phase;
      } catch (e) { error = e && e.message ? e.message : String(e); }
      if (error) log(`start refused on ${p.machine} for ${p.email}${isBridge(p) ? ' (Duet bridge)' : ''}: ${error}`);
      started.push({ machine: p.machine, email: p.email, ...targetOf(p), ok: !error, ...(error ? { error } : {}) });
    }));
    // No syncRelay here: the tick runs on a machine nobody sits at, and a port IT cannot bind would restart an
    // attempt being approved on another PC. The page's overview binds, on the PC the owner is at.
    const problems = [...started.filter((s) => !s.ok).map((s) => ({ ...s, why: 'the start was refused' })), ...plan.blocked];
    const fresh = plan.start.length ? await machines() : ms;
    const includeContent = deps.includeContent ? deps.includeContent() !== false : true;
    const n = noticeDecision({ machines: fresh, now: t, lastNoticeDay: st.noticeDay || null, lastProblemDay: st.problemDay || null, problems, includeContent });
    let sent = false;
    let noticeError;
    if (n.send) {
      try { await deps.notify(n); st[n.problem ? 'problemDay' : 'noticeDay'] = n.day; sent = true; } catch (e) { noticeError = e && e.message ? e.message : String(e); log(`notice failed: ${noticeError}`); }
    }
    // Prune what is not today's, then persist (the wrong-account count and the notice day survive a restart).
    for (const k of Object.keys(wrong)) if (!wrong[k] || wrong[k].day !== today) delete wrong[k];
    if (deps.autoState) deps.autoState.save({ ...st, wrong });
    return { acted: true, started, held: plan.held, frozen: plan.frozen, unreachable: plan.unreachable, notice: { sent, ...(noticeError ? { error: noticeError } : {}) } };
  }

  return { overview, renew, cancel, syncRelay, onCallback, dailyCheck, machines, restartListed, waitingCeiling, autoTick };
}

module.exports = {
  loginsOf, planRenewal, alertDecision, dayKey, createOrchestrator, NoSuchMachine, NotListed,
  pickActor, noActorReason, autoPlan, noticeDecision, WRONG_ACCOUNT_PER_DAY, MORNING_HOUR,
  WINDOW_DAYS, RECENT_DAYS, ALERT_DAYS, MAX_RELAY_RESTARTS,
};
