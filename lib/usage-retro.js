'use strict';
// --- The weekly retrospective (#612, step 2) ------------------------------------------------
//
// One week reviewed against the four before it, in one JSON file per week (`logs/retro/<Monday>.json`) that
// the page renders on request. This module owns the metric table, the loss candidates, the model's prompt
// and how its answer is read, the preview of the coming week, and the HTML. The changes made to move these
// figures, and what each did (#638), are lib/usage-changes.js's.
//
// COMPARABLE WEEKS ONLY: an operations figure is averaged over the earlier weeks that the same machines
// recorded in full, and a figure resting on a record type (child sessions, work items, device sends) only over
// the weeks after the one that first wrote it; a rollout week would otherwise read as "worse".
//
// ONE OWNER PER NUMBER: every figure is lib/usage-report.js's (the same buildReport the usage routes and
// script use, run once per week) or GitHub's, asked through `gh`. The model writes a judgement and up to
// three proposed changes; it never supplies a number. A figure that was not recorded says so: it is never
// a zero, and it is left out of the average it would otherwise pull down.
//
// The runner takes its I/O (`gh`, `model`, `waiting`, `limit`, the records) so server.js, the script and the
// spec drive the same code.
//
// HOT-RELOAD ONLY: loaded by server.js and scripts/weekly-retro.js, never by pty-worker.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { buildReport, CLOUD_NOTE } = require('./usage-report');
const { weekOf } = require('./usage-week');
const { TRACKER_STATE_STAGES } = require('./mc-stage');
const { ITEM_STATES, DELIVERED_STATES, isUnfiledRef } = require('./session-brief');
const { mergeStates } = require('./work-items');
const modelCli = require('./model-cli');
const { RECORDED_FROM, recordedNote } = require('./usage-landed');
const { NOTE: EFFORT_NOTE } = require('./usage-effort');
const { unitsOf, cacheWriteUnitsOf } = require('./usage-weights');
const changeLog = require('./usage-changes');
const { prFacts } = require('./usage-pr-facts'); // #1021
const { weekGains } = require('./account-usage'); // #1021

const WEEKS_BEFORE = 4;
const MAX_LOSSES = 3;
const JUDGEMENT_MAX = 1200;
const CHANGE_MAX = 300;
const DEFAULT_MODEL = 'sonnet';
const MODEL_TIMEOUT_MS = 180e3;
const DUE_HOUR = 7; // local time, Monday
const STALE_ITEM_DAYS = 7;
const STALE_TOUCHED_DAYS = 14; // older than that and untouched is abandoned, not waiting
const OPEN_STATES = Object.freeze(ITEM_STATES.filter((s) => !DELIVERED_STATES.includes(s)));
const STALE_LIST_MAX = 200; // stuck items checked against their tracker and listed by name
// #629 - a tracker state that proves the code left the developer (lib/mc-stage.js owns which: committed, parked,
// merged, ready for test, done), or a closed item. An item the dashboard still calls open but whose tracker says
// one of these is stale reporting, not stuck work.
const DELIVERED_TRACKER_STATES = Object.freeze(Object.keys(TRACKER_STATE_STAGES));
const SAME_WITHIN = 0.05; // a change under 5% of the earlier average is "same"
const MIN_CASES = 10; // a share, ratio or median on fewer cases gets no verdict
const MAX_ATTEMPTS = 3; // builds of one week whose model or GitHub call failed
const RETRY_AFTER_MS = 60 * 60e3;
// #630 - the context figures count only when the records that carry them are nearly the whole week. A share holds
// on part of a week; a total is short by what is missing, which a later week would read as an improvement, so a
// total needs a gap well inside SAME_WITHIN.
const CONTEXT_SHARE_MIN_PCT = 90;
const CONTEXT_TOTAL_MIN_PCT = 99;
const DAY = 86400e3;
const WEEK_RE = /^\d{4}-\d\d-\d\d$/;

const R1 = (x) => Math.round(x * 10) / 10;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const sum = (a) => a.reduce((n, x) => n + x, 0);
const middle = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const hours = (ms) => R1(ms / 36e5);

// --- weeks ------------------------------------------------------------------------------

/** A week is named by its Monday, `YYYY-MM-DD`. */
function isWeek(s) {
  return typeof s === 'string' && WEEK_RE.test(s) && weekOf(`${s}T12:00:00Z`) === s;
}

