'use strict';
// --- "How I work": the report's weekly and per-work-item sections (#611) ----------------------
//
// Pure, over the folded ledger records. Two questions: how did each week go for the OWNER (what they
// typed against what automation typed, how long sessions waited for them, from which device), and
// what did each work item take.
//
// Weeks are whole: every Monday-UTC week the report's window touches, each summed in full, so a week
// reads the same whichever day the report is run. It is about the owner, so a work/private filter
// does not cut the weekly rows (the logs carry no project); --machine does.
//
// The weekly definitions are those of the 2026-12-07 usage review, so its numbers can be re-run:
//   - units by the session's days; every other session figure in the week the session STARTED;
//   - a median is the middle value (the upper one of two);
//   - Opus share is of the units spent on Opus, Sonnet and Haiku;
//   - device kind by source address; viewer time is that of sockets in the foreground when closed.

const { weekOf, weekOfDay, parseScreenKey, parseAnswerKey } = require('./usage-week');
const { isUnfiledRef } = require('./session-brief');
const { localDay } = require('./usage-session');

const TOP_ITEMS = 15;
const DEVICE_KINDS = Object.freeze(['phone', 'tablet', 'desktop', 'other']);

const R1 = (x) => Math.round(x * 10) / 10;
const middle = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const zeroKinds = () => Object.fromEntries(DEVICE_KINDS.map((k) => [k, 0]));

/** The Monday of every week from [fromDay] to [toDay]. */
function weeksBetween(fromDay, toDay) {
  const out = [];
  const end = weekOfDay(toDay);
  for (let t = Date.parse(`${weekOfDay(fromDay)}T00:00:00Z`); weekOf(t) <= end; t += 7 * 86400e3) out.push(weekOf(t));
  return out;
}

const blankWeek = () => ({
  units: 0, routine: 0, human: 0, auto: 0, humanSessions: 0, startedWithHuman: 0, waitMs: 0, waits: [], wakes: 0, autoWakes: 0, wakeUnits: 0,
  logged: false, compactions: 0, peaks: [], opus: 0, sonnet: 0, haiku: 0, corrections: 0, cards: 0, asked: 0, checkinPrompts: 0,
  prompts: zeroKinds(), viewMs: zeroKinds(), checkins: { sent: 0, answered: 0, skipped: 0 }, handoffs: { started: 0, failed: 0 },
  supervisor: { delivered: 0, refused: 0 }, opened: 0, items: 0, costUsd: 0, app: blankApp(), ops: null, opsWho: {}, opsLate: new Set(),
});

// --- operations (#612) ------------------------------------------------------------------
// The figures of lib/usage-week.js's operations logs, summed over the machines that sent them. A figure
// no machine sent stays null: "not recorded" is not zero.

const OPS_KEYS = Object.freeze(['testRuns', 'leases', 'delivery', 'health', 'reviews', 'reviewRuns']);
const plus = (o, k, v) => { o[k] = (Object.hasOwn(o, k) ? o[k] : 0) + (Number.isFinite(v) ? v : 0); };
const lowest = (a, b) => (!Number.isFinite(b) ? a : a === null ? b : Math.min(a, b));

