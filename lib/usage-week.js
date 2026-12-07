'use strict';
// --- How I work: one machine's usage logs, rolled up for the fleet ledger (#611) ----------
//
// The ledger (#529) replicated only what the transcripts say. The server's own logs - which device
// sent a prompt, who watched a terminal, check-ins, hand-offs, supervisor prompts, work items - stayed
// on the machine that wrote them. This turns them into two record types that replicate like any other:
//   `week`      - one per machine per week: counts only
//   `work-item` - one per machine per work item: when it was first seen, when it was done, and which
//                 web-terminal sessions reported it
// NEVER words: no prompt, title, note, session name or reason leaves here - counts, times, ids, the
// item's key and a source address's device kind.
//
// Weeks start Monday 00:00 UTC, so every machine cuts them the same way.
//
// A log that rotates drops its oldest lines. A recorded week is never replaced by what is left of it:
// a figure whose log no longer reaches back to the week's start keeps the value already recorded, and
// so does one whose log is missing or unreadable.
//
// Scripts only; never a model. The reads run in the collector's worker thread.
//
// ANOTHER LOG: give it a line in TIME_FIELD, its figures in FIGURES, and its path in the `logs` that
// server.js hands the usage service; lib/usage-how.js then sums and prints the figures.

const fs = require('fs');
const { classOf } = require('./device-ops');
const { REF_KEY_RE } = require('./work-items');

const WEEK_REEMIT_MS = 2 * 60 * 60e3;
const MAX_ITEM_SESSIONS = 200;