const addDays = (week, n) => new Date(Date.parse(`${week}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** The week to review at [now]: the one before the week of the last local Monday 07:00 that has passed. */
function dueWeek(now) {
  const d = new Date(now);
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7), DUE_HOUR, 0, 0, 0);
  if (d < monday) monday.setDate(monday.getDate() - 7);
  const pad = (x) => String(x).padStart(2, '0');
  return addDays(`${monday.getFullYear()}-${pad(monday.getMonth() + 1)}-${pad(monday.getDate())}`, -7);
}

/** The instant a report of [week] is "as of": its last local moment, or [now] while it still runs. */
function weekEndAt(week, now) {
  const [y, m, d] = week.split('-').map(Number);
  return Math.min(now, new Date(y, m - 1, d + 6, 23, 59, 59, 999).getTime());
}

/** Has [week] not ended at [now]? ONE reading of the clock decides: against a second reading, a
 *  millisecond later, a week that had not ended read as over. */
function weekRunning(week, now = Date.now()) {
  return weekEndAt(week, now) >= now;
}

// --- the scorecard ------------------------------------------------------------------------
// `get` takes {r: the week's report, w: its How-I-work row, ops: w.ops, items: its work items, gh: GitHub's
// figures for it, has: any session at all, logs: any machine's log roll-up}. It answers a number, or
// `{v, n, num, den}`: the figure, how many cases it rests on and, for a ratio, what to pool it from
// (v = num / den). null = not recorded.
//
// #634 - `kind` says how a figure is compared: 'count' (events), 'amount' (a total), 'share' (a percentage of
// cases), 'ratio' (one total over another), 'median', 'low' (a minimum). `needs` names a record type that did
// not always exist ('links' = child and hand-off sessions, 'items' = work items, 'devices' = what your devices
// sent): a base week up to the one that first recorded it is not compared.

const ledger = (get) => (c) => (c.has ? get(c) : null);
const fromOps = (key, get) => Object.assign((c) => (c.ops && c.ops[key] ? get(c.ops[key], c) : null), { ops: key });
const fromGh = (key) => (c) => c.gh[key] ?? null;
// #1021 - the work items' own pull requests (lib/usage-pr-facts.js), across GitHub and Azure DevOps
const fromPr = (get) => (c) => (c.has && c.pr ? get(c.pr, c) : null);
const withN = (v, n) => (num(v) === null ? null : { v, n: num(n) });
/** [part] over [whole], times [scale]; null with nothing to divide by. The cases are [whole] unless [n] says. */
const ratio = (part, whole, { scale = 1, n = null } = {}) => (num(part) === null || !(whole > 0) ? null
  : { v: R1((scale * part) / whole), n: n ?? whole, num: scale * part, den: whole });
const classRow = (c, cls) => c.r.byClass.find((x) => x.cls === cls) || { sessions: 0, unitsM: 0, compactions: 0, p90PeakCtxK: null };
// #630's context bands run from small to large; its share over the last is pooled by each week's cache cost
const overBand = (context) => context.bands[context.bands.length - 1];
function overShare(context, n) {
  const cache = sum(context.bands.map((b) => b.unitsM));
  const v = overBand(context).sharePct;
  return { v, n, num: v * cache, den: cache };
}
const HERE = ' (this repository)'; // GitHub is asked about the server's own checkout, and no other

// #675 - `per: PER` says a figure grows with the work done (a week with half the messages costs about half the units):
// it is judged as a RATE per message, not against the plain average (atLevel below).
const PER = 'message';

function metric(area, id, label, unit, better, kind, get, { source = 'ledger', needs = null, per = null } = {}) {
  return Object.freeze({ area, id, label, unit, better, kind, get, source, needs, per, opsKey: get.ops || null });
}
const OPS = Object.freeze({ source: 'ops' });
const GH = Object.freeze({ source: 'github' });
const PRS = Object.freeze({ source: 'prs' }); // #1021: pull requests of every repository, GitHub's and Azure DevOps'

const AREAS = Object.freeze([['cost', 'Cost'], ['quality', 'Quality'], ['speed', 'Speed'], ['yours', 'Your time'], ['reliability', 'Reliability']]);

const METRICS = Object.freeze([
  metric('cost', 'units', 'Units spent', 'M', 'down', 'amount', ledger((c) => withN(c.r.totals.unitsM, c.r.totals.sessions)), { per: PER }),
  metric('cost', 'units_per_item', 'Units spent per work item finished', 'M', 'down', 'ratio', ledger((c) => ratio(c.r.totals.unitsM, c.items.done)), { needs: 'items' }),
  metric('cost', 'units_per_ready', 'Units spent per work item with a pull request ready', 'M', 'down', 'ratio', fromPr((p, c) => ratio(c.r.totals.unitsM, p.itemsReady)), { ...PRS, needs: 'items' }),
  metric('cost', 'units_per_prompt', 'Units spent per message you sent', 'M', 'down', 'ratio', ledger((c) => ratio(c.r.totals.unitsM, c.w.deviceSubmits)), { needs: 'devices' }),
  metric('cost', 'opus_share', 'Share of units on Opus', '%', 'down', 'share', ledger((c) => ratio(c.r.totals.opusUnitsM, c.r.totals.unitsM, { scale: 100, n: c.r.totals.sessions }))),
  metric('cost', 'routine_opus', 'Opus as main model in child and scripted sessions', 'M', 'down', 'amount', ledger((c) => withN(c.r.routine.opusUnitsM, c.r.routine.sessions)), { needs: 'links', per: PER }),
  metric('cost', 'wake_units', 'Re-reading after a pause over 1 h', 'M', 'down', 'amount', ledger((c) => withN(c.r.wake.unitsM, c.r.wake.n)), { per: PER }),
  metric('cost', 'automation_units', 'Automated checks and watchers', 'M', 'down', 'amount', ledger((c) => withN(c.r.automation.unitsM, c.r.automation.sessions)), { needs: 'links', per: PER }),
  metric('cost', 'management_share', 'Share of units spent by managing sessions (estimate)', '%', 'down', 'share', ledger((c) => ratio(c.r.management.unitsM, c.r.totals.unitsM, { scale: 100, n: c.r.totals.sessions })), { needs: 'links' }),
  metric('cost', 'review_units', 'Pull request review sessions', 'M', 'down', 'amount', ledger((c) => withN(classRow(c, 'pr-review').unitsM, classRow(c, 'pr-review').sessions)), { per: PER }),
  metric('cost', 'peak_ctx', 'Median peak context of a session given a prompt', 'k', 'down', 'median', ledger((c) => withN(c.w.medianPeakCtxK, c.w.peakSessions))),
  metric('cost', 'compactions', 'Compactions', '', 'down', 'count', ledger((c) => c.r.compactions.n), { per: PER }),
  metric('cost', 'big_ctx_units', 'Cache cost of calls over 200k context', 'M', 'down', 'amount', ledger((c) => (c.ctxTotal ? withN(overBand(c.ctxTotal).unitsM, overBand(c.ctxTotal).calls) : null)), { per: PER }),
  metric('cost', 'big_ctx_share', 'Share of cache cost spent over 200k context', '%', 'down', 'share', ledger((c) => (c.ctxShare ? overShare(c.ctxShare, c.r.totals.sessions) : null))),
  metric('cost', 'cold_units', 'Cold starts (first call of a session or subagent)', 'M', 'down', 'amount', ledger((c) => (c.ctxTotal ? withN(c.ctxTotal.cold.unitsM, c.ctxTotal.cold.n) : null)), { per: PER }),

  metric('quality', 'corrections', 'Prompts that read as a correction', '', 'down', 'count', ledger((c) => c.w.corrections)),
  metric('quality', 'ci_first_try', `Pull requests green on the first CI run${HERE}`, '%', 'up', 'share', fromGh('ciFirstTryPct'), GH),
  metric('quality', 'red_runs_pct', 'Local test runs that failed', '%', 'down', 'share', fromOps('testRuns', (t) => ratio(t.red, t.n, { scale: 100 })), OPS),
  metric('quality', 'flaky', 'Flaky tests seen', '', 'down', 'count', fromOps('testRuns', (t) => t.flaky), OPS),
  metric('quality', 'review_findings', 'Must and should findings per review', '', 'down', 'ratio', fromOps('reviews', (v) => ratio(v.must + v.should, v.n)), OPS),
  metric('quality', 'bh_first_pass', 'Bug hunter first-pass yield', '%', 'up', 'share', ledger((c) => ratio(c.r.bugHunter.firstPass, c.r.bugHunter.fixed, { scale: 100 }))),

  metric('speed', 'items_done', 'Work items finished (done, committed or ready for test)', '', 'up', 'count', ledger((c) => (c.items.worked ? c.items.done : null)), { needs: 'items', per: PER }),
  metric('speed', 'items_ready', 'Work items with a pull request ready', '', 'up', 'count', fromPr((p) => p.itemsReady), { ...PRS, needs: 'items', per: PER }),
  metric('speed', 'items_merged', 'Work items merged', '', 'up', 'count', fromPr((p) => p.itemsMerged), { ...PRS, needs: 'items', per: PER }),
  metric('speed', 'items_waiting', "Work items waiting for a merge at the week's end", '', 'down', 'count', fromPr((p) => p.itemsWaiting), { ...PRS, needs: 'items' }),
  metric('speed', 'hours_to_done', 'Hours from first report to finished (median)', 'h', 'down', 'median', ledger((c) => withN(c.items.medianStartToDoneH, c.items.done)), { needs: 'items' }),
  metric('speed', 'pr_merge_h', `Hours from pull request to merge (median)${HERE}`, 'h', 'down', 'median', fromGh('prMergeH'), GH),
  metric('speed', 'ci_median_min', `CI wall time per commit (median)${HERE}`, 'min', 'down', 'median', fromGh('ciMedianMin'), GH),
  metric('speed', 'ci_failed_h', `Hours of failed CI runs${HERE}`, 'h', 'down', 'amount', fromGh('ciFailedH'), GH),
  metric('speed', 'test_hours', 'Hours of local test runs', 'h', 'down', 'amount', fromOps('testRuns', (t) => withN(hours(t.ms), t.n)), OPS),
  metric('speed', 'red_test_h', 'Hours of failed test runs', 'h', 'down', 'amount', fromOps('testRuns', (t) => withN(hours(t.redMs), t.red)), OPS),
  metric('speed', 'lease_wait_h', 'Hours queued for a shared resource', 'h', 'down', 'amount', fromOps('leases', (l) => withN(hours(sum(Object.values(l).map((v) => v.waitMs))), sum(Object.values(l).map((v) => v.n)))), OPS),

  metric('yours', 'prompts', 'Messages you sent from your devices', '', 'down', 'count', ledger((c) => c.w.deviceSubmits), { needs: 'devices' }),
  metric('yours', 'asked', 'Questions put to you', '', 'down', 'count', ledger((c) => c.w.asked)),
  metric('yours', 'wait_you_h', 'Session hours waiting for a reply', 'h', 'down', 'amount', ledger((c) => withN(c.r.time.waitYouH, c.r.time.waits))),
  metric('yours', 'wait_you_median', 'Median wait for a reply', 'min', 'down', 'median', ledger((c) => withN(c.r.time.waitYouMedianMin, c.r.time.waitsMeasured))),

  metric('reliability', 'server_starts', 'Server starts', '', 'down', 'count', fromOps('health', (h) => h.starts), OPS),
  metric('reliability', 'server_errors', 'Server error lines', '', 'down', 'count', fromOps('health', (h) => h.errors), OPS),
  metric('reliability', 'web_crashes', 'Web server crashes', '', 'down', 'count', fromOps('health', (h) => h.webCrashes), OPS),
  metric('reliability', 'cold_restarts', 'Terminal worker restarts', '', 'down', 'count', fromOps('health', (h) => h.coldRestarts), OPS),
  metric('reliability', 'undelivered', 'Input not delivered or not confirmed', '', 'down', 'count', fromOps('delivery', (d) => sum(Object.values(d))), OPS),
  metric('reliability', 'stuck_unseen', 'Stuck sessions nobody saw', '', 'down', 'count', fromOps('stuck', (s) => s.n), OPS),
  metric('reliability', 'handoffs_failed', 'Automatic hand-offs that failed', '', 'down', 'count', (c) => (c.has && c.logs ? num(c.w.handoffs.failed) : null)),
  metric('reliability', 'min_disk', 'Lowest free disk on any machine', 'GB', 'up', 'low', fromOps('health', (h, c) => withN(h.minDiskFreeGb, (c.w.opsWho.health || []).length)), OPS),
  metric('reliability', 'min_mem', 'Lowest free memory on any machine', 'GB', 'up', 'low', fromOps('health', (h, c) => withN(h.minMemFreeGb, (c.w.opsWho.health || []).length)), OPS),
]);
const METRIC = new Map(METRICS.map((m) => [m.id, m]));

// --- figures a change may name (#638) ----------------------------------------------------------
// The scorecard's metrics, plus these: what a recorded change is meant to move and the scorecard does
// not carry. They are shown only under their change, and the model is not given them.
const WATCHED = Object.freeze([
  metric('cost', 'review_sessions', 'Reviewer sessions', '', 'down', 'count', ledger((c) => classRow(c, 'pr-review').sessions)),
  metric('cost', 'cache_read_units', 'Units re-reading context (cache read)', 'M', 'down', 'amount', ledger((c) => R1(unitsOf({ cr: c.r.totals.tokM.cr })))),
  metric('cost', 'cache_write_units', 'Units writing context (cache write)', 'M', 'down', 'amount', ledger((c) => R1(cacheWriteUnitsOf(c.r.totals.tokM)))),
  metric('cost', 'child_compactions', 'Compactions in child sessions', '', 'down', 'count', ledger((c) => classRow(c, 'child').compactions)),
  metric('cost', 'child_peak_ctx', 'Peak context of child sessions (9 in 10 stay under)', 'k', 'down', 'median', ledger((c) => classRow(c, 'child').p90PeakCtxK)),
]);
const FIGURE = new Map([...METRICS, ...WATCHED].map((m) => [m.id, m]));

// What a figure's cases are, where that is not simply the week's sessions (ledger) or machines (ops). The
// count is the figure's own reading; the third entry counts the cases of one that carries none.
const SAMPLES = Object.freeze([
  [['units_per_item', 'hours_to_done'], 'finished items'],
  [['units_per_prompt'], 'messages'],
  [['units_per_ready'], 'ready items'],
  [['red_runs_pct', 'test_hours'], 'test runs'],
  [['flaky'], 'test runs', (c) => c.ops && c.ops.testRuns && c.ops.testRuns.n],
  [['red_test_h', 'ci_failed_h'], 'failed runs'],
  [['review_findings'], 'reviews'],
  [['review_units'], 'reviewer sessions'],
  [['child_compactions', 'child_peak_ctx'], 'child sessions', (c) => classRow(c, 'child').sessions],
  [['wake_units'], 'wake-ups'],
  [['wait_you_h', 'wait_you_median'], 'waits'],
  [['bh_first_pass'], 'fixed items'],
  [['lease_wait_h'], 'leases'],
  [['big_ctx_units'], 'calls'],
  [['cold_units'], 'cold starts'],
  [['ci_first_try', 'pr_merge_h'], 'pull requests'],
  [['ci_median_min'], 'commits'],
]);

/** `{n, of}` for figure [m] in the week [c], [x] its reading; null when the week has none or it is not known. */
function sampleOf(m, c, x) {
  const own = SAMPLES.find(([ids]) => ids.includes(m.id));
  let of = null;
  let n = x ? num(x.n) : null;
  if (own) {
    of = own[1];
    if (n === null && own[2]) n = num(own[2](c));
  } else if (m.source === 'ledger') {
    of = 'sessions';
    n = n ?? c.r.totals.sessions;
  } else if (m.source === 'ops') {
    of = 'machines';
    n = n ?? num(c.w.opsWho && c.w.opsWho[m.opsKey] && c.w.opsWho[m.opsKey].length);
  }
  return of === null || num(n) === null || !(c.has || c.ops) ? null : { n, of };
}

/** What may be named a loss, each tied to the metric next week's report checks it by. `plain` is its name in the
 *  plain summary at the top of the page (#675): no token kinds, no millions. */
const CANDIDATES = Object.freeze([
  { id: 'big_context', label: 'Reading and writing contexts over 200k tokens', plain: 'Sessions that kept growing past 200k of context', metric: 'big_ctx_units' },
  { id: 'cold_starts', label: 'Cold starts of new sessions and subagents', plain: 'Starting new sessions and subagents from scratch', metric: 'cold_units' },
  { id: 'wake', label: 'Re-reading context after a pause over an hour', plain: 'Re-reading everything when an idle session was woken', metric: 'wake_units' },
  { id: 'routine_opus', label: 'Opus as main model in child and scripted sessions', plain: 'The dearest model doing routine work in child and scripted sessions', metric: 'routine_opus' },
  { id: 'automation', label: 'Units spent on automated checks and watchers', plain: 'Automated checks and watchers', metric: 'automation_units' },
  { id: 'reviews', label: 'Units spent in pull request review sessions', plain: 'Pull request review sessions', metric: 'review_units' },
  { id: 'waiting', label: 'Sessions waiting for a reply', plain: 'Sessions waiting for a reply', metric: 'wait_you_h' },
  { id: 'red_tests', label: 'Failed local test runs', plain: 'Failed local test runs', metric: 'red_test_h' },
  { id: 'queue', label: 'Queueing for a shared resource', plain: 'Queueing for a shared resource', metric: 'lease_wait_h' },
  { id: 'failed_ci', label: `Failed CI runs${HERE}`, plain: 'Failed CI runs', metric: 'ci_failed_h' },
]);

const readingOf = (x) => (typeof x === 'number' ? (Number.isFinite(x) ? { v: x } : null) : x && num(x.v) !== null ? x : null);

/** The figures of every metric for [week], and under `meta` the cases behind each. */
function weekValues(records, week, { now, gh, pr = null, workSource }) {
  const r = buildReport(records, { now: weekEndAt(week, now), days: 7, workSource });
  const how = r.howIWork;
  const w = how.weeks.find((x) => x.week === week);
  const measured = (min) => (r.context && r.context.measuredPct >= min ? r.context : null);
  const c = {
    r, w: w || {}, ops: w ? w.ops : null, items: how.workItems, gh: (gh && gh[week]) || {}, pr: (pr && pr[week]) || null,
    has: r.totals.sessions > 0 && Boolean(w), logs: how.logsFrom.length > 0,
    ctxShare: measured(CONTEXT_SHARE_MIN_PCT), ctxTotal: measured(CONTEXT_TOTAL_MIN_PCT),
  };
  const readings = new Map([...FIGURE].map(([id, m]) => [id, readingOf(m.get(c))]));
  const values = {};
  const meta = {};
  for (const m of METRICS) {
    const x = readings.get(m.id);
    values[m.id] = x ? x.v : null;
    if (x) meta[m.id] = { n: x.n ?? null, num: x.num, den: x.den };
  }
  return {
    week, values, meta,
    watched: Object.fromEntries([...readings].map(([id, x]) => [id, x ? x.v : null])),
    samples: Object.fromEntries([...FIGURE].map(([id, m]) => [id, sampleOf(m, c, readings.get(id))])),
    how, context: r.context, effort: r.effort, cloud: r.cloud, opsWho: c.w.opsWho || {}, opsLate: c.w.opsLate || [],
    messages: num(c.w.deviceSubmits), where: r.where, wake: r.wake, bh: { taken: r.bugHunter.items, fixed: r.bugHunter.fixed }, // #675
  };
}

/** #632 - what a landed fix took, by model, over everything recorded up to the end of [week]: one week
 *  holds too few fixes to say anything. The model that writes the judgement is not given it. */
function landedSince(records, week, { now, workSource }) {
  const end = weekEndAt(week, now);
  const days = Math.min(400, Math.max(1, Math.ceil((end - Date.parse(`${RECORDED_FROM}T00:00:00Z`)) / DAY) + 1));
  return buildReport(records, { now: end, days, workSource }).landed;
}

/** The first week each record type a figure `needs` was written in, anywhere in the fleet. */
function recordedFrom(records) {
  const first = {};
  const note = (what, week) => { if (week && (!first[what] || week < first[what])) first[what] = week; };
  for (const r of records) {
    if (r.type === 'session' && (r.parentWt || (Array.isArray(r.replaces) && r.replaces.length))) note('links', weekOf(r.start));
    else if (r.type === 'work-item') note('items', weekOf(r.first));
    else if (r.type === 'week' && r.prompts && Object.keys(r.prompts).length) note('devices', r.week);
  }
  return first;
}

/** Did both weeks record operations figure [key] whole, by the same machines? */
const sameRecording = (current, earlier, key) => !current.opsLate.includes(key) && !earlier.opsLate.includes(key)
  && String(current.opsWho[key] || '') === String(earlier.opsWho[key] || '');

/** Was the record type metric [m] needs ([from]) already being written before [week] began? */
const recordedBefore = (m, from, week) => !m.needs || (Boolean(from[m.needs]) && week > from[m.needs]);

/** [earlier]'s values, each kept only where it can be compared with [current]'s: an operations figure that both
 *  weeks recorded whole, by the same machines, and a figure whose record type was already being written. */
function comparable(current, earlier, from = {}) {
  return Object.fromEntries(METRICS.map((m) => [m.id,
    (m.opsKey && !sameRecording(current, earlier, m.opsKey)) || !recordedBefore(m, from, earlier.week) ? null : earlier.values[m.id]]));
}

/** 'better' | 'worse' | 'same' | 'few' for [value] against [base] under [better]; null when either is missing.
 *  A share, ratio or median resting on under MIN_CASES gets no verdict ('few'). "Same" is within 5%, widened
 *  to the chance spread of a count or a share. */
function trendOf(value, base, better, { kind = 'amount', n = null, baseN = null } = {}) {
  if (value === null || value === undefined || base === null || base === undefined) return null;
  const sampled = kind === 'share' || kind === 'ratio' || kind === 'median';
  if (sampled && [n, baseN].some((x) => typeof x === 'number' && x < MIN_CASES)) return 'few';
  let band = SAME_WITHIN * Math.abs(base);
  if (kind === 'count') band = Math.max(band, Math.sqrt(Math.max(1, Math.abs(base))));
  if (kind === 'share' && n > 0) {
    const p = Math.min(1, Math.max(0, base / 100));
    band = Math.max(band, 100 * Math.sqrt((p * (1 - p)) / n));
  }
  if (Math.abs(value - base) <= band) return 'same';
  return (value < base) === (better === 'down') ? 'better' : 'worse';
}

// --- totals at the week's level of work (#675) ------------------------------------------------------------------
// A total or a count grows with the work done: against a plain average a week with half the messages reads "better"
// on every cost row though each message cost the same. A figure that declares `per` is judged as a RATE per message
// against the POOLED rate of the earlier weeks (all their figures over all their messages): `expected` is what that
// rate gives at this week's messages. `basisOf` is the ONE owner of this: the scorecard, last week's proposals and
// the model's prompt all read what it returns.

// The figure that says how full a week was: the messages sent from your devices (a week's `deviceSubmits`, which
// units_per_prompt divides by), counted for an earlier week by the same `needs: 'devices'` rule. Not the `prompts`
// row: its label was redefined by #634, which nulls it for every earlier week, and the messages themselves were not.
const LEVEL = 'prompts';

/** How [value] (this week, [messages] sent) reads, with [weeks] (each earlier week's `{v, messages}`) beside it.
 *  At the week's level of work when [m] scales with it, this week sent messages and an earlier week with the figure
 *  did too (`basis: 'rate'`); otherwise the plain comparison with [mean] (`basis: 'raw'`, "not adjusted" when [m]
 *  scales). [n] and [baseN] are the plain comparison's cases. */
function basisOf(m, { value, messages, weeks, mean, n = null, baseN = null }) {
  const pool = m.per ? weeks.filter((e) => num(e.v) !== null && e.messages > 0) : [];
  if (m.per && num(value) !== null && messages > 0 && pool.length) {
    const before = sum(pool.map((e) => e.messages));
    const expected = (sum(pool.map((e) => e.v)) / before) * messages;
    // a count keeps its chance spread (the verdict is taken against the whole number shown); an amount's cases are the
    // messages it rests on, as units_per_prompt's are
    const count = m.kind === 'count';
    const shown = count ? Math.round(expected) : R1(expected);
    const trend = trendOf(value, count ? shown : expected, m.better, { kind: count ? 'count' : 'ratio', n: messages, baseN: before });
    return { basis: 'rate', expected: shown, rateWeeks: pool.length, trend };
  }
  return { basis: 'raw', expected: null, rateWeeks: 0, trend: trendOf(value, mean, m.better, { kind: m.kind, n, baseN }) };
}

/** Each metric of this week against the earlier weeks that have it: the mean of their figures, or for a share
 *  or a ratio the POOLED one (all their cases together), never a mean of percentages. A figure that scales with
 *  the work done is judged by `basisOf` instead; its `mean` stays the plain one, shown beside `expected`.
 *  [level] is `{now, before}`: this week's messages and each earlier week's (null where not recorded). */
function scorecard(current, earlier, meta = {}, earlierMeta = [], level = {}) {
  return METRICS.map((m) => {
    const value = current[m.id];
    const had = earlier.map((v, i) => ({ v: v[m.id], x: (earlierMeta[i] && earlierMeta[i][m.id]) || {}, messages: (level.before || [])[i] })).filter((e) => e.v !== null);
    const pools = (m.kind === 'share' || m.kind === 'ratio') && had.every((e) => e.x.den > 0);
    const mean = !had.length ? null : R1(pools ? sum(had.map((e) => e.x.num)) / sum(had.map((e) => e.x.den)) : sum(had.map((e) => e.v)) / had.length);
    const n = meta[m.id] ? meta[m.id].n : null;
    // pooled figures rest on every base week's cases; an average of weekly figures, on one week's worth
    const baseN = had.length && had.every((e) => num(e.x.n) !== null) ? Math.round(sum(had.map((e) => e.x.n)) / (pools ? 1 : had.length)) : null;
    const { basis, expected, rateWeeks, trend } = basisOf(m, { value, messages: level.now, weeks: had, mean, n, baseN });
    return { id: m.id, area: m.area, label: m.label, unit: m.unit, better: m.better, kind: m.kind, source: m.source, per: m.per, value, mean, weeks: had.length, n, baseN, basis, expected, rateWeeks, trend };
  });
}

function lossCandidates(values) {
  return CANDIDATES
    .map((c) => ({ id: c.id, label: c.label, metric: c.metric, amount: values[c.metric], unit: METRIC.get(c.metric).unit }))
    .filter((c) => c.amount !== null && c.amount > 0);
}

/** Last week's proposals, each with whether its number moved. BOTH numbers are read with today's definitions
 *  ([current], and [before] = last week where it can be compared), never the number saved then. */
function checkProposals(previous, current, before) {
  const list = previous && Array.isArray(previous.proposals) ? previous.proposals : [];
  return list.filter((p) => p && METRIC.has(p.metric)).map((p) => {
    const m = METRIC.get(p.metric);
    const now = current.values[p.metric];
    const then = before ? before.values[p.metric] : null;
    const cases = (w) => (w && w.meta[p.metric] ? w.meta[p.metric].n : null);
    // #675 - the same basis as the scorecard: last week's figure is the one earlier week, with its own messages
    const { basis, expected, trend } = basisOf(m, {
      value: now, messages: current.messages, weeks: [{ v: then, messages: before ? before.messages : null }],
      mean: then, n: cases(current), baseN: cases(before),
    });
    return { id: p.id, change: String(p.change || ''), metric: p.metric, label: m.label, unit: m.unit, valueThen: then, valueNow: now, basis, expected, moved: trend };
  });
}

// --- the model ------------------------------------------------------------------------------

const show = (v, unit) => (v === null || v === undefined ? 'not recorded' : `${v}${unit ? ` ${unit}` : ''}`);
/** How many cases a figure rests on, where that is not the figure itself. */
const cases = (kind, n) => (kind && kind !== 'count' && typeof n === 'number' ? `n=${n}` : '');
const withCases = (v, unit, kind, n) => `${show(v, unit)}${v !== null && cases(kind, n) ? ` (${cases(kind, n)})` : ''}`;

const NOT_COMPARABLE = 'not comparable, its definition changed';

/** #675 - the second figure of a scorecard row for the model: what the earlier weeks give at this week's level of
 *  work where the row was adjusted, else their plain average. */
const againstOf = (m) => (m.basis === 'rate' ? `${show(m.expected, m.unit)} at this week's level of work`
  : m.mean === null ? (m.redefined ? NOT_COMPARABLE : 'no week to compare') : withCases(m.mean, m.unit, m.kind, m.baseN));

/** The whole prompt: numbers and labels this module computed, never a title, a session name or a path.
 *  [where] is the lines of whereLines(): group labels and their shares. */
function buildPrompt({ week, card, losses, lastWeek, where = null, wake = null }) {
  const lines = [
    'You review one week of one developer\'s work with AI coding agents. The numbers below were computed by scripts.',
    'Reply with ONE JSON object and nothing else:',
    '{"judgement": "<2 to 4 plain sentences on how the week went and what matters most>", "losses": [{"id": "<an id from LOSSES>", "change": "<one concrete change to try next week>"}]}',
    `Rules: at most ${MAX_LOSSES} losses, each id once, the ones that cost most first. judgement at most ${JUDGEMENT_MAX} characters, each change at most ${CHANGE_MAX}.`,
    'Do not write any number or percentage: the page prints the numbers itself. Plain English, no markdown. Do not invent facts that are not below.',
    'Write for a reader who knows nothing of tokens or caches: do not use those two words.',
    'Notes: "M" means millions of weighted model cost units. A unit weighs a token by its kind, not by which model used it, so moving work to another model changes no figure except an Opus one: propose a model change only for a loss measured as Opus. "n" is how many cases a figure rests on: draw no conclusion from a figure marked too few to judge. Levers the developer has: which model a task runs on, how long a session grows before it is handed to a fresh one, closing idle sessions, how often automation wakes a session, answering or pre-deciding questions, running tests before pushing.',
    '"Sessions waiting for a reply" counts every idle session, nights included, so only part of it is lost time.',
    'After an hour idle a session\'s cached context has expired, so an automatic wake-up pays to write the whole context again; one that "changed nothing" only looked and reported, and a check-in that finds nothing to do is the plainest waste.',
    'Every call re-reads its whole context, and a new session or subagent pays a cold start: handing off earlier cuts the first and adds to the second.',
    'A second figure that ends in "at this week\'s level of work" is the earlier weeks\' figure per message sent, times the messages sent this week. Judge this week\'s figure against that one: a week with fewer messages costs less in total, and that alone is no improvement.',
    '',
    `WEEK STARTING ${week}`,
    'SCORECARD (this week | earlier weeks that compare | which direction is better):',
    ...card.filter((m) => m.value !== null).map((m) => `- ${m.label}: ${withCases(m.value, m.unit, m.kind, m.n)} | ${againstOf(m)} | ${m.better}${m.trend === 'few' ? ' | too few to judge' : ''}`),
    '',
    'LOSSES:',
    ...losses.map((l) => `- id ${l.id}: ${l.label}: ${show(l.amount, l.unit)}`),
  ];
  if (where && where.length) lines.push('', 'WHERE THE WEEK\'S UNITS WENT (share of all units):', ...where.map((w) => `- ${w}`));
  if (wake && wake.length) lines.push('', 'AUTOMATIC WAKE-UPS (an idle session woken by automation after more than an hour):', ...wake.map((w) => `- ${w}`));
  if (lastWeek.length) {
    lines.push('', 'LAST WEEK\'S PROPOSALS:', ...lastWeek.map((p) => `- ${p.change} (${p.label}: ${p.redefined ? NOT_COMPARABLE : `${show(p.valueThen, p.unit)} then, ${show(p.valueNow, p.unit)} now${p.basis === 'rate' ? `, ${show(p.expected, p.unit)} expected at this week's level of work` : ''}`})`));
  }
  return `${lines.join('\n')}\n`;
}

const clip = (s, max) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  const cps = Array.from(t);
  return cps.length > max ? `${cps.slice(0, max - 3).join('')}...` : t;
};

