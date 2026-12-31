'use strict';
// --- How I work: one machine's usage logs, rolled up for the fleet ledger (#611) ----------
//
// The ledger (#529) replicated only what the transcripts say. The server's own logs - which device
// sent a prompt, who watched a terminal, check-ins, hand-offs, supervisor prompts, work items - stayed
// on the machine that wrote them. This turns them into two record types that replicate like any other:
//   `week`      - one per machine per week: counts only
//   (a `week` also carries the change log's events (#638, lib/usage-changes.js): words the owner's
//    agents wrote as a title, checked by lib/usage-ops.js - the one exception to counts only)
//   `work-item` - one per machine per work item: when it was first seen, when it was done, the state it is in
//                 (#612, by the #633 rule in lib/work-items.js), and which web-terminal sessions reported it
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
// THE OPERATIONS LOGS (#612, lib/usage-ops.js) are younger than the rest: a week that ended before such a
// log's first line has no figure at all ("not recorded"), never a zero. A week in which recording began more
// than a day late names the figure in `opsLate`, so it is never compared with a whole week.
//
// ANOTHER LOG: give it a line in TIME_FIELD, its figures in FIGURES, and its path in the `logs` that
// server.js hands the usage service; lib/usage-how.js then sums and prints the figures.

const fs = require('fs');
const { classOf } = require('./device-ops');
const { REF_KEY_RE, foldItemStates, mergeStates } = require('./work-items');
const { isUnfiledRef, DELIVERED_STATES } = require('./session-brief');
const { AUTOMATIC_TRIGGERS } = require('./handoff');
const { FIX_KINDS, readChange, MAX_WEEK_CHANGES } = require('./usage-ops');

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
  testRuns: 't', leaseLog: 't', delivery: 't', health: 't', reviews: 't', fixEvents: 't', changes: 't', stuck: 'at',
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

// --- operations (#612; the lines are lib/usage-ops.js's) ---
const addUp = (o, r, keys) => { for (const k of keys) o[k] += Number.isFinite(r[k]) ? r[k] : 0; return o; };

/** A failing entry is `<spec path>:<line> <title>`: only the spec's file name leaves this machine. */
const specOf = (entry) => { const m = /^(.*?):\d+(?:\s|$)/.exec(String(entry)); return m ? m[1].split(/[\\/]/).pop().slice(0, 80) : null; };

function addTestRun(o, r) {
  if (r.event !== 'test-run') return o;
  const ms = Number.isFinite(r.durationMs) ? r.durationMs : 0;
  o.n += 1;
  o.ms += ms;
  o.flaky += Number.isFinite(r.flaky) ? r.flaky : 0;
  if (r.status !== 'passed') { o.red += 1; o.redMs += ms; }
  for (const f of Array.isArray(r.failing) ? r.failing : []) {
    const spec = specOf(f);
    if (spec) bump(o.failFiles, named(o.failFiles, spec, OVERFLOW), 1);
  }
  return o;
}

function addLease(o, r) {
  if (r.event !== 'lease-ended' || typeof r.resource !== 'string') return o;
  const key = named(o, r.resource, OVERFLOW);
  const v = Object.hasOwn(o, key) ? o[key] : (o[key] = { n: 0, waitMs: 0, holdMs: 0 });
  v.n += 1;
  addUp(v, r, ['waitMs', 'holdMs']);
  return o;
}

function addReview(o, r) {
  if (r.event !== 'review') return o;
  o.n += 1;
  return addUp(o, r, ['must', 'should', 'nit', 'fixed']);
}

// #631 - the runs of an automated reviewer (`review-run`, the same log), by work item. A week with none has NO
// figure: this recorder is younger than its log, so a zero would claim what nobody measured.
const NO_ITEM = '(none)';
const zeroRuns = () => ({ n: 0, units: 0, unknown: 0, must: 0 });
function addRuns(into, v) {
  for (const k of ['n', 'units', 'unknown', 'must']) into[k] += Number.isFinite(v[k]) ? v[k] : 0;
  return into;
}

function addReviewRun(o, r) {
  if (r.event !== 'review-run') return o;
  const key = typeof r.ref === 'string' && REF_KEY_RE.test(r.ref) ? r.ref : NO_ITEM;
  const line = { n: 1, units: r.units, unknown: Number.isFinite(r.units) ? 0 : 1, must: r.must };
  addRuns(o, line);
  addRuns(Object.hasOwn(o.byRef, key) ? o.byRef[key] : (o.byRef[key] = zeroRuns()), line);
  return o;
}