/** Monday (UTC) of the week of [t] (ms or ISO) as 'YYYY-MM-DD'; null when it is not a time. */
function weekOf(t) {
  const ms = typeof t === 'number' ? t : Date.parse(t);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
const weekOfDay = (day) => weekOf(`${day}T12:00:00Z`);

const iso = (ms) => new Date(ms).toISOString();
const bump = (o, k, v) => { o[k] = (Object.hasOwn(o, k) ? o[k] : 0) + v; return o; };
const count = (keys) => (o, r) => { const k = keys(r); return k ? bump(o, k, 1) : o; };

// Each log and the field its lines carry their time in.
const TIME_FIELD = Object.freeze({
  deviceOps: 't', deviceViews: 't', sessionCost: 't', journal: 'at', workItems: 'at', checkIn: 'at', handoff: 'at', supervisor: 'at', uiEvents: 't',
});

/** The last cost reading of each Claude session: the statusline's total is cumulative. */
function lastReadings(lines) {
  const last = new Map();
  for (const r of lines) { const k = r.agentSessionId || r.id; if (k) last.set(k, r); }
  return [...last.values()];
}

// --- companion use (#608; the log's records are lib/usage-log.js's) ---
// Screen and push names come from the client, so a figure holds MAX_NAMES of them and counts the rest
// as "other": a week record over the ledger's limit is dropped whole.
const MAX_NAMES = 60;
const MAX_WAIT_MINUTES = 1500;
const OTHER = 'other';
const OVERFLOW = '(other)'; // no name the log accepts can be this
const SRC = 'src:';
const named = (o, k, other) => (Object.hasOwn(o, k) || Object.keys(o).length < MAX_NAMES ? k : other);
const surfaceOf = (r) => `${r.route || '-'}@${r.screen || '-'}`;

/** A `screens` key is `<device kind>/<screen>`. */
function parseScreenKey(key) {
  const i = key.indexOf('/');
  return { kind: key.slice(0, i), screen: key.slice(i + 1) };
}

/** An `answers` key is `<route>@<screen>|<who>`, who = the device kind the app named, else
 *  `src:<address>`, whose kind the week record's `devices` gives. */
function parseAnswerKey(key) {
  const i = key.indexOf('|');
  const who = key.slice(i + 1);
  return { surface: key.slice(0, i), kind: who.startsWith(SRC) ? null : who, src: who.startsWith(SRC) ? who.slice(SRC.length) : null };
}

/** The `you` wait lines, each once: a restarted server writes a wait it reads back a second time. */
function onceWaits(lines) {
  const by = new Map();
  for (const r of lines) {
    if (r.event !== 'wait' || !r.id) continue;
    const startedAt = Date.parse(r.t) - (r.phase === 'start' ? 0 : r.ms || 0);
    by.set(`${r.id}|${r.phase}|${startedAt}`, r);
  }
  return [...by.values()];
}

function addScreen(o, r) {
  if (r.event !== 'screen' || !r.screen || !(r.ms >= 0)) return o;
  const kind = (r.device && r.device.kind) || OTHER;
  const key = named(o, `${kind}/${r.screen}`, `${kind}/${OVERFLOW}`);
  const v = Object.hasOwn(o, key) ? o[key] : (o[key] = { n: 0, ms: 0 });
  v.n += 1;
  v.ms += Math.round(r.ms);
  return o;
}

function addAnswer(o, r) {
  if (r.event !== 'answer') return o;
  const kind = r.device && r.device.kind;
  const who = kind || (r.src ? `${SRC}${r.src}` : OTHER);
  return bump(o, named(o, `${surfaceOf(r)}|${who}`, `${OVERFLOW}@-|${kind || OTHER}`), 1);
}

function addWait(o, r) {
  const phase = r.phase === 'start' ? 'started' : r.phase;
  if (phase !== 'started' && phase !== 'answered' && phase !== 'ended') return o;
  o[phase] += 1;
  if (phase === 'answered' && r.ms >= 0 && Object.values(o.min).reduce((a, l) => a + l.length, 0) < MAX_WAIT_MINUTES) {
    const key = named(o.min, surfaceOf(r), `${OVERFLOW}@-`);
    (o.min[key] ??= []).push(Math.round(r.ms / 60e3));
  }
  return o;
}

function addPush(o, r) {
  const side = r.event === 'push' ? o.sent : r.event === 'push-open' ? o.opened : null;
  if (side) bump(side, named(side, r.kind || '-', OVERFLOW), 1);
  return o;
}

// A week's figures: which log feeds each, and how its lines add up.
const FIGURES = Object.freeze({
  prompts: { log: 'deviceOps', zero: () => ({}), add: count((r) => (typeof r.src === 'string' ? r.src : null)) },
  // The time a viewer was attached, for a socket that was in the foreground when it closed.
  viewMs: { log: 'deviceViews', zero: () => ({}), add: (o, r) => (r.event === 'detach' && r.mode === 'active' && Number.isFinite(r.ms) && r.ms > 0 && typeof r.src === 'string' ? bump(o, r.src, Math.round(r.ms)) : o) },
  costUsd: { log: 'sessionCost', lines: lastReadings, zero: () => 0, add: (n, r) => n + ((r.cost && Number(r.cost.total_cost_usd)) || 0), value: (n) => Math.round(n * 100) / 100 },
  opened: { log: 'journal', zero: () => 0, add: (n, r) => n + (r.event === 'opened' ? 1 : 0) },
  items: { log: 'workItems', zero: () => new Set(), add: (s, r) => (typeof r.key === 'string' ? s.add(r.key) : s), value: (s) => s.size },
  checkins: { log: 'checkIn', zero: () => ({ sent: 0, answered: 0, skipped: 0 }), add: count((r) => (r.event === 'sent' || r.event === 'answered' ? r.event : r.event === 'precheck' && r.verdict === 'skip' ? 'skipped' : null)) },
  // the automatic hand-offs only: one the owner or an agent asked for is not the automation at work
  handoffs: { log: 'handoff', zero: () => ({ started: 0, failed: 0 }), add: count((r) => (r.trigger === 'auto' && (r.event === 'started' || r.event === 'failed') ? r.event : null)) },
  supervisor: { log: 'supervisor', zero: () => ({ delivered: 0, refused: 0 }), add: count((r) => (r.event === 'prompt-delivered' ? 'delivered' : r.event === 'prompt-refused' ? 'refused' : null)) },
  screens: { log: 'uiEvents', zero: () => ({}), add: addScreen },
  answers: { log: 'uiEvents', zero: () => ({}), add: addAnswer },
  youWaits: { log: 'uiEvents', lines: onceWaits, zero: () => ({ started: 0, answered: 0, ended: 0, min: {} }), add: addWait },
  pushes: { log: 'uiEvents', zero: () => ({ sent: {}, opened: {} }), add: addPush },
});

// --- reading ---------------------------------------------------------------------------

/** One log with its rotated generation (`<file>.1`), oldest line first.
 *  `state`: 'ok', 'absent', or 'unreadable' (there, and not to be read: it is never read as empty).
 *  `from`: for a rotated log, the time of the oldest line still held; null when nothing was dropped. */
function readLog(file, timeField, fsx = fs) {
  const lines = [];
  let found = false;
  let rotated = false;
  for (const [f, old] of [[`${file}.1`, true], [file, false]]) {
    let raw;
    try { raw = fsx.readFileSync(f, 'utf8'); } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      return { state: 'unreadable', lines: [], from: null };
    }
    found = true;
    if (old) rotated = true;
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue;
      try { const j = JSON.parse(l); if (j && typeof j === 'object') lines.push(j); } catch { /* a torn line */ }
    }
  }
  if (!found) return { state: 'absent', lines, from: null };
  let from = null;
  if (rotated) for (const r of lines) { const t = typeof r[timeField] === 'number' ? r[timeField] : Date.parse(r[timeField]); if (Number.isFinite(t)) { from = t; break; } }
  return { state: 'ok', lines, from };
}