const OPS_SUM = {
  testRuns(into, r) {
    const o = into || { n: 0, red: 0, ms: 0, redMs: 0, flaky: 0, failFiles: {} };
    for (const k of ['n', 'red', 'ms', 'redMs', 'flaky']) plus(o, k, r[k]);
    for (const [spec, n] of Object.entries(r.failFiles || {})) plus(o.failFiles, spec, n);
    return o;
  },
  leases(into, r) {
    const o = into || {};
    for (const [res, v] of Object.entries(r)) {
      const row = Object.hasOwn(o, res) ? o[res] : (o[res] = { n: 0, waitMs: 0, holdMs: 0 });
      for (const k of ['n', 'waitMs', 'holdMs']) plus(row, k, v[k]);
    }
    return o;
  },
  delivery(into, r) {
    const o = into || {};
    for (const [k, n] of Object.entries(r)) plus(o, k, n);
    return o;
  },
  health(into, r) {
    const o = into || { starts: 0, errors: 0, webCrashes: 0, coldRestarts: 0, minMemFreeGb: null, minDiskFreeGb: null };
    for (const k of ['starts', 'errors', 'webCrashes', 'coldRestarts']) plus(o, k, r[k]);
    o.minMemFreeGb = lowest(o.minMemFreeGb, r.minMemFreeGb);
    o.minDiskFreeGb = lowest(o.minDiskFreeGb, r.minDiskFreeGb);
    return o;
  },
  reviews(into, r) {
    const o = into || { n: 0, must: 0, should: 0, nit: 0, fixed: 0 };
    for (const k of ['n', 'must', 'should', 'nit', 'fixed']) plus(o, k, r[k]);
    return o;
  },
  reviewRuns(into, r) {
    const o = into || { n: 0, units: 0, unknown: 0, must: 0, byRef: {} };
    const add = (to, v) => { for (const k of ['n', 'units', 'unknown', 'must']) plus(to, k, v[k]); };
    add(o, r);
    for (const [ref, v] of Object.entries(r.byRef || {})) {
      add(Object.hasOwn(o.byRef, ref) ? o.byRef[ref] : (o.byRef[ref] = { n: 0, units: 0, unknown: 0, must: 0 }), v);
    }
    return o;
  },
};

/** Adds one machine's week record to the week's ops; true when it carried any. Who sent each figure, and which
 *  figures began late in the week, travel with it: a comparison needs both. */
function addOps(w, r) {
  let any = false;
  for (const key of OPS_KEYS) {
    if (!r[key]) continue;
    w.ops ??= Object.fromEntries(OPS_KEYS.map((k) => [k, null]));
    w.ops[key] = OPS_SUM[key](w.ops[key], r[key]);
    w.opsWho[key] = [...(w.opsWho[key] || []), r.origin].sort();
    if (r.opsLate && r.opsLate.includes(key)) w.opsLate.add(key);
    any = true;
  }
  return any;
}

// --- companion use (#608) ---------------------------------------------------------------

const blankApp = () => ({ any: false, screens: new Map(), surfaces: new Map(), started: 0, answered: 0, ended: 0, min: [], sent: 0, opened: 0 });
const slot = (map, k, make) => { if (!map.has(k)) map.set(k, make()); return map.get(k); };

function addApp(a, r, kindOf) {
  const asKind = (k) => (DEVICE_KINDS.includes(k) ? k : 'other');
  const surface = (k) => slot(a.surfaces, k, () => ({ by: zeroKinds(), min: [] }));
  for (const [key, v] of Object.entries(r.screens || {})) {
    const { kind, screen } = parseScreenKey(key);
    const row = slot(a.screens, screen, () => ({ visits: 0, ms: zeroKinds() }));
    row.visits += v.n || 0;
    row.ms[asKind(kind)] += v.ms || 0;
    a.any = true;
  }
  for (const [key, n] of Object.entries(r.answers || {})) {
    const k = parseAnswerKey(key);
    surface(k.surface).by[k.src ? kindOf(k.src) : asKind(k.kind)] += n;
    a.any = true;
  }
  const y = r.youWaits || {};
  for (const phase of ['started', 'answered', 'ended']) {
    a[phase] += y[phase] || 0;
    if (y[phase]) a.any = true;
  }
  for (const [key, list] of Object.entries(y.min || {})) {
    for (const m of list) { surface(key).min.push(m); a.min.push(m); }
  }
  for (const side of ['sent', 'opened']) {
    for (const n of Object.values((r.pushes && r.pushes[side]) || {})) { a[side] += n; a.any = true; }
  }
}

/** Screens and answer surfaces over all the weeks shown, waits and pushes per week; null with no data.
 *  Medians are taken after the machines' lists are put together. */