/** The model's answer, or null when it has no judgement or no list. A loss with an unknown or repeated id, or
 *  no change, is dropped; too long a text is cut. */
function parseJudgement(stdout, ids) {
  const o = modelCli.cliJsonObject(stdout, { bareKey: 'judgement' });
  if (!o || typeof o.judgement !== 'string' || !o.judgement.trim() || !Array.isArray(o.losses)) return null;
  const seen = new Set();
  const losses = [];
  for (const l of o.losses) {
    if (!l || !ids.includes(l.id) || seen.has(l.id) || typeof l.change !== 'string' || !l.change.trim()) continue;
    seen.add(l.id);
    losses.push({ id: l.id, change: clip(l.change, CHANGE_MAX) });
    if (losses.length === MAX_LOSSES) break;
  }
  return { judgement: clip(o.judgement, JUDGEMENT_MAX), losses };
}

/** `async (prompt) => {ok, text} | {ok: false, reason}` over the tools-off Claude CLI (lib/model-cli.js). */
function createModel({ command, model = DEFAULT_MODEL, env = process.env, timeoutMs = MODEL_TIMEOUT_MS, runner = null } = {}) {
  const cli = runner || modelCli.createCliRunner({ env, scratchDir: () => os.tmpdir(), limits: { maxRunning: 1, maxQueued: 2 } });
  const ask = async (prompt) => {
    const argv = modelCli.resolveCommand(command, env);
    if (!argv) return { ok: false, reason: 'no-cli' };
    const release = await cli.acquire();
    if (!release) return { ok: false, reason: 'busy' };
    try { return await cli.run([...argv, ...modelCli.cliArgs(model)], prompt, timeoutMs); } finally { release(); }
  };
  ask.shutdown = () => cli.shutdown();
  return ask;
}