/** The dearest MAX_NAMES items by name; the rest counted together, wherever in the week they ran. */
function reviewRunsValue(o) {
  if (!o.n) return undefined;
  const rows = Object.entries(o.byRef).sort((a, b) => b[1].units - a[1].units || b[1].n - a[1].n);
  const byRef = Object.fromEntries(rows.slice(0, MAX_NAMES));
  const rest = rows.slice(MAX_NAMES).reduce((a, [, v]) => addRuns(a, v), zeroRuns());
  if (rest.n) byRef[OVERFLOW] = rest;
  return { ...o, byRef };
}

// #632: take-overs and "caused by" links (lib/usage-ops.js fixEventRecord) - keys and ids, never words.
const MAX_FIX_EVENTS = 200;
function addFixEvent(list, r) {
  const isKey = (v) => typeof v === 'string' && REF_KEY_RE.test(v);
  if (r.event === 'fix' && FIX_KINDS.includes(r.kind) && isKey(r.ref) && (r.by === undefined || isKey(r.by)) && list.length < MAX_FIX_EVENTS) {
    const e = { t: r.t, kind: r.kind, ref: r.ref };
    for (const k of ['by', 'session', 'from', 'to']) if (typeof r[k] === 'string') e[k] = r[k].slice(0, 220);
    list.push(e);
  }
  return list;
}

const addDelivery = (o, r) => (typeof r.event === 'string' ? bump(o, named(o, r.reason ? `${r.event}:${r.reason}` : r.event, OVERFLOW), 1) : o);

// --- the change log (#638; the lines are lib/usage-ops.js's) ---
// Events, not counts: an event once recorded for a week stays in it, whatever becomes of the log.
const capChanges = (list) => (list.length > MAX_WEEK_CHANGES ? list.slice(-MAX_WEEK_CHANGES) : list);
function addChange(list, r) {
  const e = readChange(r);
  return e ? capChanges([...list, e]) : list;
}
function mergeChanges(had, now) {
  // an event is who, what and when: the same one read by a later version is not a second event
  const by = new Map([...had, ...(now || [])].map((e) => [[e.t, e.event, e.ref, e.repo || '', e.part || ''].join('|'), e]));
  return capChanges([...by.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0)));
}

const lower = (a, b) => (!Number.isFinite(b) ? a : a === null ? b : Math.min(a, b));

/** Server starts, error lines, the web's crashes, worker pids seen, and the tightest memory and disk. The
 *  monitor's crash count is cumulative since it started: this week's share is counted from 0 when it started
 *  in this week, else from the first sample of the week. */
function addHealth(o, r) {
  if (r.event === 'start') { o.starts += 1; return o; }
  if (r.event !== 'sample') return o;
  o.errors += Number.isFinite(r.errors) ? r.errors : 0;
  if (Number.isInteger(r.workerPid)) o.workers.add(r.workerPid);
  const m = r.monitor;
  const crashes = m && m.web && m.web.crashes;
  if (m && m.startedAt && Number.isInteger(crashes)) {
    let c = o.monitors.get(m.startedAt);
    if (!c) { c = { from: weekOf(m.startedAt) === weekOf(r.t) ? 0 : crashes, to: crashes }; o.monitors.set(m.startedAt, c); }
    c.to = Math.max(c.to, crashes);
  }
  o.minMemFreeGb = lower(o.minMemFreeGb, r.memFreeGb);
  for (const d of Array.isArray(r.disks) ? r.disks : []) o.minDiskFreeGb = lower(o.minDiskFreeGb, d && d.freeGb);
  return o;
}
const healthZero = () => ({ starts: 0, errors: 0, workers: new Set(), monitors: new Map(), minMemFreeGb: null, minDiskFreeGb: null });
const healthValue = (o) => ({
  starts: o.starts, errors: o.errors,
  webCrashes: [...o.monitors.values()].reduce((n, c) => n + c.to - c.from, 0),
  coldRestarts: Math.max(0, o.workers.size - 1),
  minMemFreeGb: o.minMemFreeGb, minDiskFreeGb: o.minDiskFreeGb,
});