function appSection(total, weeks, open) {
  if (!total.any) return null;
  const all = (o) => DEVICE_KINDS.reduce((n, k) => n + o[k], 0);
  return {
    screens: [...total.screens]
      .map(([screen, s]) => ({ screen, visits: s.visits, hours: Object.fromEntries(DEVICE_KINDS.map((k) => [k, R1(s.ms[k] / 36e5)])) }))
      .sort((a, b) => b.visits - a.visits || a.screen.localeCompare(b.screen)),
    answers: [...total.surfaces]
      .map(([surface, s]) => ({ surface, answers: s.by, waits: s.min.length, medianMin: middle(s.min) }))
      .sort((a, b) => all(b.answers) + b.waits - all(a.answers) - a.waits || a.surface.localeCompare(b.surface)),
    weeks: [...weeks].filter(([, w]) => w.app.any).map(([week, { app }]) => ({
      week, partial: week >= open, started: app.started, answered: app.answered, ended: app.ended, medianMin: middle(app.min), sent: app.sent, opened: app.opened,
    })),
  };
}

/** Which kind each source address is, from every machine's records: a configured class beats a guess. */
function kindMap(weekRecords) {
  const map = new Map();
  for (const r of weekRecords) {
    for (const [src, d] of Object.entries(r.devices || {})) {
      const had = map.get(src);
      if (d && d.k && (!had || (d.set && !had.set))) map.set(src, d);
    }
  }
  return (src) => {
    const k = src === 'local' ? 'desktop' : map.get(src) && map.get(src).k;
    return DEVICE_KINDS.includes(k) ? k : 'other';
  };
}

/** #634 - prompts, corrections and peak context belong to the week they happened in. A record read before
 *  those were counted per week is split by where its units fell, never booked to its first week. */
function addByWeek(weeks, r) {
  const add = (week, human, auto, corr, peakCtx) => {
    const w = weeks.get(week);
    if (!w) return;
    w.human += human; w.auto += auto; w.corrections += corr;
    if (human > 0) { w.humanSessions++; if (peakCtx) w.peaks.push(peakCtx); }
  };
  if (r.hw >= 2) {
    for (const [week, c] of Object.entries(r.weekly || {})) add(week, c.human || 0, c.auto || 0, c.corr || 0, c.peakCtx);
    return;
  }
  const units = new Map();
  for (const [day, u] of Object.entries(r.byDay || {})) units.set(weekOfDay(day), (units.get(weekOfDay(day)) || 0) + u);
  const total = [...units.values()].reduce((n, u) => n + u, 0);
  if (!total) units.set(weekOf(r.start), 1);
  const p = r.prompts || {};
  const heaviest = [...units].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  for (const [week, u] of units) {
    const f = total ? u / total : 1;
    // one whole-life peak is one reading: it goes to the week the session mostly ran in
    add(week, (p.human || 0) * f, (p.auto || 0) * f, ((r.quality && r.quality.humanCorrections) || 0) * f, week === heaviest ? r.peakCtx : 0);
  }
}

function addSession(weeks, r, isRoutine) {
  for (const [day, u] of Object.entries(r.byDay || {})) {
    const w = weeks.get(weekOfDay(day));
    if (!w) continue;
    w.units += u;
    if (isRoutine(r)) w.routine += u;
  }
  for (const [week, c] of Object.entries(r.weekly || {})) {
    const w = weeks.get(week);
    if (!w) continue;
    w.cards += c.cards || 0; w.asked += c.asked || 0; w.checkinPrompts += c.checkins || 0;
  }
  addByWeek(weeks, r);
  const w = weeks.get(weekOf(r.start));
  if (!w) return;
  // the waits below are booked to the week a session began, so they are divided by those sessions
  if (r.prompts && r.prompts.human > 0) w.startedWithHuman++;
  const wk = r.wakes || {};
  w.wakes += wk.n || 0; w.wakeUnits += wk.units || 0; w.autoWakes += (wk.auto && wk.auto.n) || 0;
  const tm = r.time || {};
  w.waitMs += tm.waitYouMs || 0;
  for (const m of tm.waitsMin || []) w.waits.push(m);
  w.compactions += r.compactions || 0;
  for (const [name, v] of Object.entries(r.models || {})) {
    const family = /opus/i.test(name) ? 'opus' : /sonnet/i.test(name) ? 'sonnet' : /haiku/i.test(name) ? 'haiku' : null;
    if (family) w[family] += v.units || 0;
  }
}