/** Every log named in [files] (`{deviceOps: path, ...}`; a name with no path reads as absent). */
function readLogs(files, fsx = fs) {
  const out = {};
  for (const [name, timeField] of Object.entries(TIME_FIELD)) {
    out[name] = files && files[name] ? readLog(files[name], timeField, fsx) : { state: 'absent', lines: [], from: null };
  }
  return out;
}

// --- rolling up ------------------------------------------------------------------------

/** The work items of the work-item event log: `[{item, first, done, lastDay, sessions}]`. */
function rollupItems(lines) {
  const by = new Map();
  for (const r of lines) {
    const t = Date.parse(r.at);
    // only a reference (#12, owner/repo#12, ado:12) is an id; any other key is somebody's words
    if (typeof r.key !== 'string' || !REF_KEY_RE.test(r.key) || !Number.isFinite(t)) continue;
    let it = by.get(r.key);
    if (!it) { it = { first: t, last: t, done: null, sessions: new Set() }; by.set(r.key, it); }
    it.first = Math.min(it.first, t);
    it.last = Math.max(it.last, t);
    if (r.state === 'done' && (it.done === null || t < it.done)) it.done = t;
    if (typeof r.sessionId === 'string' && r.sessionId) it.sessions.add(r.sessionId.slice(0, 64));
  }
  return [...by].map(([item, it]) => ({
    item, first: iso(it.first), done: it.done === null ? null : iso(it.done), lastDay: iso(it.last).slice(0, 10), sessions: [...it.sessions].slice(0, MAX_ITEM_SESSIONS),
  }));
}

/** `{weeks: {week: figures}, items, meta: {log: {state, from}}}` from what [readLogs] read. */
function rollupLogs(logs) {
  const weeks = {};
  const at = (week) => (weeks[week] ??= {});
  for (const [name, f] of Object.entries(FIGURES)) {
    const log = logs[f.log];
    if (!log || log.state !== 'ok') continue;
    for (const r of f.lines ? f.lines(log.lines) : log.lines) {
      const week = weekOf(r[TIME_FIELD[f.log]]);
      if (!week) continue;
      const w = at(week);
      w[name] = f.add(w[name] === undefined ? f.zero() : w[name], r);
    }
  }
  for (const w of Object.values(weeks)) {
    for (const [name, f] of Object.entries(FIGURES)) {
      if (!logs[f.log] || logs[f.log].state !== 'ok') continue;
      if (w[name] === undefined) w[name] = f.zero();
      if (f.value) w[name] = f.value(w[name]);
    }
  }
  const items = logs.workItems && logs.workItems.state === 'ok' ? rollupItems(logs.workItems.lines) : [];
  const meta = Object.fromEntries(Object.entries(logs).map(([k, v]) => [k, { state: v.state, from: v.from }]));
  return { weeks, items, meta };
}