// #1021 - stuck sessions nobody saw (lib/stuck-watch.js). A `watching` line stands for a clock hour in which the
// scan could judge: a week watched under half of it has NO figure. An object, so a watched week with none reads 0.
const STUCK_MIN_HOURS = 84;
function addStuck(o, r) {
  if (r.event === 'stuck') o.n += 1;
  if (r.event === 'watching') o.hours.add(Math.floor(timeOf(r, 'at') / 3600e3));
  return o;
}
const stuckValue = (o) => (o.hours.size >= STUCK_MIN_HOURS ? { n: o.n } : undefined);

// A week's figures: which log feeds each, and how its lines add up. `sinceFirst`: no figure for a week that
// ended before the log's first line. `since`: the log whose first line says the recorder was running, for one
// whose own file appears only when something goes wrong.
const FIGURES = Object.freeze({
  prompts: { log: 'deviceOps', zero: () => ({}), add: count((r) => (typeof r.src === 'string' ? r.src : null)) },
  // The time a viewer was attached, for a socket that was in the foreground when it closed.
  viewMs: { log: 'deviceViews', zero: () => ({}), add: (o, r) => (r.event === 'detach' && r.mode === 'active' && Number.isFinite(r.ms) && r.ms > 0 && typeof r.src === 'string' ? bump(o, r.src, Math.round(r.ms)) : o) },
  costUsd: { log: 'sessionCost', lines: lastReadings, zero: () => 0, add: (n, r) => n + ((r.cost && Number(r.cost.total_cost_usd)) || 0), value: (n) => Math.round(n * 100) / 100 },
  opened: { log: 'journal', zero: () => 0, add: (n, r) => n + (r.event === 'opened' ? 1 : 0) },
  items: { log: 'workItems', zero: () => new Set(), add: (s, r) => (typeof r.key === 'string' && !isUnfiledRef(r.key) ? s.add(r.key) : s), value: (s) => s.size },
  checkins: { log: 'checkIn', zero: () => ({ sent: 0, answered: 0, skipped: 0 }), add: count((r) => (r.event === 'sent' || r.event === 'answered' ? r.event : r.event === 'precheck' && r.verdict === 'skip' ? 'skipped' : null)) },
  // the automatic hand-offs only: one the owner or an agent asked for is not the automation at work
  handoffs: { log: 'handoff', zero: () => ({ started: 0, failed: 0 }), add: count((r) => (AUTOMATIC_TRIGGERS.includes(r.trigger) && (r.event === 'started' || r.event === 'failed') ? r.event : null)) },
  supervisor: { log: 'supervisor', zero: () => ({ delivered: 0, refused: 0 }), add: count((r) => (r.event === 'prompt-delivered' ? 'delivered' : r.event === 'prompt-refused' ? 'refused' : null)) },
  screens: { log: 'uiEvents', zero: () => ({}), add: addScreen },
  answers: { log: 'uiEvents', zero: () => ({}), add: addAnswer },
  youWaits: { log: 'uiEvents', lines: onceWaits, zero: () => ({ started: 0, answered: 0, ended: 0, min: {} }), add: addWait },
  pushes: { log: 'uiEvents', zero: () => ({ sent: {}, opened: {} }), add: addPush },
  // #629 - a test run and a review are logged on every machine that runs this version, so a machine with no
  // such file while its health log runs did none: zero, never "not recorded" (else the machines counted change
  // from week to week and no week compares). A lease log lives on the authority alone: no file stays unrecorded.
  testRuns: { log: 'testRuns', sinceFirst: true, since: 'health', zero: () => ({ n: 0, red: 0, ms: 0, redMs: 0, flaky: 0, failFiles: {} }), add: addTestRun },
  leases: { log: 'leaseLog', sinceFirst: true, zero: () => ({}), add: addLease },
  // the supervisor runs on the authority alone, as the leases do: no file stays unrecorded
  stuck: { log: 'stuck', sinceFirst: true, zero: () => ({ n: 0, hours: new Set() }), add: addStuck, value: stuckValue },
  delivery: { log: 'delivery', sinceFirst: true, since: 'health', zero: () => ({}), add: addDelivery },
  health: { log: 'health', sinceFirst: true, zero: healthZero, add: addHealth, value: healthValue },
  reviews: { log: 'reviews', sinceFirst: true, since: 'health', zero: () => ({ n: 0, must: 0, should: 0, nit: 0, fixed: 0 }), add: addReview },
  reviewRuns: { log: 'reviews', sinceFirst: true, since: 'health', zero: () => ({ ...zeroRuns(), byRef: {} }), add: addReviewRun, value: reviewRunsValue },
  fixEvents: { log: 'fixEvents', sinceFirst: true, zero: () => [], add: addFixEvent },
  // no events leaves the figure out of the record, so a week with none is the record it was before
  changes: { log: 'changes', zero: () => [], add: addChange, merge: mergeChanges, value: (l) => (l.length ? l : undefined) },
});