function addLogs(weeks, r, kindOf, total) {
  const w = weeks.get(r.week);
  if (!w) return;
  w.logged = true;
  addApp(w.app, r, kindOf);
  addApp(total, r, kindOf);
  for (const [src, n] of Object.entries(r.prompts || {})) w.prompts[kindOf(src)] += n;
  for (const [src, ms] of Object.entries(r.viewMs || {})) w.viewMs[kindOf(src)] += ms;
  for (const group of ['checkins', 'handoffs', 'supervisor']) {
    for (const k of Object.keys(w[group])) w[group][k] += (r[group] && r[group][k]) || 0;
  }
  w.opened += r.opened || 0; w.items += r.items || 0; w.costUsd += r.costUsd || 0;
  return addOps(w, r);
}

function weekRow(week, w, open) {
  const waitH = Math.round(w.waitMs / 36e5);
  const models = w.opus + w.sonnet + w.haiku;
  const peak = middle(w.peaks);
  return {
    week, partial: week >= open,
    unitsM: Math.round(w.units / 1e6), routineUnitsM: Math.round(w.routine / 1e6),
    humanPrompts: Math.round(w.human), autoPrompts: Math.round(w.auto), sessionsWithHuman: w.humanSessions,
    // #634 - what the owner's devices submitted (lib/device-ops.js), not the transcripts' "not automation"
    deviceSubmits: w.logged ? Object.values(w.prompts).reduce((n, x) => n + x, 0) : null,
    unitsPerHumanPromptM: w.human ? R1(w.units / w.human / 1e6) : null,
    waitYouH: waitH, waitYouPerSessionH: w.startedWithHuman ? R1(waitH / w.startedWithHuman) : null, medianWaitMin: middle(w.waits),
    wakes: w.wakes, autoWakes: w.autoWakes, wakeUnitsM: Math.round(w.wakeUnits / 1e6),
    compactions: w.compactions, medianPeakCtxK: peak === null ? null : Math.round(peak / 1e3), peakSessions: w.peaks.length,
    opusSharePct: models ? Math.round((100 * w.opus) / models) : null, corrections: Math.round(w.corrections),
    cards: w.cards, asked: w.asked, checkinPrompts: w.checkinPrompts,
    prompts: w.prompts, viewH: Object.fromEntries(DEVICE_KINDS.map((k) => [k, R1(w.viewMs[k] / 36e5)])),
    checkins: w.checkins, handoffs: w.handoffs, supervisor: w.supervisor,
    opened: w.opened, items: w.items, costUsd: Math.round(w.costUsd), ops: w.ops, opsWho: w.opsWho, opsLate: [...w.opsLate],
  };
}

// --- work items -------------------------------------------------------------------------

/** Each work item the window touched, joined to the ledger's sessions by web-terminal id. A session
 *  that reported several items is shared evenly between them, so the items never add up to more
 *  than was spent. */