// --- the plain summary (#675) ------------------------------------------------------------------
// "Where the week went", at the top of the page and of the owner's page: shares and plain words, no millions, no
// token kinds. The numbers are lib/usage-report.js's (`where`) and the scorecard's; this section only arranges them.
// `summaryText` is the ONE place the sentences are written; the page escapes them, the owner's page draws them as text.

/** Whole numbers for [shares] that add up to what they add up to rounded (100 for a whole week): each is rounded
 *  down and the largest remainders take what is left, so a list of "out of every 100" never reads 99 or 101. */
function wholeShares(shares) {
  const out = shares.map(Math.floor);
  let left = Math.round(sum(shares)) - sum(out);
  const order = shares.map((s, i) => [s - out[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (left-- <= 0) break; out[i] += 1; }
  return out;
}

/** The biggest projects of a group as the page names them (#679): a FAMILY (an Azure DevOps organisation) when the group spent
 *  its units in several of its projects, with its `parts` - the top 3 that are worth a share, when there are two or more; a
 *  group that used one project of a family names that project, as it always did. A report or a
 *  saved week from before #679 has no families: its projects stand as they were. */
function projectsOf(g, whole) {
  if (!Array.isArray(g.families)) return g.projects.map((p) => ({ name: p.project, share: whole(p.sharePct) })).filter((p) => p.share > 0);
  return g.families.map((f) => {
    // one project of the family in this group: the project, as before (the reader cannot tell a repository from an organisation's name)
    if (f.projects.length === 1) return { name: f.projects[0].project, share: whole(f.sharePct) };
    const row = { name: f.family, share: whole(f.sharePct) };
    const parts = f.projects.map((p) => ({ name: p.project, share: whole(p.sharePct) })).filter((p) => p.share > 0).slice(0, 3);
    return parts.length > 1 ? { ...row, parts } : row;   // "of which" needs at least two parts
  }).filter((p) => p.share > 0);
}

/** The groups of the week's units that held any session (`where` is the report's), the share with no project and
 *  the shares in sessions that grew past 200k and 300k, as whole numbers; null for a week with no units. */
function whereOf(where) {
  if (!where || !Array.isArray(where.groups) || !where.groups.some((g) => g.sessions > 0)) return null;
  const shares = wholeShares(where.groups.map((g) => g.sharePct));
  const whole = (x) => Math.round(x);
  return {
    groups: where.groups.map((g, i) => ({
      id: g.id, label: g.label, share: shares[i], sessions: g.sessions,
      projects: projectsOf(g, whole),
      part: g.part && g.part.ofGroupPct > 0 ? { label: g.part.label, share: whole(g.part.ofGroupPct) } : null,
    })).filter((g) => g.sessions > 0).sort((a, b) => b.share - a.share), // the biggest first; a tie keeps the report's order
    noProject: whole(where.noProjectSharePct),
    size: { over200: whole(where.size.over200kPct), over300: whole(where.size.over300kPct) },
  };
}

/** The group labels and shares, for the model: labels and numbers, never a project or a session name. */
function whereLines(shape) {
  return [...shape.groups.map((g) => `${g.label}: ${g.share}%`),
    `units in sessions with no project: ${shape.noProject}%`,
    `units in sessions that grew past 200k of context: ${shape.size.over200}%, past 300k: ${shape.size.over300}%`];
}

/** #680 - what automation woke, for the summary and the model: how many idle sessions it woke, their share of the week's
 *  [units] (M), how many of those whose cause was recorded changed nothing, each cause's share of those units and the
 *  idle time before the wake-up. [wake] is the report's `wake`; null where automation woke nothing (or an older report). */
function wakeOf(wake, units) {
  if (!wake || !(wake.autoN > 0)) return null;
  const a = wake.automatic || {};
  const rows = (wake.byCause || []).filter((r) => r.auto && r.unitsM > 0);
  const total = sum(rows.map((r) => r.unitsM));
  const shares = total > 0 ? wholeShares(rows.map((r) => (100 * r.unitsM) / total)) : [];
  return {
    n: wake.autoN,
    share: units > 0 && num(wake.autoUnitsM) !== null ? R1((100 * wake.autoUnitsM) / units) : null,
    nothing: a.recordedN > 0 ? { n: a.nothingN, of: a.recordedN } : null,
    causes: rows.map((r, i) => ({ id: r.cause, plain: r.plain || r.label, share: shares[i] })).filter((c) => c.share > 0),
    idle: Array.isArray(a.idle) ? a.idle.filter((b) => b.n > 0).map((b) => ({ label: b.label, n: b.n })) : [],
  };
}

/** The wake-up lines for the model: counts, shares and labels, never a session name. */
function wakeLines(w) {
  const o = [`automatic wake-ups: ${w.n}${w.share === null ? '' : `, ${w.share}% of all units`}`];
  if (w.nothing) o.push(`${w.nothing.n} of the ${w.nothing.of} with a recorded cause changed nothing (the woken session only looked and reported)`);
  if (w.causes.length) o.push(`by cause, share of those units: ${w.causes.map((c) => `${c.plain} ${c.share}%`).join(', ')}`);
  if (w.idle.length) o.push(`pause before the wake-up: ${w.idle.map((b) => `${b.label} ${b.n}`).join(', ')}`);
  return o;
}

/** How full the week was: the [messages] sent against the average of the earlier weeks that sent any ([before]:
 *  each earlier week's, null where not recorded). null when either side is not known. */
function levelOf(messages, before) {
  const sent = before.filter((n) => n > 0);
  if (!(messages > 0) || !sent.length) return null;
  const average = sum(sent) / sent.length;
  return { messages, average: Math.round(average), pct: Math.round((100 * messages) / average), weeks: sent.length };
}

/** The saved summary of a week: [shape] (whereOf), what it produced, how full it was, and each proposed loss as a
 *  share of the week's [units] (M) - or in hours where it is measured in hours - with its change. */
function buildSummary({ shape, bh, card, level, losses, proposals, units, wake = null }) {
  const row = (id) => card.find((m) => m.id === id) || {};
  const perItem = row('units_per_item');
  return {
    ...shape,
    produced: {
      itemsDone: num(row('items_done').value), bugsTaken: bh.taken, bugsFixed: bh.fixed,
      perItem: num(perItem.value) !== null && perItem.mean > 0 ? { pct: Math.round((100 * (perItem.value - perItem.mean)) / perItem.mean), trend: perItem.trend } : null,
    },
    level,
    wake,
    losses: proposals.map((p) => {
      const l = losses.find((x) => x.id === p.id);
      const own = CANDIDATES.find((c) => c.id === p.id);
      return {
        id: p.id, label: own ? own.plain : p.id, change: p.change,
        share: l && l.unit === 'M' && units > 0 ? Math.round((100 * l.amount) / units) : null,
        hours: l && l.unit === 'h' ? R1(l.amount) : null,
      };
    }),
  };
}

const listOf = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const countOf = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** The sentence under the scorecard, and in the summary, that says how full the week was. */
const levelText = (l) => `You sent ${l.messages} messages from your devices, ${l.pct}% of the ${l.average} the earlier weeks averaged. Totals that grow with the work are compared at that level of work.`;

/** #680 - the one plain line on automatic wake-ups: how many, their share of the week, how many changed nothing, by cause. */
function wakeText(w) {
  const o = [`Automation woke an idle session ${countOf(w.n, 'time')} after a pause of over an hour, so each read its whole context in again${w.share === null || w.share === undefined ? '' : `; together they took ${w.share < 1 ? 'under 1' : Math.round(w.share)} of every 100 units`}.`];
  if (w.nothing) o.push(`Of the ${w.nothing.of} whose cause was recorded, ${w.nothing.n} changed nothing: the session only looked and reported.`);
  if (w.causes.length) o.push(`By cause, out of every 100 of those units: ${listOf(w.causes.map((c) => `${c.plain} ${c.share}`))}.`);
  return o.join(' ');
}

/** The summary as plain sentences: `{title, lead, groups, facts, lossesTitle, losses}`, all strings; null without
 *  one. A saved week from before #675 has no summary, and one that is damaged gets none either. */
function summaryText(s) {
  if (!s || !Array.isArray(s.groups) || !s.groups.length || !s.groups.every((g) => g && Array.isArray(g.projects))) return null;
  const p = s.produced || {};
  const facts = [];
  if (s.noProject > 0) facts.push(`${s.noProject} of every 100 units were spent in sessions with no project.`);
  if (s.size) facts.push(`Sessions whose context grew past 200k took ${s.size.over200} of every 100 units, and those past 300k took ${s.size.over300}.`);
  const made = [];
  if (num(p.itemsDone) !== null) made.push(countOf(p.itemsDone, 'work item') + ' finished');
  if (num(p.bugsTaken) > 0) made.push(`${countOf(p.bugsTaken, 'bug')} taken by the bug hunter and ${p.bugsFixed || 0} fixed`);
  if (made.length) facts.push(`The week produced ${listOf(made)}.`);
  if (p.perItem) {
    const d = p.perItem.pct;
    facts.push(`Usage per finished item was ${d === 0 ? 'the same as' : `${Math.abs(d)}% ${d < 0 ? 'lower' : 'higher'} than`} in the earlier weeks${p.perItem.trend === 'few' ? ' (too few items to judge)' : ''}.`);
  }
  if (s.level) facts.push(levelText(s.level));
  if (s.wake && Array.isArray(s.wake.causes) && s.wake.causes.every((c) => c && typeof c === 'object')) facts.push(wakeText(s.wake)); // #680; a damaged week gets no line
  return {
    title: 'Where the week went',
    // a group that rounds to 0 is in the list below, not in the sentence ("and 0 in reviews")
    lead: `Out of every 100 units: ${listOf((s.groups.some((g) => g.share > 0) ? s.groups.filter((g) => g.share > 0) : s.groups).map((g) => `${g.share} in ${g.label}`))}.`,
    groups: s.groups.map((g) => `${upper(g.label)}: ${g.share} of every 100 units, in ${countOf(g.sessions, 'session')}`
      + `${g.projects.length ? `; biggest projects, of every 100 units: ${g.projects.map((x) => `${x.name} ${x.share}${Array.isArray(x.parts) && x.parts.length ? ` (of which ${listOf(x.parts.map((y) => `${y.name} ${y.share}`))})` : ''}`).join(', ')}` : ''}`
      + `${g.part ? `; ${g.part.share}% of it ${g.part.label}` : ''}.`),
    facts,
    lossesTitle: 'The biggest avoidable costs, and one change for each',
    losses: (s.losses || []).map((l) => {
      const size = l.share === null || l.share === undefined ? (l.hours === null || l.hours === undefined ? '' : `${l.hours} hours`) : `${l.share < 1 ? 'under 1' : l.share} of every 100 units`;
      return `${l.label}${size ? `: ${size}` : ''}. Change: ${l.change}`;
    }),
  };
}

// --- GitHub ----------------------------------------------------------------------------------

/** `async (args) => stdout` of the GitHub CLI, run in [cwd] so it answers for that checkout's origin. */
function createGh(cwd) {
  return (args) => new Promise((resolve, reject) => {
    execFile('gh', args, { cwd, windowsHide: true, timeout: 60e3, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => (err ? reject(new Error(String(err.code || err.message).slice(0, 80))) : resolve(stdout)));
  });
}

const RUN_LIMIT = 1000;
const PR_LIMIT = 200;

/** The workflow runs as one entry per commit and event: wall time, and whether every run of it passed. */
function commitRuns(runs) {
  const by = new Map();
  for (const x of runs) {
    if (x.status !== 'completed' || (x.conclusion !== 'success' && x.conclusion !== 'failure')) continue;
    const start = Date.parse(x.startedAt || x.createdAt);
    const end = Date.parse(x.updatedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const key = `${x.event}|${x.headBranch}|${x.headSha}`;
    const c = by.get(key) || { event: x.event, branch: x.headBranch, start, end, ok: true, at: Date.parse(x.createdAt) };
    c.start = Math.min(c.start, start);
    c.end = Math.max(c.end, end);
    c.at = Math.min(c.at, Date.parse(x.createdAt));
    if (x.conclusion === 'failure') c.ok = false;
    by.set(key, c);
  }
  return [...by.values()].sort((a, b) => a.at - b.at);
}

async function ciFigures(gh, weeks, out) {
  // from a week earlier, so a branch's first run is not mistaken for one made inside the oldest week
  const runs = JSON.parse(await gh(['run', 'list', '--limit', String(RUN_LIMIT), '--created', `>=${addDays(weeks[0], -7)}`, '--json', 'conclusion,status,createdAt,startedAt,updatedAt,headBranch,headSha,event']));
  // a full page may have lost the oldest runs: a week that began before the oldest one is not answered
  const from = runs.length >= RUN_LIMIT ? Math.min(...runs.map((x) => Date.parse(x.createdAt))) : -Infinity;
  const commits = commitRuns(runs);
  const firstOfBranch = new Map();
  for (const c of commits) if (c.event === 'pull_request' && !firstOfBranch.has(c.branch)) firstOfBranch.set(c.branch, c);
  for (const week of weeks) {
    if (Date.parse(`${week}T00:00:00Z`) < from) continue;
    const inWeek = (c) => weekOf(c.at) === week;
    const mine = commits.filter(inWeek);
    if (!mine.length) continue;
    const firsts = [...firstOfBranch.values()].filter(inWeek);
    const failed = runs.filter((x) => x.conclusion === 'failure' && weekOf(x.createdAt) === week);
    out[week].ciMedianMin = { v: Math.round(middle(mine.map((c) => (c.end - c.start) / 60e3))), n: mine.length };
    const ok = firsts.filter((c) => c.ok).length;
    if (firsts.length) out[week].ciFirstTryPct = { v: Math.round((100 * ok) / firsts.length), n: firsts.length, num: 100 * ok, den: firsts.length };
    out[week].ciFailedH = { v: R1(sum(failed.map((x) => Math.max(0, Date.parse(x.updatedAt) - Date.parse(x.startedAt || x.createdAt)))) / 36e5), n: failed.length };
  }
}

async function prFigures(gh, weeks, out) {
  const prs = JSON.parse(await gh(['pr', 'list', '--state', 'merged', '--limit', String(PR_LIMIT), '--search', `merged:>=${weeks[0]} sort:updated-desc`, '--json', 'createdAt,mergedAt']));
  if (prs.length >= PR_LIMIT) return;
  for (const week of weeks) {
    const took = prs.filter((p) => weekOf(p.mergedAt) === week).map((p) => (Date.parse(p.mergedAt) - Date.parse(p.createdAt)) / 36e5);
    if (took.length) out[week].prMergeH = { v: R1(middle(took)), n: took.length };
  }
}

async function openIssues(gh, now) {
  const list = JSON.parse(await gh(['issue', 'list', '--state', 'open', '--limit', '300', '--json', 'number,title,createdAt']));
  const oldest = list.slice().sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, 6);
  return { open: list.length, oldest: oldest.map((i) => ({ number: i.number, title: clip(i.title, 120), days: Math.floor((now - Date.parse(i.createdAt)) / DAY) })) };
}

/** GitHub's figures per week (oldest first in [weeks]). A call that fails leaves its figures out and is named
 *  in `errors`: never a zero. */
async function collectGithub(gh, weeks, now) {
  const byWeek = Object.fromEntries(weeks.map((w) => [w, {}]));
  const errors = [];
  let issues = null;
  const attempt = async (name, fn) => { try { await fn(); } catch (e) { errors.push(`${name}: ${String(e.message).slice(0, 80)}`); } };
  await attempt('CI runs', () => ciFigures(gh, weeks, byWeek));
  await attempt('pull requests', () => prFigures(gh, weeks, byWeek));
  await attempt('open issues', async () => { issues = await openIssues(gh, now); });
  return { byWeek, issues, errors };
}

// --- the preview of the coming week ------------------------------------------------------------

/** Work items first seen over 7 days ago, touched in the last 14, whose last reported state is still planning,
 *  in progress or blocked, oldest first. `unknown`: the same age and not done, but from a machine whose records
 *  carry no state yet. The state is lib/work-items.js's across every machine's record (#633: delivered stays
 *  delivered unless reopened), and a `#0` placeholder is no item. */
function staleItems(records, now) {
  const by = new Map();
  for (const r of records) {
    if (r.type !== 'work-item' || isUnfiledRef(r.item)) continue;
    const it = by.get(r.item) || { item: r.item, first: r.first, lastDay: r.lastDay, done: false };
    if (r.first < it.first) it.first = r.first;
    if (r.lastDay > it.lastDay) it.lastDay = r.lastDay;
    if (r.done) it.done = true;
    Object.assign(it, mergeStates(r.item, it, { state: r.state, stateAt: r.stateAt || r.lastDay, reopened: r.reopened }));
    by.set(r.item, it);
  }
  const touched = new Date(now - STALE_TOUCHED_DAYS * DAY).toISOString().slice(0, 10);
  const old = [...by.values()].filter((it) => !it.done && now - Date.parse(it.first) > STALE_ITEM_DAYS * DAY && it.lastDay >= touched);
  const list = old.filter((it) => OPEN_STATES.includes(it.state)).sort((a, b) => (a.first < b.first ? -1 : 1));
  return {
    total: list.length, unknown: old.filter((it) => !it.state).length,
    oldest: list.slice(0, STALE_LIST_MAX).map((it) => ({ item: it.item, state: it.state, days: Math.floor((now - Date.parse(it.first)) / DAY), lastDay: it.lastDay })),
  };
}

/** #629 - [stale] checked against the trackers: `tracker(keys)` answers each key's tracker details (lib/tracker-meta.js
 *  shape: title, state, closed, url), in order. An item its tracker calls closed or delivered leaves the list and is
 *  counted in `closedInTracker`; one no tracker could name stays, counted in `unresolved`. A failed lookup
 *  leaves the list as it was, with `checked: false`. Titles stay on the page: the model never sees them. */
async function checkStale(stale, tracker) {
  if (!tracker || !stale.oldest.length) return { ...stale, checked: false };
  let metas;
  try { metas = await tracker(stale.oldest.map((i) => i.item)); } catch { return { ...stale, checked: false }; }
  if (!Array.isArray(metas)) return { ...stale, checked: false };
  const kept = [];
  const closed = [];
  let unresolved = 0;
  stale.oldest.forEach((it, n) => {
    const m = (metas && metas[n]) || {};
    const state = typeof m.state === 'string' ? m.state.trim().slice(0, 40) || null : null;
    if (m.closed === true || (state && DELIVERED_TRACKER_STATES.includes(state.toLowerCase()))) { closed.push(it.item); return; }
    if (typeof m.title !== 'string' || !m.title) unresolved += 1;
    kept.push({ ...it, title: typeof m.title === 'string' && m.title ? clip(m.title, 120) : null, trackerState: state, url: typeof m.url === 'string' ? m.url : null });
  });
  return { ...stale, total: stale.total - closed.length, closedInTracker: closed.length, unresolved, oldest: kept, checked: true };
}

/** The newest status-line reading that names the weekly use and its reset, from the server's metrics entries
 *  (`{sevenD, sevenDResetAt, ts}`); null when none does. */
function freshestLimit(entries) {
  let best = null;
  for (const m of entries) {
    if (!m || num(m.sevenD) === null || !num(m.sevenDResetAt)) continue;
    if (!best || m.ts > best.at) best = { sevenD: m.sevenD, resetAt: m.sevenDResetAt, at: m.ts };
  }
  return best;
}

/** The weekly limit, projected from a reading `{sevenD, resetAt, at}`; null without a current one. */
function projectLimit(reading, now) {
  const used = reading && num(reading.sevenD);
  const resetAt = reading && num(reading.resetAt);
  if (used === null || used === undefined || !resetAt || resetAt <= now) return null;
  const start = resetAt - 7 * DAY;
  const elapsed = (num(reading.at) || now) - start;
  if (elapsed <= 0) return null;
  const perMs = used / elapsed;
  const atReset = Math.round(perMs * 7 * DAY);
  return { usedPct: Math.round(used), resetAt, atResetPct: atReset, runsOutAt: atReset > 100 && perMs > 0 ? Math.round(start + 100 / perMs) : null };
}

// --- the automated reviews, by work item (#631) -------------------------------------------------
// Shown on the page only: not a scorecard metric, and nothing of it is given to the model.

const REVIEW_ITEMS = 8;

/** The week's automated review runs, the most expensive items first; null when none was recorded. */
function reviewCostOf(runs) {
  if (!runs || !runs.n) return null;
  const items = Object.entries(runs.byRef || {})
    .map(([ref, v]) => ({ ref, runs: v.n, unitsM: R1(v.units / 1e6), unknown: v.unknown, blocking: v.must }))
    .sort((a, b) => b.unitsM - a.unitsM || b.runs - a.runs || a.ref.localeCompare(b.ref));
  return { runs: runs.n, unitsM: R1(runs.units / 1e6), unknown: runs.unknown, blocking: runs.must, items: items.slice(0, REVIEW_ITEMS), more: Math.max(0, items.length - REVIEW_ITEMS) };
}

// #1021 - the points of its week each Claude account spent, from the hourly record; null when there is
// none to read. Shown on the page only: nothing of it is given to the model.
function accountWeek(read, week) {
  const rows = read ? read() : null;
  if (!rows || !rows.length) return null;
  const from = Date.parse(`${week}T00:00:00Z`);
  const gains = weekGains(rows, from, from + 7 * DAY);
  return gains.length ? gains : null;
}
/** Accounts as the pages name them, in order: what stands before the @, with the domain's first label where two
 *  share that, and the whole address where they share both. */
function accountNames(accounts) {
  const forms = [
    (a) => a.split('@')[0],
    (a) => { const [local, domain] = a.split('@'); return domain ? `${local}@${domain.split('.')[0]}` : local; },
  ];
  const all = accounts.map(String);
  return all.map((a) => {
    const form = forms.find((f) => all.filter((b) => f(b) === f(a)).length === 1);
    return form ? form(a) : a;
  });
}

// --- one run ------------------------------------------------------------------------------------

/** The retrospective of [week].
 *  @param {string} week
 *  @param {{records: object[], now: number, gh: Function|null, model: Function|null, previous: object|null,
 *           waiting: Function|null, limit: Function|null, workSource?: string|null, tracker?: Function|null}} io */
async function buildRetro(week, io) {
  const now = io.now;
  const weeks = [];
  for (let i = WEEKS_BEFORE; i >= 0; i--) weeks.push(addDays(week, -7 * i));
  const github = io.gh ? await collectGithub(io.gh, weeks, now) : { byWeek: {}, issues: null, errors: ['GitHub: not asked'] };
  const pulls = io.gh || io.ado ? await prFacts({ records: io.records, weeks, now, gh: io.gh, ado: io.ado || null }) : null; // #1021
  const all = weeks.map((w) => weekValues(io.records, w, { now, gh: github.byWeek, pr: pulls && pulls.byWeek, workSource: io.workSource }));
  const current = all[all.length - 1];
  // #638 - a figure whose meaning changed is not compared across the change
  const changes = changeLog.foldChanges(changeLog.eventsOf(io.records));
  const breaks = changeLog.definitionBreaks(changes);
  const redefined = (id, since) => changeLog.brokenBetween(breaks, id, since, week);
  const from = recordedFrom(io.records);
  const base = all.slice(0, -1).map((x, i) => ({
    values: Object.fromEntries(Object.entries(comparable(current, x, from)).map(([id, v]) => [id, redefined(id, weeks[i]) ? null : v])),
    meta: x.meta,
    messages: recordedBefore(METRIC.get(LEVEL), from, x.week) ? x.messages : null, // #675
  }));
  const card = scorecard(current.values, base.map((x) => x.values), current.meta, base.map((x) => x.meta), { now: current.messages, before: base.map((x) => x.messages) })
    .map((m) => { const on = redefined(m.id, weeks[0]); return on ? { ...m, redefined: on } : m; });
  const losses = lossCandidates(current.values);
  const lastWeek = checkProposals(io.previous, current, base[base.length - 1]).map((p) => {
    const on = redefined(p.metric, addDays(week, -7));
    return on ? { ...p, moved: null, redefined: on } : p;
  });

  const shape = whereOf(current.where); // #675
  const wake = wakeOf(current.wake, current.values.units); // #680
  let judged = null;
  let modelError = io.model ? null : 'not asked';
  if (io.model) {
    const out = await io.model(buildPrompt({ week, card, losses, lastWeek, where: shape ? whereLines(shape) : null, wake: wake ? wakeLines(wake) : null }));
    if (!out.ok) modelError = out.reason;
    else if (!(judged = parseJudgement(out.text, losses.map((l) => l.id)))) modelError = 'bad-answer';
  }
  const proposals = judged ? judged.losses.map((l) => {
    const c = losses.find((x) => x.id === l.id);
    return { id: l.id, change: l.change, metric: c.metric, valueThen: c.amount };
  }) : [];

  const preview = { issues: github.issues, staleItems: await checkStale(staleItems(io.records, now), io.tracker), waiting: null, limit: null };
  if (io.waiting) { try { preview.waiting = await io.waiting(); } catch { /* shown as not available */ } }
  if (io.limit) { try { preview.limit = projectLimit(io.limit(), now); } catch { /* shown as not available */ } }

  // #638 - the recorded changes: a baseline week older than the report's is computed when asked for
  const byWeek = new Map(weeks.map((w, i) => [w, all[i]]));
  const weekData = (w) => {
    if (!byWeek.has(w)) byWeek.set(w, weekValues(io.records, w, { now, gh: github.byWeek, pr: pulls && pulls.byWeek, workSource: io.workSource }));
    return byWeek.get(w);
  };
  // #675 - a change's figure that grows with the work is read at the level of work too: the baseline week's rate at this
  // week's messages (only where the change names its baseline week, so the messages behind the written value are known)
  const levelled = (id, { value, base, better, n, week: w, baseWeek }) => {
    const m = METRIC.get(id);
    if (!m || !m.per || !baseWeek) return null;
    const sent = (x) => (recordedBefore(METRIC.get(LEVEL), from, x) ? weekData(x).messages : null);
    return basisOf({ ...m, better }, { value, messages: weekData(w).messages, weeks: [{ v: base, messages: sent(baseWeek) }], mean: base, n });
  };
  const changeSection = changeLog.changeReport(changes, {
    weeks, now, breaks, trendOf, levelled, figureOf: (id) => FIGURE.get(id),
    weekData: (w) => ({ values: weekData(w).watched, samples: weekData(w).samples }),
    comparableTo: (id, base, w) => { const m = FIGURE.get(id); return recordedBefore(m, from, base) && (!m.opsKey || sameRecording(weekData(w), weekData(base), m.opsKey)); },
  });

  const row = current.how.weeks.find((x) => x.week === week);
  return {
    reviewCost: reviewCostOf(row && row.ops && row.ops.reviewRuns),
    version: 1, week, to: addDays(week, 6), generatedAt: new Date(now).toISOString(), partial: weekRunning(week, now),
    card, losses, judgement: judged ? judged.judgement : null, modelError, proposals, lastWeek, preview, changes: changeSection,
    summary: shape ? buildSummary({ shape, bh: current.bh, card, level: levelOf(current.messages, base.map((x) => x.messages)), losses, proposals, units: current.values.units, wake }) : null,
    landed: landedSince(io.records, week, { now, workSource: io.workSource }),
    context: current.context, effort: current.effort, cloud: current.cloud,
    sources: { machines: current.how.logsFrom, logsMissing: current.how.logsMissing, opsFrom: current.how.opsFrom, githubErrors: [...github.errors, ...(pulls ? pulls.errors : [])], notAvailable: pulls ? pulls.notAvailable : [] },
    pullRequests: pulls ? { ...pulls.byWeek[week], unattributed: pulls.unattributed } : null, // #1021
    accounts: accountWeek(io.accounts, week),
  };
}

// --- the files ----------------------------------------------------------------------------------

const fileOf = (dir, week) => path.join(dir, `${week}.json`);

/** The saved retrospective of [week], or null. */
function readRetro(dir, week) {
  if (!isWeek(week)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(dir, week), 'utf8'));
    return j && j.week === week && Array.isArray(j.card) ? j : null;
  } catch { return null; }
}

/** The weeks that have a file, newest first. */
function listWeeks(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.map((n) => (n.endsWith('.json') ? n.slice(0, -5) : '')).filter(isWeek).sort().reverse();
}

function writeRetro(dir, data) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${fileOf(dir, data.week)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, fileOf(dir, data.week));
}