const timeOf = (r, field) => (typeof r[field] === 'number' ? r[field] : Date.parse(r[field]));

/** Is this figure's log there to be read: its own, or, for one with `since`, that log while its own is absent. */
function stateOf(f, logs) {
  const own = logs[f.log];
  if (own && own.state === 'absent' && f.since && logs[f.since] && logs[f.since].state === 'ok') return 'ok';
  return own ? own.state : 'absent';
}

/** When a figure's recording began: the earliest first line of its log and of its `since` log; null if neither. */
function firstOf(f, logs) {
  const t = [f.log, f.since].map((n) => n && logs[n] && logs[n].first).filter(Number.isFinite);
  return t.length ? Math.min(...t) : null;
}

/** Did [week] end after the figure's recording began? */
function recorded(f, logs, week) {
  if (!f.sinceFirst) return true;
  const first = firstOf(f, logs);
  return first !== null && Date.parse(`${week}T00:00:00Z`) + 7 * 86400e3 > first;
}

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
      return { state: 'unreadable', lines: [], from: null, first: null };
    }
    found = true;
    if (old) rotated = true;
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue;
      try { const j = JSON.parse(l); if (j && typeof j === 'object') lines.push(j); } catch { /* a torn line */ }
    }
  }
  if (!found) return { state: 'absent', lines, from: null, first: null };
  let first = null;
  for (const r of lines) { const t = timeOf(r, timeField); if (Number.isFinite(t)) { first = t; break; } }
  return { state: 'ok', lines, from: rotated ? first : null, first };
}

/** Every log named in [files] (`{deviceOps: path, ...}`; a name with no path reads as absent). */
function readLogs(files, fsx = fs) {
  const out = {};
  for (const [name, timeField] of Object.entries(TIME_FIELD)) {
    out[name] = files && files[name] ? readLog(files[name], timeField, fsx) : { state: 'absent', lines: [], from: null, first: null };
  }
  return out;
}

// --- rolling up ------------------------------------------------------------------------

/** The states that mean the work is delivered (#634): an item is finished when it first reaches one. */
const DELIVERED_ITEM_STATES = DELIVERED_STATES;

/** A record's part that says what state its item is in (#633). */
const stateFields = (st) => ({ ...(st.state ? { state: st.state, stateAt: st.stateAt } : {}), ...(st.reopened ? { reopened: st.reopened } : {}) });

/** When a work-item record's item was first finished: delivered (done, committed or ready for test, #634) or,
 *  from a server that does not note that yet, done. Null when it never was. */
const finishedOf = (r) => [r.delivered, r.done].filter(Boolean).sort()[0] || null;

/** The work items of the work-item event log: `[{item, first, done, delivered?, lastDay, sessions, state?, stateAt?, reopened?}]`.
 *  The state is lib/work-items.js's fold, and a `#0` placeholder an older report wrote is no item (#633). */