function buildWorkItems(records, { win, want, scoper, scope }) {
  const mine = (r) => !want || String(r.origin).toLowerCase() === want;
  const items = new Map();
  const itemsPerSession = new Map(); // wt id -> the items it reported
  for (const r of records) {
    if (r.type !== 'work-item' || !mine(r) || isUnfiledRef(r.item)) continue;
    let it = items.get(r.item);
    if (!it) { it = { item: r.item, first: r.first, finished: null, lastDay: r.lastDay, sessions: new Set() }; items.set(r.item, it); }
    if (r.first < it.first) it.first = r.first;
    // #634 - finished is the first time it was delivered (done, committed or ready for test); a record
    // from a server that does not note that yet has only `done`
    for (const t of [r.delivered, r.done]) if (t && (!it.finished || t < it.finished)) it.finished = t;
    if (r.lastDay > it.lastDay) it.lastDay = r.lastDay;
    for (const id of r.sessions || []) {
      const wt = String(id).toLowerCase();
      it.sessions.add(wt);
      if (!itemsPerSession.has(wt)) itemsPerSession.set(wt, new Set());
      itemsPerSession.get(wt).add(r.item);
    }
  }
  const bySession = new Map();
  for (const r of records) {
    if (r.type !== 'session' || !r.wtId || !mine(r)) continue;
    const wt = String(r.wtId).toLowerCase();
    if (!bySession.has(wt)) bySession.set(wt, []);
    bySession.get(wt).push(r);
  }
  const rows = [];
  const finishedRows = []; // finished INSIDE the window: the only ones the aggregates count
  let unclassed = 0; // left out of --work / --private: no session says which it is
  for (const it of items.values()) {
    const started = String(it.first).slice(0, 10);
    // finished is dated in local days like the window; lastDay is a UTC date, so it cannot exclude a finish
    const finishedDay = it.finished ? localDay(Date.parse(it.finished)) : null;
    const finishedIn = finishedDay !== null && finishedDay >= win.from && finishedDay <= win.to;
    if (!finishedIn && (it.lastDay < win.from || started > win.to)) continue;
    let units = 0;
    let asked = 0;
    let waited = 0;
    let inScope = scope === 'all';
    let joined = false;
    for (const wt of it.sessions) {
      const share = 1 / itemsPerSession.get(wt).size;
      for (const r of bySession.get(wt) || []) {
        joined = true;
        units += (r.units || 0) * share;
        for (const c of Object.values(r.weekly || {})) asked += (c.asked || 0) * share;
        waited += ((r.time && r.time.waits) || 0) * share;
        if (!inScope && scoper.scopeOf(r.project) === scope) inScope = true;
      }
    }
    if (!inScope) { if (!joined) unclassed += 1; continue; }
    const row = {
      item: it.item, started, startToDoneH: it.finished ? R1((Date.parse(it.finished) - Date.parse(it.first)) / 36e5) : null,
      // no session of it in the ledger: unknown, never zero
      sessions: it.sessions.size, unitsM: joined ? R1(units / 1e6) : null, asked: joined ? R1(asked) : null, waited: joined ? R1(waited) : null,
    };
    rows.push(row);
    if (finishedIn) finishedRows.push(row);
  }
  const done = finishedRows;
  return {
    worked: rows.length, done: done.length, unclassed, noSessions: rows.filter((r) => r.unitsM === null).length,
    medianStartToDoneH: middle(done.map((r) => r.startToDoneH)), medianUnitsM: middle(done.map((r) => r.unitsM).filter((u) => u !== null)),
    list: rows.sort((a, b) => (b.unitsM ?? -1) - (a.unitsM ?? -1) || (a.item < b.item ? -1 : 1)).slice(0, TOP_ITEMS),
  };
}

/** @param {object[]} records  folded ledger records, one per Claude session
 *  @param {{now: number, win: {from: string, to: string}, want: string|null, isRoutine: (r: object) => boolean, scoper: object, scope: string}} o */