/** Build [week], against the saved week before it, and save it. */
async function runRetro(week, dir, io) {
  if (!isWeek(week)) throw new Error('week must be a Monday as YYYY-MM-DD');
  const before = readRetro(dir, week);
  const data = await buildRetro(week, { ...io, previous: readRetro(dir, addDays(week, -7)) });
  // #620 - a build the usage freeze held asked no model: it uses up none of the tries
  data.attempts = (before && !before.partial ? before.attempts ?? 1 : 0) + (data.modelError === 'usage-freeze' ? 0 : 1);
  writeRetro(dir, data);
  return data;
}

/** Should the saved [data] (or none) be built now? Yes when there is none, when it was saved while the week
 *  still ran, and, a few times an hour apart, when the model or GitHub failed it. Never on a [frozen] machine
 *  (#620): the report would go out, and be announced, without its judgement. */
function needsBuild(data, now, { frozen = false } = {}) {
  if (frozen) return false;
  if (!data || data.partial) return true;
  const failed = (data.modelError && data.modelError !== 'not asked') || data.sources.githubErrors.length > 0;
  // #620 - a week the freeze held is owed its judgement, whatever its count of tries
  const triesLeft = data.modelError === 'usage-freeze' || (data.attempts ?? 1) < MAX_ATTEMPTS;
  return Boolean(failed) && triesLeft && now - Date.parse(data.generatedAt) >= RETRY_AFTER_MS;
}

