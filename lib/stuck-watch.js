'use strict';
// --- #1021 A stuck session nobody saw ----------------------------------------------------------
//
// Unfinished work, nothing running under it, nothing it is known to wait for, silent for 3 h, and no
// supervisor case opened on it since it last did anything. It only COUNTS: nothing is typed, pushed or
// opened. The supervisor's scan (server.js, after the case dispatch) calls [stuckScan] and appends the
// lines it answers to logs/stuck.jsonl; lib/usage-week.js counts them per week.
//
//   {event:'watching', at}   the scan could judge sessions in this clock hour (at most one an hour; the
//                            first one says recording began)
//   {event:'stuck', at, key, id, server, since, silentMs}   one per episode; key = `id|lastActivity`
//
// Silence is counted only over time the scan was RUNNING: after a restart, a laptop's sleep or a usage
// freeze no session reads as hours silent. A quiet spell something explains (live work, a live child, a
// cap, a wait the server watches, a hand-off) starts the count over.
//
// Pure: no I/O, no clock.

const { wakeable } = require('./supervisor');
const { hookAt } = require('./supervisor-cases');
const { isService } = require('./service-session');
const { DELIVERED_STATES, isUnfiledRef } = require('./session-brief');

const STUCK_AFTER_MS = 3 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
/** A longer step between two scans is time nobody watched. */
const MAX_GAP_MS = 5 * 60 * 1000;

/** The state to start from, given every line already in the log (both generations): what was counted. */
function seedState(lines) {
  const counted = new Map(); // session id -> the newest `since` a line was written for
  let beatHour = null;
  for (const l of Array.isArray(lines) ? lines : []) {
    if (!l || typeof l !== 'object') continue;
    if (l.event === 'watching' && Number.isFinite(l.at)) beatHour = Math.floor(l.at / HOUR);
    if (l.event !== 'stuck' || typeof l.key !== 'string') continue;
    const [id, since] = l.key.split('|');
    counted.set(id, Math.max(counted.get(id) || 0, Number(since) || 0));
  }
  return { lastScanAt: null, beatHour, counted, sessions: new Map(), kids: new Map() };
}

/** The latest time [n] is known to have done anything, or null. [hooks]: this server's last hook per id. */
function activityOf(n, hooks) {
  const t = [hookAt(n), n.stoppedAt, hooks ? hooks.get(n.id) : null].filter(Number.isFinite);
  return t.length ? Math.max(...t) : null;
}

/** Is its silence explained by something that will wake it, or is it not the kind that goes silent? */
function explained(n) {
  return (n.status !== 'idle' && n.status !== 'working') || n.liveWork > 0 || (n.children || []).length > 0
    || n.capped === true || n.compacting === true || Boolean(n.handedOff || n.handoffBlock) || wakeable(n)
    // a question it holds for the owner, reported or only put in its reply
    || n.openAsks > 0 || n.possibleAsk === true;
}

/** Work it reported and has not delivered, with no wait that says it is over or is the owner's. */
function unfinished(n) {
  if (n.wait && (n.wait.on === 'done' || n.wait.on === 'you')) return false;
  return (n.items || []).some((i) => i && i.ref && !isUnfiledRef(i.ref) && !DELIVERED_STATES.includes(i.state));
}

/** One scan. [state] from [seedState] or the last scan (not changed: keep the answered one only once
 *  its lines are written). [cases]: the supervisor's cases. [frozen]: a usage freeze.
 *  Returns `{state, lines}`. */
function stuckScan(state, { graph, now, cases = [], frozen = false, hooks = null, maxGapMs = MAX_GAP_MS }) {
  // Frozen: nothing is judged, and the time is not watched time (no `lastScanAt`: the next step is 0).
  if (frozen || !graph) return { state: { ...state, lastScanAt: null }, lines: [] };
  const step = state.lastScanAt !== null && now >= state.lastScanAt && now - state.lastScanAt <= maxGapMs ? now - state.lastScanAt : 0;
  const answered = new Set(graph.servers.filter((s) => s.ok).map((s) => s.name));
  const silent = graph.servers.filter((s) => !s.ok).map((s) => s.name);

  // Which sessions each server held a child of when it last answered: a server that is silent now keeps its list.
  const kids = new Map(state.kids);
  for (const s of answered) kids.set(s, new Set());
  for (const n of graph.nodes) {
    const lead = n.leadId || n.parentId;
    if (lead && kids.has(n.server)) kids.get(n.server).add(lead);
  }
  // A silent server never heard from could hold anybody's child: then no session can be judged, and the
  // hour is not a watched one (a week of that must read "not recorded", never 0).
  const blind = !answered.size || silent.some((s) => !kids.has(s));
  const mayHaveChild = (n) => silent.some((s) => !kids.has(s) || [n.id, ...(n.replaces || [])].some((id) => kids.get(s).has(id)));

  const sessions = new Map();
  for (const [id, e] of state.sessions) if (!answered.has(e.server)) sessions.set(id, e);
  const counted = new Map(state.counted);
  const lines = [];
  const hour = Math.floor(now / HOUR);
  let beatHour = state.beatHour;
  if (!blind && beatHour !== hour) { lines.push({ event: 'watching', at: now }); beatHour = hour; }

  for (const n of graph.nodes) {
    sessions.delete(n.id);
    if (n.role === 'supervisor' || isService(n)) continue;
    const activity = activityOf(n, hooks);
    if (activity === null) continue; // no time on record: not judged, never silent since 1970
    const was = state.sessions.get(n.id);
    // never more than the time since it: a peer's clock may run ahead of this one
    const ran = Math.max(0, Math.min(now - activity, (was && was.activity === activity ? was.ms : 0) + step));
    const ms = explained(n) ? 0 : ran; // 0 is also what keeps an explained one from being judged
    sessions.set(n.id, { server: n.server, activity, ms });
    if (ms < STUCK_AFTER_MS || !unfinished(n) || mayHaveChild(n)) continue;
    // `<=`: after a restart the last hook is forgotten and the activity reads a little earlier - the same episode.
    if (counted.has(n.id) && activity <= counted.get(n.id)) continue;
    if (cases.some((c) => c && c.sessionId === n.id && c.openedAt >= activity)) continue;
    counted.set(n.id, activity);
    lines.push({ event: 'stuck', at: now, key: `${n.id}|${activity}`, id: n.id, server: n.server, since: activity, silentMs: ms });
  }
  return { state: { lastScanAt: now, beatHour, counted, sessions, kids }, lines };
}

module.exports = { STUCK_AFTER_MS, MAX_GAP_MS, seedState, stuckScan };