function buildHowIWork(records, { now, win, want, isRoutine, scoper, scope }) {
  const mine = (r) => !want || String(r.origin).toLowerCase() === want;
  const weeks = new Map(weeksBetween(win.from, win.to).map((w) => [w, blankWeek()]));
  const weekRecords = records.filter((r) => r.type === 'week');
  const kindOf = kindMap(weekRecords);
  const sessionOrigins = new Set();
  for (const r of records) {
    if (r.type !== 'session' || !mine(r)) continue;
    if (Object.keys(r.byDay || {}).some((day) => weeks.has(weekOfDay(day)))) sessionOrigins.add(r.origin);
    addSession(weeks, r, isRoutine);
  }
  const logsFrom = new Set();
  const opsFrom = new Set();
  const app = blankApp();
  for (const r of weekRecords) {
    if (!mine(r)) continue;
    logsFrom.add(r.origin);
    if (addLogs(weeks, r, kindOf, app)) opsFrom.add(r.origin);
  }
  const open = weekOf(now);
  const byName = (a, b) => a.toLowerCase().localeCompare(b.toLowerCase());
  return {
    weeks: [...weeks].map(([week, w]) => weekRow(week, w, open)),
    // a machine that sent sessions but no log records runs an older server: its devices and automation are missing
    logsFrom: [...logsFrom].sort(byName),
    logsMissing: [...sessionOrigins].filter((o) => !logsFrom.has(o)).sort(byName),
    opsFrom: [...opsFrom].sort(byName),
    app: appSection(app, weeks, open),
    workItems: buildWorkItems(records, { win, want, scoper, scope }),
  };
}

// --- text -------------------------------------------------------------------------------

const cell = (x) => (x === null || x === undefined ? '-' : String(x));

/** Columns `[heading, value(row), width]`, right-aligned after the first. */
function table(rows, cols) {
  const line = (cells) => `  ${cells.map((c, i) => (i === 0 ? c.padEnd(cols[i][2]) : c.padStart(cols[i][2]))).join(' ')}`;
  return [line(cols.map((c) => c[0])), ...rows.map((r) => line(cols.map((c) => cell(c[1](r)))))];
}

function renderApp(app, week) {
  const wide = (rows, key) => Math.max(key.length, ...rows.map((r) => r[key].length));
  const o = [];
  if (app.screens.length) {
    o.push('  companion screens (visits and hours on view, all the weeks above):');
    o.push(...table(app.screens, [['screen', (r) => r.screen, wide(app.screens, 'screen')], ['visits', (r) => r.visits, 6],
      ...DEVICE_KINDS.map((k) => [`${k} h`, (r) => r.hours[k], k.length + 2])]));
  }
  if (app.answers.length) {
    o.push('  answers by surface (route@screen, "-" = no app screen; waits = waits on you it ended, and how long they had stood):');
    o.push(...table(app.answers, [['surface', (r) => r.surface, wide(app.answers, 'surface')],
      ...DEVICE_KINDS.map((k) => [k, (r) => r.answers[k], k.length]), ['waits', (r) => r.waits, 5], ['median min', (r) => r.medianMin, 10]]));
  }
  if (app.weeks.length) {
    o.push('  waits on you and pushes (ended = it went away with no answer seen):');
    o.push(...table(app.weeks, [week, ['started', (r) => r.started, 7], ['answered', (r) => r.answered, 8], ['ended', (r) => r.ended, 5],
      ['median min', (r) => r.medianMin, 10], ['pushes', (r) => r.sent, 6], ['opened', (r) => r.opened, 6]]));
  }
  return o;
}

const hours = (ms) => R1(ms / 36e5);
const leaseWaitMs = (leases) => Object.values(leases).reduce((n, v) => n + v.waitMs, 0);
const total = (o) => Object.values(o).reduce((n, v) => n + v, 0);

function renderOps(how, week) {
  const rows = how.weeks.filter((r) => r.ops);
  if (!rows.length) return [];
  const of = (key, get) => (r) => (r.ops[key] ? get(r.ops[key]) : null);
  return ['  operations (test runs, lease queue, undelivered input, servers, reviews; "-" = not recorded):',
    ...table(rows, [week,
      ['runs', of('testRuns', (t) => t.n), 4], ['red', of('testRuns', (t) => t.red), 3], ['red h', of('testRuns', (t) => hours(t.redMs)), 5],
      ['lease wait h', of('leases', (l) => hours(leaseWaitMs(l))), 12], ['undelivered', of('delivery', total), 11],
      ['starts', of('health', (h) => h.starts), 6], ['errors', of('health', (h) => h.errors), 6], ['web crashes', of('health', (h) => h.webCrashes), 11], ['cold', of('health', (h) => h.coldRestarts), 4],
      ['reviews', of('reviews', (v) => v.n), 7], ['must+should', of('reviews', (v) => v.must + v.should), 11]]),
    `  recorded by: ${how.opsFrom.join(', ')}`];
}