// --- against what is already recorded ----------------------------------------------------

/** The figures to record for [week]: the computed ones, except where the log no longer holds the
 *  whole week, then what [prev] (the recorded week, or null) already says. */
function mergeWeek(prev, computed, meta, week) {
  const start = Date.parse(`${week}T00:00:00Z`);
  const out = {};
  for (const [name, f] of Object.entries(FIGURES)) {
    const log = meta[f.log];
    const had = prev ? prev[name] : undefined;
    const readable = Boolean(log) && log.state === 'ok';
    const cut = readable && log.from !== null && start < log.from;
    const value = !readable || (cut && had !== undefined) ? had : computed[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** A work item as now known: the earliest start, the first done, every session. */
function mergeItem(prev, next) {
  if (!prev) return next;
  const earlier = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
  return {
    item: next.item,
    first: earlier(prev.first, next.first),
    done: earlier(prev.done, next.done),
    lastDay: prev.lastDay > next.lastDay ? prev.lastDay : next.lastDay,
    sessions: [...new Set([...(prev.sessions || []), ...next.sessions])].slice(0, MAX_ITEM_SESSIONS),
  };
}

/** Every source address a week's figures name: the ones [deviceKinds] is asked about. */
function sourcesOf(figures) {
  const out = new Set([...Object.keys(figures.prompts || {}), ...Object.keys(figures.viewMs || {})]);
  for (const key of Object.keys(figures.answers || {})) { const { src } = parseAnswerKey(key); if (src) out.add(src); }
  return out;
}

/** What each source address is: `{src: {k: 'phone'|'tablet'|'desktop'|..., set?: true}}`. A source the
 *  tailnet does not list is left out. `set`: named by this machine's `deviceClasses`, which beats a
 *  guess from the OS made on another machine. */
function deviceKinds(sources, tailnet, classes) {
  const out = {};
  for (const src of sources) {
    if (src === 'local') { out[src] = { k: 'desktop' }; continue; }
    const d = tailnet ? tailnet[src] : null;
    if (!d) continue;
    const cls = classOf(d, classes || {});
    out[src] = { k: cls === 'mobile' ? 'phone' : String(cls).slice(0, 20), ...(classes && classes[d.host] ? { set: true } : {}) };
  }
  return out;
}

const weekKey = (origin, week) => `${origin}|week|${week}`;
const itemKey = (origin, item) => `${origin}|item|${item}`;
const weekDraft = (origin, week, figures, devices) => ({ type: 'week', key: weekKey(origin, week), week, ...figures, devices });
const itemDraft = (origin, it) => ({ type: 'work-item', key: itemKey(origin, it.item), ...it });

/** A value as text with its object keys sorted, so two equal bodies compare equal. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

/** Does the recorded [prev] already say what [draft] says? (The store's own stamps aside.) */
function sameBody(prev, draft) {
  if (!prev) return false;
  const { origin, seq, at, ...body } = prev; // eslint-disable-line no-unused-vars
  return canonical(body) === canonical(draft);
}

module.exports = {
  WEEK_REEMIT_MS, TIME_FIELD, weekOf, weekOfDay, readLog, readLogs, rollupItems, rollupLogs, mergeWeek, mergeItem, deviceKinds, sourcesOf, parseScreenKey, parseAnswerKey,
  weekKey, itemKey, weekDraft, itemDraft, sameBody,
};