// --- the page -------------------------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const missing = (source) => (source === 'github' || source === 'prs' ? 'not available' : 'not recorded');
const value = (v, unit, source) => (v === null || v === undefined ? `<span class="dim">${missing(source)}</span>` : `${esc(v)}${unit ? `&nbsp;${esc(unit)}` : ''}`);
const TREND = { better: ['good', 'better'], worse: ['bad', 'worse'], same: ['dim', 'same'], few: ['dim', 'too few cases'] };
/** A figure with what it rests on, in grey beside it. */
const noted = (v, unit, source, notes) => `${value(v, unit, source)}${v !== null && v !== undefined && notes ? ` <span class="dim">(${esc(notes)})</span>` : ''}`;
const trend = (t) => (t ? `<span class="${TREND[t][0]}">${TREND[t][1]}</span>` : '<span class="dim">-</span>');
const day = (ms) => esc(new Date(ms).toDateString().slice(0, 10));
const table = (heads, rows) => `<div class="scroll"><table><tr>${heads.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table></div>`;

const STYLE = 'body{font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:52rem;padding:1rem;color:#1b1f24;background:#fff}'
  + 'h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:1.8rem;border-bottom:1px solid #8884;padding-bottom:.2rem}h3{font-size:1rem;margin:1rem 0 .3rem}'
  + 'table{border-collapse:collapse;width:100%}th,td{text-align:right;padding:.25rem .5rem;border-bottom:1px solid #8883}th:first-child,td:first-child{text-align:left}'
  + '.scroll{overflow-x:auto}.dim{color:#808890}.good{color:#1a7f37}.bad{color:#c0392b}a{color:#0969da}li{margin:.4rem 0}'
  + '@media (prefers-color-scheme:dark){body{color:#d8dee6;background:#14171a}.good{color:#56d364}.bad{color:#ff7b72}a{color:#6cb6ff}}';