function renderHowIWork(how) {
  const week = ['week', (r) => `${r.week}${r.partial ? ' *' : ''}`, 12];
  const o = ['How I work (whole weeks, Monday UTC, all projects; * = week not over):'];
  o.push(...table(how.weeks, [week,
    ['prompts', (r) => r.humanPrompts, 7], ['auto', (r) => r.autoPrompts, 6], ['cards', (r) => r.cards, 5], ['asked', (r) => r.asked, 5],
    ['sessions', (r) => r.sessionsWithHuman, 8], ['wait/sess h', (r) => r.waitYouPerSessionH, 11], ['median min', (r) => r.medianWaitMin, 10],
    ['units M', (r) => r.unitsM, 7], ['opus %', (r) => r.opusSharePct, 6], ['corr', (r) => r.corrections, 4]]));
  o.push('  by device (prompts sent; hours a terminal was watched):');
  o.push(...table(how.weeks, [week,
    ['phone', (r) => r.prompts.phone, 6], ['tablet', (r) => r.prompts.tablet, 6], ['desktop', (r) => r.prompts.desktop, 7], ['other', (r) => r.prompts.other, 5],
    ['phone h', (r) => r.viewH.phone, 8], ['tablet h', (r) => r.viewH.tablet, 8], ['desktop h', (r) => r.viewH.desktop, 9]]));
  o.push('  automation (wake-ups, automatic hand-offs against compactions, check-ins, supervisor prompts):');
  o.push(...table(how.weeks, [week,
    ['wakes', (r) => r.wakes, 5], ['auto', (r) => r.autoWakes, 4], ['wake M', (r) => r.wakeUnitsM, 6],
    ['hand-offs', (r) => r.handoffs.started, 9], ['failed', (r) => r.handoffs.failed, 6], ['compactions', (r) => r.compactions, 11],
    ['check-ins', (r) => r.checkins.sent, 9], ['skipped', (r) => r.checkins.skipped, 7], ['answered', (r) => r.checkins.answered, 8],
    ['sup. sent', (r) => r.supervisor.delivered, 9], ['refused', (r) => r.supervisor.refused, 7]]));
  if (how.app) o.push(...renderApp(how.app, week));
  o.push(`  logs from: ${how.logsFrom.join(', ') || 'no machine yet'}${how.logsMissing.length ? `; NO log records from ${how.logsMissing.join(', ')} (older server: its devices and automation are missing)` : ''}`);
  if (how.opsFrom.length) o.push(...renderOps(how, week));
  const w = how.workItems;
  o.push(`Work items: ${w.worked} worked, ${w.done} finished in the window (done, committed or ready for test); median ${cell(w.medianStartToDoneH)} h from start to finished and ${cell(w.medianUnitsM)}M units per finished item.`);
  if (w.unclassed) o.push(`  ${w.unclassed} more could not be classed work or private (no session of theirs is in the ledger) and are left out.`);
  if (w.noSessions) o.push(`  ${w.noSessions} of them have no session in the ledger (it ran before the ledger knew which web-terminal session a transcript belonged to): their units are unknown.`);
  if (w.list.length) {
    const width = Math.max(4, ...w.list.map((r) => r.item.length));
    o.push(...table(w.list, [['item', (r) => r.item, width], ['started', (r) => r.started, 10], ['to done h', (r) => r.startToDoneH, 9],
      ['sessions', (r) => r.sessions, 8], ['units M', (r) => r.unitsM, 7], ['asked', (r) => r.asked, 5], ['waited', (r) => r.waited, 6]]));
  }
  o.push('  a session that reported several items is shared evenly between them; asked = questions put to you, waited = times it stopped until you typed.');
  return o;
}

module.exports = { weeksBetween, buildHowIWork, renderHowIWork };