function rollupItems(lines) {
  const by = new Map();
  const states = foldItemStates(lines);
  for (const r of lines) {
    const t = Date.parse(r.at);
    // only a reference (#12, owner/repo#12, ado:12) is an id; any other key is somebody's words
    if (typeof r.key !== 'string' || !REF_KEY_RE.test(r.key) || isUnfiledRef(r.key) || !Number.isFinite(t)) continue;
    let it = by.get(r.key);
    if (!it) { it = { first: t, last: t, done: null, delivered: null, sessions: new Set() }; by.set(r.key, it); }
    it.first = Math.min(it.first, t);
    it.last = Math.max(it.last, t);
    if (r.state === 'done' && (it.done === null || t < it.done)) it.done = t;
    if (DELIVERED_ITEM_STATES.includes(r.state) && (it.delivered === null || t < it.delivered)) it.delivered = t;
    if (typeof r.sessionId === 'string' && r.sessionId) it.sessions.add(r.sessionId.slice(0, 64));
  }
  return [...by].map(([item, it]) => ({
    item, first: iso(it.first), done: it.done === null ? null : iso(it.done), lastDay: iso(it.last).slice(0, 10), sessions: [...it.sessions].slice(0, MAX_ITEM_SESSIONS),
    ...(it.delivered === null ? {} : { delivered: iso(it.delivered) }),
    ...stateFields(states.get(item) || {}),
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
  for (const [week, w] of Object.entries(weeks)) {
    for (const [name, f] of Object.entries(FIGURES)) {
      if (stateOf(f, logs) !== 'ok' || !recorded(f, logs, week)) { delete w[name]; continue; }
      if (w[name] === undefined) w[name] = f.zero();
      if (f.value) w[name] = f.value(w[name]);
      if (w[name] === undefined) delete w[name]; // `value` may say there is no figure
    }
  }
  const items = logs.workItems && logs.workItems.state === 'ok' ? rollupItems(logs.workItems.lines) : [];
  const meta = Object.fromEntries(Object.entries(logs).map(([k, v]) => [k, { state: v.state, from: v.from, first: v.first }]));
  return { weeks, items, meta };
}

// --- against what is already recorded ----------------------------------------------------

/** The figures to record for [week]: the computed ones, except where the log no longer holds the
 *  whole week, then what [prev] (the recorded week, or null) already says. */
function mergeWeek(prev, computed, meta, week) {
  const start = Date.parse(`${week}T00:00:00Z`);
  const out = {};
  const late = [];
  for (const [name, f] of Object.entries(FIGURES)) {
    // the log actually read: a figure with `since` is answered through that log while its own is absent
    const own = meta[f.log];
    const log = own && own.state === 'absent' && f.since ? meta[f.since] : own;
    const had = prev ? prev[name] : undefined;
    const readable = stateOf(f, meta) === 'ok';
    const cut = readable && Boolean(log) && log.from !== null && start < log.from;
    const kept = !readable || (cut && had !== undefined);
    const value = kept ? had : f.merge && had !== undefined ? f.merge(had, computed[name]) : computed[name];
    if (value === undefined) continue;
    out[name] = value;
    if (f.sinceFirst && (kept ? Boolean(prev && prev.opsLate && prev.opsLate.includes(name)) : firstOf(f, meta) > start + 86400e3)) late.push(name);
  }
  if (late.length) out.opsLate = late;
  return out;
}

/** A work item as now known: the earliest start, the first done, every session, and the state by the #633 rule. */
function mergeItem(prev, next) {
  if (!prev) return next;
  const said = (x) => ({ state: x.state, stateAt: x.stateAt || x.lastDay, reopened: x.reopened });
  const earlier = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
  const delivered = earlier(prev.delivered, next.delivered);
  return {
    item: next.item,
    first: earlier(prev.first, next.first),
    done: earlier(prev.done, next.done),
    ...(delivered ? { delivered } : {}),
    lastDay: prev.lastDay > next.lastDay ? prev.lastDay : next.lastDay,
    ...stateFields(mergeStates(next.item, said(prev), said(next))),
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

/** Do [prev] and [draft] hold the same change events? A new one is not held back by the open week's
 *  rewrite limit: a change is recorded rarely and should reach the fleet at the next pass. */
const sameChanges = (prev, draft) => canonical(prev.changes) === canonical(draft.changes);

/** Does the recorded [prev] already say what [draft] says? (The store's own stamps aside.) */
function sameBody(prev, draft) {
  if (!prev) return false;
  const { origin, seq, at, ...body } = prev; // eslint-disable-line no-unused-vars
  return canonical(body) === canonical(draft);
}

module.exports = {
  WEEK_REEMIT_MS, TIME_FIELD, DELIVERED_ITEM_STATES, weekOf, weekOfDay, finishedOf, readLog, readLogs, rollupItems, rollupLogs, mergeWeek, mergeItem, deviceKinds, sourcesOf, parseScreenKey, parseAnswerKey,
  weekKey, itemKey, weekDraft, itemDraft, sameBody, sameChanges,
};