function lossesHtml(d) {
  const o = ['<h2>Biggest losses and what to change</h2>'];
  if (d.proposals.length) {
    o.push(`<ol>${d.proposals.map((p) => {
      const l = d.losses.find((x) => x.id === p.id);
      return `<li><b>${esc(l ? l.label : p.id)}</b> (${l ? value(l.amount, l.unit) : ''})<br>${esc(p.change)}</li>`;
    }).join('')}</ol>`);
  } else {
    o.push(`<p class="dim">No proposals this week${d.modelError ? ` (model: ${esc(d.modelError)})` : ''}.</p>`);
  }
  if (d.losses.length) o.push(table(['Where time or money went', 'This week'], d.losses.map((l) => [esc(l.label), value(l.amount, l.unit)])));
  return o.join('');
}

function lastWeekHtml(d) {
  if (!d.lastWeek.length) return '';
  // a list, not a table: a sentence-long proposal beside three columns is unreadable on a phone
  return `<h2>Did last week's changes move their numbers?</h2><ul>${d.lastWeek.map((p) => `<li>${esc(p.change)}<br><span class="dim">${esc(p.label)}:</span> ${p.valueThen === null ? '<span class="dim">no figure to compare</span>' : value(p.valueThen, p.unit)} then, ${value(p.valueNow, p.unit)} now${p.basis === 'rate' ? ` <span class="dim">(${value(p.expected, p.unit)} expected at this week's level of work)</span>` : ''} - ${p.redefined ? redefinedNote(p.redefined) : trend(p.moved)}</li>`).join('')}</ul>`;
}

const redefinedNote = (on) => `<span class="dim">definition changed ${esc(on)}, not compared</span>`;

/** One figure of a recorded change: before, and in each whole week since. */
function changeFigureHtml(f) {
  const before = f.base === null ? '<span class="dim">no value before</span>' : `${value(f.base, f.unit)} before${f.baseWeek ? ` <span class="dim">(week of ${esc(f.baseWeek)})</span>` : ''}`;
  const week = (w) => `week of ${esc(w.week)}: ${value(w.value, f.unit)}${w.n === null ? '' : ` <span class="dim">(${esc(w.n)} ${esc(w.of)})</span>`}${w.expected === null || w.expected === undefined ? '' : ` <span class="dim">(expected ${value(w.expected, f.unit)} at this week's level of work)</span>`}${w.trend ? ` ${trend(w.trend)}` : ''}${w.note ? ` <span class="dim">${esc(w.note)}, not compared</span>` : ''}`;
  let since;
  if (f.state === 'not-computed') since = '<span class="dim">not computed by the report: write it down at the review</span>';
  else if (!f.weeks.length) since = `<span class="dim">${f.state === 'too-early' ? 'too early: ' : ''}no whole week since</span>`;
  else since = f.weeks.map(week).join('; ');
  const measured = f.measured === null ? '' : `; measured at the review: ${value(f.measured, f.unit)}`;
  return `<li>${esc(f.label)}: ${before}<br>${since}${measured}</li>`;
}

/** #638 - what was changed to move these figures, and what each change did. */
function changesHtml(d) {
  const c = d.changes;
  if (!c || !(c.live.length || c.planned.length || c.due.length)) return '';
  const names = (list) => list.map((x) => `${esc(x.ref)} ${esc(x.title)}`).join('; ');
  const o = ['<h2>Changes and their effect</h2>'];
  if (c.due.length) o.push(`<p><b>Due for review:</b> ${names(c.due)}.</p>`);
  for (const ch of c.live) {
    const when = `Live ${esc(ch.liveOn)}${ch.revertedOn ? `, reverted ${esc(ch.revertedOn)}` : ''}.`;
    const next = ch.verdict ? ` Verdict: <b>${esc(ch.verdict)}</b>.` : ch.reviewOn ? ` Review on ${esc(ch.reviewOn)}.` : '';
    const note = ch.kind === 'definition' ? ' What these figures mean changed: weeks before and after are not comparable.' : '';
    o.push(`<h3>${esc(ch.ref)} ${esc(ch.title)}</h3><p class="dim">${when}${next}${note}</p><ul>${ch.figures.map(changeFigureHtml).join('')}</ul>`);
  }
  if (c.planned.length) o.push(`<p class="dim">Planned, not live yet: ${names(c.planned)}.</p>`);
  return o.join('');
}

const REVIEW_REF = { '(none)': 'no work item', '(other)': 'other items' };

function reviewCostHtml(d) {
  const c = d.reviewCost;
  if (!c) return '';
  // a run that reported no token count adds nothing to the units, and the page says so
  const partly = (n) => (n ? ` <span class="dim">(${esc(n)} not counted)</span>` : '');
  return `<h2>Review cost by item</h2><p>${esc(c.runs)} automated review runs, ${esc(c.unitsM)}&nbsp;M units${partly(c.unknown)}, ${esc(c.blocking)} blocking findings.</p><p class="dim">Units cover the reviewer passes only.</p>`
    + table(['Item', 'Runs', 'Units (M)', 'Blocking'], c.items.map((i) => [esc(REVIEW_REF[i.ref] || i.ref), esc(i.runs), `${esc(i.unitsM)}${partly(i.unknown)}`, esc(i.blocking)]))
    + (c.more ? `<p class="dim">${esc(c.more)} more items not listed.</p>` : '');
}

/** #1021 - what waited for a merge when the week ended, and what each account spent of its week. */
function prHtml(d) {
  const p = d.pullRequests;
  const off = (d.sources.notAvailable || []).length ? `<p class="dim">Not available: ${esc(d.sources.notAvailable.join(', '))}.</p>` : '';
  if (!p || p.itemsWaiting === null) return off ? `<h2>Waiting for a merge</h2>${off}` : '';
  const ages = p.itemsWaiting ? `; half of them had waited ${esc(p.waitingMedianH)}&nbsp;hours or less, the oldest ${esc(p.waitingOldestH)}&nbsp;hours` : '';
  return `<h2>Waiting for a merge</h2><p>When the week ended ${esc(p.itemsWaiting)} work items had a pull request ready and not merged${ages}.</p>`
    + `<p class="dim">Counted from when a pull request was opened.${p.unattributed ? ` ${esc(p.unattributed)} recorded items name no repository or could not be read.` : ''}</p>`;
}
function accountsHtml(d) {
  if (!d.accounts) return '';
  const names = accountNames(d.accounts.map((a) => a.account));
  const n = (v) => (v === null ? '<span class="dim">not recorded</span>' : esc(v));
  return '<h2>Claude accounts</h2>' + table(['Account', "Points of its week spent", "Used at the week's end (%)"],
    d.accounts.map((a, i) => [esc(names[i]), n(a.gained), n(a.used)]));
}

/** #675 - the top of the page: the week's own sentences, from its saved summary; nothing for an older week. */
function summaryHtml(d) {
  const t = summaryText(d.summary);
  if (!t) return '';
  return `<h2>${esc(t.title)}</h2><p>${esc(t.lead)}</p><ul>${t.groups.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>${t.facts.map((f) => `<p>${esc(f)}</p>`).join('')}`
    + (t.losses.length ? `<h3>${esc(t.lossesTitle)}</h3><ol>${t.losses.map((l) => `<li>${esc(l)}</li>`).join('')}</ol>` : '');
}

function cardHtml(d) {
  const base = (m) => [cases(m.kind, m.baseN), m.weeks ? `${m.weeks} wk` : ''].filter(Boolean).join(', ');
  // #675 - an adjusted row shows what the earlier weeks give at this week's level of work; one that could not be says so
  const earlier = (m) => {
    if (m.redefined && m.mean === null) return '<span class="dim">not comparable</span>';
    const mean = noted(m.mean, m.unit, m.source, base(m));
    return m.basis === 'rate' ? `${mean}<br>${value(m.expected, m.unit)} <span class="dim">expected at this week's level of work (${esc(m.rateWeeks)} wk)</span>` : mean;
  };
  const change = (m) => (m.redefined ? `${m.trend ? `${trend(m.trend)} ` : ''}<span class="dim">definition changed ${esc(m.redefined)}</span>`
    : `${trend(m.trend)}${m.per && m.basis !== 'rate' && m.mean !== null ? ' <span class="dim">not adjusted</span>' : ''}`);
  const level = d.summary && d.summary.level ? `<p>${esc(levelText(d.summary.level))}</p>` : '';
  return `<h2>Scorecard</h2>${level}${AREAS.map(([area, title]) => `<h3>${title}</h3>${table(['', 'This week', `Earlier weeks that compare (up to ${WEEKS_BEFORE})`, 'Change'],
    d.card.filter((m) => m.area === area).map((m) => [esc(m.label), noted(m.value, m.unit, m.source, cases(m.kind, m.n)), earlier(m), change(m)]))}`).join('')}`;
}

/** #630 - where the cache cost went by context size, and which tools filled the context. A week saved before
 *  these were recorded has no section. */
function contextHtml(d) {
  const c = d.context;
  if (!c) return '';
  const o = ['<h2>Cache by context size</h2>'];
  o.push(table(['Context of the call', 'Read, M tokens', 'Written, M tokens', 'Cost, M units', 'Share'],
    c.bands.map((b) => [esc(b.band), esc(b.readTokM), esc(b.writeTokM), esc(b.unitsM), `${esc(b.sharePct)}%`])));
  o.push(`<p>Cold starts: ${esc(c.cold.n)} (${esc(c.cold.subN)} of them subagents), ${esc(c.cold.unitsM)}&nbsp;M units of cache writes.</p>`);
  if (c.measuredPct < 100) o.push(`<p class="dim">Measured on ${esc(c.measuredPct)}% of the week's units.</p>`);
  if (c.toolOut.length) o.push('<h3>Tool results put into the context</h3>', table(['Tool', 'About, thousand tokens'], c.toolOut.map((x) => [esc(x.tool), esc(x.kTok)])));
  return o.join('');
}

/** #632 - every string is escaped: model names come from other machines' records. */
function landedHtml(d) {
  const l = d.landed;
  if (!l || !l.days) return '';
  const n = (v) => (v === null || v === undefined ? '<span class="dim">-</span>' : esc(v));
  const count = (x) => (x.n ? `${esc(x.n)} (${esc(x.unitsM)}M)` : '0');
  const rows = l.models.map((r) => [esc(r.model), `${esc(r.fixes)}${l.tooFew || r.tooFew ? ' <span class="dim">too few</span>' : ''}`,
    n(r.medianUnitsM), n(r.medianUsd), count(r.thrownAway), count(r.followUps), n(r.allInUnitsM), n(r.leadUnitsM), n(r.allInUsd)]);
  return `<h2>What a landed fix took, by model</h2><p class="dim">${esc(recordedNote(l))}.</p>`
    + (rows.length ? table(['Model', 'Fixes', 'Units M (median)', 'List $ (median)', 'Thrown away', 'Follow-ups', 'All-in M per fix', 'Of which lead M', 'All-in $ per fix'], rows) : '<p>No landed work item yet.</p>')
    + `<p class="dim">A fix is a work item that reached committed, ready for test or done; features count. Cost is every session that reported it, the lead included. Dollars are list price (${esc(l.price.url)}, read ${esc(l.price.read)}), not what a subscription pays.</p>`;
}

/** #998 - the week by effort level, and #997 - its cloud sessions. A week saved before they were kept has no section. */
function effortHtml(d) {
  const e = d.effort;
  if (!e || !e.rows.length) return '';
  const n = (v) => (v === null || v === undefined ? '<span class="dim">-</span>' : esc(v));
  const count = (v, few) => `${esc(v)}${few ? ' <span class="dim">too few</span>' : ''}`;
  const cells = (x) => [esc(x.unitsM), `${esc(x.sharePct)}%`, esc(x.calls), esc(x.sessions)];
  const heads = ['Units M', 'Share', 'Calls', 'Sessions'];
  const l = d.landed;
  const o = ['<h2>By effort level</h2>', table(['Level', ...heads], e.levels.map((x) => [esc(x.effort), ...cells(x)])),
    '<h3>By model and level</h3>', table(['Model', 'Level', ...heads], e.rows.map((x) => [esc(x.model), esc(x.effort), ...cells(x)]))];
  if (e.bugHunter.length) o.push('<h3>Bug hunter, fixed at the first pass</h3>', table(['Level', 'Fixed', 'First pass'], e.bugHunter.map((x) => [esc(x.effort), count(x.fixed, x.tooFew), `${esc(x.firstPassYieldPct)}%`])));
  if (l && l.efforts && l.efforts.length) o.push('<h3>What a landed fix took</h3>', `<p class="dim">${esc(recordedNote(l))}.</p>`, table(['Level', 'Fixes', 'Units M (median)', 'All-in M per fix'], l.efforts.map((x) => [esc(x.effort), count(x.fixes, l.tooFew || x.tooFew), n(x.medianUnitsM), n(x.allInUnitsM)])));
  o.push(`<p class="dim">${esc(EFFORT_NOTE)}</p>`);
  return o.join('');
}

function cloudHtml(d) {
  const c = d.cloud;
  if (!c || !c.sessions) return '';
  return `<h2>Cloud sessions</h2><p>${esc(c.unitsM)}&nbsp;M units in ${esc(c.sessions)} sessions, inside the week's total.${c.incomplete ? ` ${esc(c.incomplete)} of them are incomplete.` : ''}${c.subagentCalls ? ` They started ${esc(c.subagentCalls)} subagents, which are not counted.` : ''}</p>`
    + table(['Project', 'Units M'], c.projects.map((x) => [esc(x.project), esc(x.unitsM)]))
    + `<p class="dim">${esc(CLOUD_NOTE)}.</p>`;
}

function previewHtml(d) {
  const p = d.preview;
  const o = ['<h2>The week ahead</h2>', '<h3>Weekly limit</h3>'];
  o.push(p.limit
    ? `<p>${esc(p.limit.usedPct)}% used, resets ${day(p.limit.resetAt)}. At this pace ${esc(p.limit.atResetPct)}% by then${p.limit.runsOutAt ? `, <span class="bad">running out ${day(p.limit.runsOutAt)}</span>` : ''}.</p>`
    : '<p class="dim">not available</p>');
  o.push('<h3>Sessions waiting for you</h3>');
  if (!p.waiting) o.push('<p class="dim">not available</p>');
  else if (!p.waiting.length) o.push('<p>None.</p>');
  else o.push(`<ul>${p.waiting.map((s) => `<li>${esc(s.name)} <span class="dim">${esc(s.server || '')}${s.refs.length ? ` - ${esc(s.refs.join(', '))}` : ''}</span></li>`).join('')}</ul>`);
  o.push('<h3>Open issues</h3>');
  if (!p.issues) o.push('<p class="dim">not available</p>');
  else o.push(`<p>${esc(p.issues.open)} open. Oldest:</p><ul>${p.issues.oldest.map((i) => `<li>#${esc(i.number)} ${esc(i.title)} <span class="dim">${esc(i.days)} days</span></li>`).join('')}</ul>`);
  o.push(`<h3>Work items stuck over ${STALE_ITEM_DAYS} days (touched in the last ${STALE_TOUCHED_DAYS})</h3>`);
  if (!p.staleItems.total) o.push(`<p>None${p.staleItems.unknown ? ' with a recorded state' : ''}.</p>`);
  else o.push(`<p>${esc(p.staleItems.total)} still planning, in progress or blocked. Oldest:</p><ul>${p.staleItems.oldest.map((i) => `<li>${esc(i.item)}${i.title ? ` ${esc(i.title)}` : ''} <span class="dim">${esc(i.state)}${i.trackerState ? ` (tracker: ${esc(i.trackerState)})` : ''}, ${esc(i.days)} days, last touched ${esc(i.lastDay)}</span></li>`).join('')}</ul>`);
  if (p.staleItems.closedInTracker) o.push(`<p class="dim">${esc(p.staleItems.closedInTracker)} more are closed or delivered in their tracker, but their session never reported it.</p>`);
  if (p.staleItems.unresolved) o.push(`<p class="dim">${esc(p.staleItems.unresolved)} of those listed could not be found in a tracker.</p>`);
  if (p.staleItems.unknown) o.push(`<p class="dim">${esc(p.staleItems.unknown)} more have no recorded state (a machine on an older version).</p>`);
  return o.join('');
}

/** What could not be read, each under the source it came from: a message that names none is GitHub's. */
function errorLine(errors) {
  const named = /^(GitHub|Azure DevOps)/;
  const bare = errors.filter((e) => !named.test(e));
  return [bare.length ? `GitHub: ${esc(bare.join('; '))}.` : '', ...errors.filter((e) => named.test(e)).map((e) => `${esc(e)}.`)].filter(Boolean).join(' ');
}

/** The page for a saved retrospective. [weeks] are the others to link to. EVERY string is escaped. */
function renderHtml(d, weeks = []) {
  const src = d.sources;
  const foot = [
    `Machines with logs: ${esc(src.machines.join(', ') || 'none')}.`,
    src.logsMissing.length ? `No log records from ${esc(src.logsMissing.join(', '))}.` : '',
    `Operations recorded by: ${esc(src.opsFrom.join(', ') || 'no machine for this week')}.`,
    errorLine(src.githubErrors),
    'Units are an estimate of weighted model cost, in millions; a unit does not price one model above another.',
    'n is how many cases a figure rests on. Rework is not measured.',
  ].filter(Boolean).join(' ');
  const nav = weeks.filter((w) => w !== d.week).slice(0, 12).map((w) => `<a href="/usage/retro/${esc(w)}">${esc(w)}</a>`).join(' ');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + `<title>Week of ${esc(d.week)}</title><style>${STYLE}</style></head><body>`
    + `<h1>Week of ${esc(d.week)} to ${esc(d.to)}${d.partial ? ' (not over yet)' : ''}</h1>`
    + `<p>${d.judgement ? esc(d.judgement) : '<span class="dim">No judgement this week.</span>'}</p>`
    + summaryHtml(d) + lossesHtml(d) + lastWeekHtml(d) + changesHtml(d) + cardHtml(d) + prHtml(d) + accountsHtml(d) + landedHtml(d) + effortHtml(d) + cloudHtml(d) + contextHtml(d) + reviewCostHtml(d) + previewHtml(d)
    + `<p class="dim">${foot} Built ${esc(d.generatedAt.slice(0, 16).replace('T', ' '))}Z.</p>`
    + (nav ? `<p>Other weeks: ${nav}</p>` : '')
    + '</body></html>';
}

module.exports = {
  WEEKS_BEFORE, DEFAULT_MODEL, AREAS, METRICS, WATCHED, CANDIDATES,
  isWeek, addDays, dueWeek, weekEndAt, weekRunning, weekValues, recordedFrom, scorecard, basisOf, trendOf, lossCandidates, checkProposals,
  wholeShares, whereOf, whereLines, wakeOf, wakeLines, levelOf, buildSummary, summaryText, buildPrompt, parseJudgement, createModel, createGh, collectGithub, staleItems, checkStale, freshestLimit, projectLimit,
  buildRetro, runRetro, needsBuild, accountNames, comparable, readRetro, writeRetro, listWeeks, renderHtml,
};
