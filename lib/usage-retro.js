'use strict';
// --- The weekly retrospective (#612, step 2) ------------------------------------------------
//
// One week reviewed against the four before it, in one JSON file per week (`logs/retro/<Monday>.json`) that
// the page renders on request. This module owns the metric table, the loss candidates, the model's prompt
// and how its answer is read, the preview of the coming week, and the HTML. The changes made to move these
// figures, and what each did (#638), are lib/usage-changes.js's.
//
// COMPARABLE WEEKS ONLY: an operations figure is averaged over the earlier weeks that the same machines
// recorded in full; a rollout week would otherwise read as "worse".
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
const { buildReport } = require('./usage-report');
const { weekOf } = require('./usage-week');
const { TRACKER_STATE_STAGES } = require('./mc-stage');
const modelCli = require('./model-cli');
const { RECORDED_FROM, recordedNote } = require('./usage-landed');
const { unitsOf, cacheWriteUnitsOf } = require('./usage-weights');
const changeLog = require('./usage-changes');

const WEEKS_BEFORE = 4;
const MAX_LOSSES = 3;
const JUDGEMENT_MAX = 1200;
const CHANGE_MAX = 300;
const DEFAULT_MODEL = 'sonnet';
const MODEL_TIMEOUT_MS = 180e3;
const DUE_HOUR = 7; // local time, Monday
const STALE_ITEM_DAYS = 7;
const STALE_TOUCHED_DAYS = 14; // older than that and untouched is abandoned, not waiting
const OPEN_STATES = Object.freeze(['planning', 'in-progress', 'blocked']); // ready-for-test and committed are delivered
const STALE_LIST_MAX = 200; // stuck items checked against their tracker and listed by name
// #629 - a tracker state that proves the code left the developer (lib/mc-stage.js owns which: committed, parked,
// merged, ready for test, done), or a closed item. An item the dashboard still calls open but whose tracker says
// one of these is stale reporting, not stuck work.
const DELIVERED_TRACKER_STATES = Object.freeze(Object.keys(TRACKER_STATE_STAGES));
const SAME_WITHIN = 0.05; // a change under 5% of the earlier average is "same"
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

// --- the scorecard ------------------------------------------------------------------------
// `get` takes {r: the week's report, w: its How-I-work row, ops: w.ops, items: its work items, gh: GitHub's
// figures for it, has: any session at all, logs: any machine's log roll-up}. null = not recorded.

const AUTOMATION_CLASSES = Object.freeze(['handoff', 'wt-automation', 'pipeline-check']);
const ledger = (get) => (c) => (c.has ? num(get(c)) : null);
const fromOps = (key, get) => Object.assign((c) => (c.ops && c.ops[key] ? num(get(c.ops[key])) : null), { ops: key });
const fromGh = (key) => (c) => num(c.gh[key]);

function metric(area, id, label, unit, better, get, source = 'ledger') {
  return Object.freeze({ area, id, label, unit, better, get, source, opsKey: get.ops || null });
}

const AREAS = Object.freeze([['cost', 'Cost'], ['quality', 'Quality'], ['speed', 'Speed'], ['yours', 'Your time'], ['reliability', 'Reliability']]);

const METRICS = Object.freeze([
  metric('cost', 'units', 'Units spent', 'M', 'down', ledger((c) => c.r.totals.unitsM)),
  metric('cost', 'units_per_item', 'Units per finished work item (median)', 'M', 'down', ledger((c) => c.items.medianUnitsM)),
  metric('cost', 'units_per_prompt', 'Units per prompt you typed', 'M', 'down', ledger((c) => c.w.unitsPerHumanPromptM)),
  metric('cost', 'opus_share', 'Share spent on Opus', '%', 'down', ledger((c) => c.r.totals.opusSharePct)),
  metric('cost', 'routine_opus', 'Opus in child, hand-off, review and automation sessions', 'M', 'down', ledger((c) => c.r.routine.opusUnitsM)),
  metric('cost', 'wake_units', 'Re-reading after a pause over 1 h', 'M', 'down', ledger((c) => c.r.wake.unitsM)),
  metric('cost', 'automation_units', 'Hand-offs and automated checks', 'M', 'down', ledger((c) => R1(sum(c.r.byClass.filter((x) => AUTOMATION_CLASSES.includes(x.cls)).map((x) => x.unitsM))))),
  metric('cost', 'peak_ctx', 'Median peak context', 'k', 'down', ledger((c) => c.w.medianPeakCtxK)),
  metric('cost', 'compactions', 'Compactions', '', 'down', ledger((c) => c.r.compactions.n)),
  metric('cost', 'big_ctx_units', 'Cache cost of calls over 200k context', 'M', 'down', ledger((c) => (c.ctxTotal ? c.ctxTotal.bands[c.ctxTotal.bands.length - 1].unitsM : null))),
  metric('cost', 'big_ctx_share', 'Share of cache cost spent over 200k context', '%', 'down', ledger((c) => (c.ctxShare ? c.ctxShare.bands[c.ctxShare.bands.length - 1].sharePct : null))),
  metric('cost', 'cold_units', 'Cold starts (first call of a session or subagent)', 'M', 'down', ledger((c) => (c.ctxTotal ? c.ctxTotal.cold.unitsM : null))),

  metric('quality', 'corrections', 'Times you corrected Claude', '', 'down', ledger((c) => c.w.corrections)),
  metric('quality', 'ci_first_try', 'Pull requests green on the first CI run', '%', 'up', fromGh('ciFirstTryPct'), 'github'),
  metric('quality', 'red_runs_pct', 'Local test runs that failed', '%', 'down', fromOps('testRuns', (t) => (t.n ? Math.round((100 * t.red) / t.n) : null)), 'ops'),
  metric('quality', 'flaky', 'Flaky tests seen', '', 'down', fromOps('testRuns', (t) => t.flaky), 'ops'),
  metric('quality', 'review_findings', 'Must and should findings per review', '', 'down', fromOps('reviews', (v) => (v.n ? R1((v.must + v.should) / v.n) : null)), 'ops'),
  metric('quality', 'reopened', 'Issues reopened', '', 'down', fromGh('reopened'), 'github'),
  metric('quality', 'reverts', 'Revert commits', '', 'down', fromGh('reverts'), 'github'),
  metric('quality', 'bh_first_pass', 'Bug hunter first-pass yield', '%', 'up', ledger((c) => c.r.bugHunter.firstPassYieldPct)),

  metric('speed', 'items_done', 'Work items finished', '', 'up', ledger((c) => (c.items.worked ? c.items.done : null))),
  metric('speed', 'hours_to_done', 'Hours from start to done (median)', 'h', 'down', ledger((c) => c.items.medianStartToDoneH)),
  metric('speed', 'pr_merge_h', 'Hours from pull request to merge (median)', 'h', 'down', fromGh('prMergeH'), 'github'),
  metric('speed', 'ci_median_min', 'CI wall time per commit (median)', 'min', 'down', fromGh('ciMedianMin'), 'github'),
  metric('speed', 'ci_failed_h', 'Hours of failed CI runs', 'h', 'down', fromGh('ciFailedH'), 'github'),
  metric('speed', 'test_hours', 'Hours of local test runs', 'h', 'down', fromOps('testRuns', (t) => hours(t.ms)), 'ops'),
  metric('speed', 'red_test_h', 'Hours of failed test runs', 'h', 'down', fromOps('testRuns', (t) => hours(t.redMs)), 'ops'),
  metric('speed', 'lease_wait_h', 'Hours queued for a shared resource', 'h', 'down', fromOps('leases', (l) => hours(sum(Object.values(l).map((v) => v.waitMs)))), 'ops'),

  metric('yours', 'prompts', 'Prompts you typed', '', 'down', ledger((c) => c.r.totals.humanPrompts)),
  metric('yours', 'asked', 'Questions put to you', '', 'down', ledger((c) => c.w.asked)),
  metric('yours', 'wait_you_h', 'Session hours waiting for you', 'h', 'down', ledger((c) => c.r.time.waitYouH)),
  metric('yours', 'wait_you_median', 'Median wait for you', 'min', 'down', ledger((c) => c.r.time.waitYouMedianMin)),

  metric('reliability', 'server_starts', 'Server starts', '', 'down', fromOps('health', (h) => h.starts), 'ops'),
  metric('reliability', 'server_errors', 'Server error lines', '', 'down', fromOps('health', (h) => h.errors), 'ops'),
  metric('reliability', 'web_crashes', 'Web server crashes', '', 'down', fromOps('health', (h) => h.webCrashes), 'ops'),
  metric('reliability', 'cold_restarts', 'Terminal worker restarts', '', 'down', fromOps('health', (h) => h.coldRestarts), 'ops'),
  metric('reliability', 'undelivered', 'Input not delivered or not confirmed', '', 'down', fromOps('delivery', (d) => sum(Object.values(d))), 'ops'),
  metric('reliability', 'handoffs_failed', 'Automatic hand-offs that failed', '', 'down', (c) => (c.has && c.logs ? num(c.w.handoffs.failed) : null)),
  metric('reliability', 'min_disk', 'Lowest free disk on any machine', 'GB', 'up', fromOps('health', (h) => h.minDiskFreeGb), 'ops'),
  metric('reliability', 'min_mem', 'Lowest free memory on any machine', 'GB', 'up', fromOps('health', (h) => h.minMemFreeGb), 'ops'),
]);
const METRIC = new Map(METRICS.map((m) => [m.id, m]));

// --- figures a change may name (#638) ----------------------------------------------------------
// The scorecard's metrics, plus these: what a recorded change is meant to move and the scorecard does
// not carry. They are shown only under their change, and the model is not given them.
const classRow = (c, cls) => c.r.byClass.find((x) => x.cls === cls) || { sessions: 0, unitsM: 0, compactions: 0, p90PeakCtxK: null };
const WATCHED = Object.freeze([
  metric('cost', 'review_sessions', 'Reviewer sessions', '', 'down', ledger((c) => classRow(c, 'pr-review').sessions)),
  metric('cost', 'review_units', 'Units in reviewer sessions', 'M', 'down', ledger((c) => classRow(c, 'pr-review').unitsM)),
  metric('cost', 'cache_read_units', 'Units re-reading context (cache read)', 'M', 'down', ledger((c) => R1(unitsOf({ cr: c.r.totals.tokM.cr })))),
  metric('cost', 'cache_write_units', 'Units writing context (cache write)', 'M', 'down', ledger((c) => R1(cacheWriteUnitsOf(c.r.totals.tokM)))),
  metric('cost', 'child_compactions', 'Compactions in child sessions', '', 'down', ledger((c) => classRow(c, 'child').compactions)),
  metric('cost', 'child_peak_ctx', 'Peak context of child sessions (9 in 10 stay under)', 'k', 'down', ledger((c) => classRow(c, 'child').p90PeakCtxK)),
]);
const FIGURE = new Map([...METRICS, ...WATCHED].map((m) => [m.id, m]));

// How many cases a figure rests on, where that is not simply the week's sessions (ledger) or machines (ops).
const SAMPLES = Object.freeze([
  [['units_per_item', 'hours_to_done'], 'finished items', (c) => c.items.done],
  [['units_per_prompt'], 'prompts', (c) => c.r.totals.humanPrompts],
  [['red_runs_pct', 'flaky', 'test_hours', 'red_test_h'], 'test runs', (c) => c.ops && c.ops.testRuns && c.ops.testRuns.n],
  [['review_findings'], 'reviews', (c) => c.ops && c.ops.reviews && c.ops.reviews.n],
  [['review_units'], 'reviewer sessions', (c) => classRow(c, 'pr-review').sessions],
  [['child_compactions', 'child_peak_ctx'], 'child sessions', (c) => classRow(c, 'child').sessions],
]);

/** `{n, of}` for figure [m] in the week [c]; null when the week has none or it is not known. */
function sampleOf(m, c) {
  const own = SAMPLES.find(([ids]) => ids.includes(m.id));
  let of = null;
  let n = null;
  if (own) [of, n] = [own[1], own[2](c)];
  else if (m.source === 'ledger') [of, n] = ['sessions', c.r.totals.sessions];
  else if (m.source === 'ops') [of, n] = ['machines', c.w.opsWho && c.w.opsWho[m.opsKey] && c.w.opsWho[m.opsKey].length];
  return num(n) === null || !(c.has || c.ops) ? null : { n, of };
}

/** What may be named a loss, each tied to the metric next week's report checks it by. */
const CANDIDATES = Object.freeze([
  { id: 'big_context', label: 'Reading and writing contexts over 200k tokens', metric: 'big_ctx_units' },
  { id: 'cold_starts', label: 'Cold starts of new sessions and subagents', metric: 'cold_units' },
  { id: 'wake', label: 'Re-reading context after a pause over an hour', metric: 'wake_units' },
  { id: 'routine_opus', label: 'Opus in child, hand-off, review and automation sessions', metric: 'routine_opus' },
  { id: 'automation', label: 'Units spent on hand-offs and automated checks', metric: 'automation_units' },
  { id: 'waiting', label: 'Sessions waiting for you', metric: 'wait_you_h' },
  { id: 'red_tests', label: 'Failed local test runs', metric: 'red_test_h' },
  { id: 'queue', label: 'Queueing for a shared resource', metric: 'lease_wait_h' },
  { id: 'failed_ci', label: 'Failed CI runs', metric: 'ci_failed_h' },
]);

/** The figures of every metric for [week]. */
function weekValues(records, week, { now, gh, workSource }) {
  const r = buildReport(records, { now: weekEndAt(week, now), days: 7, workSource });
  const how = r.howIWork;
  const w = how.weeks.find((x) => x.week === week);
  const measured = (min) => (r.context && r.context.measuredPct >= min ? r.context : null);
  const c = {
    r, w: w || {}, ops: w ? w.ops : null, items: how.workItems, gh: (gh && gh[week]) || {},
    has: r.totals.sessions > 0 && Boolean(w), logs: how.logsFrom.length > 0,
    ctxShare: measured(CONTEXT_SHARE_MIN_PCT), ctxTotal: measured(CONTEXT_TOTAL_MIN_PCT),
  };
  return {
    values: Object.fromEntries(METRICS.map((m) => [m.id, m.get(c)])),
    watched: Object.fromEntries([...FIGURE].map(([id, m]) => [id, m.get(c)])),
    samples: Object.fromEntries([...FIGURE].map(([id, m]) => [id, sampleOf(m, c)])),
    how, context: r.context, opsWho: c.w.opsWho || {}, opsLate: c.w.opsLate || [],
  };
}

/** #632 - what a landed fix took, by model, over everything recorded up to the end of [week]: one week
 *  holds too few fixes to say anything. The model that writes the judgement is not given it. */
function landedSince(records, week, { now, workSource }) {
  const end = weekEndAt(week, now);
  const days = Math.min(400, Math.max(1, Math.ceil((end - Date.parse(`${RECORDED_FROM}T00:00:00Z`)) / DAY) + 1));
  return buildReport(records, { now: end, days, workSource }).landed;
}

/** Did both weeks record operations figure [key] whole, by the same machines? */
const sameRecording = (current, earlier, key) => !current.opsLate.includes(key) && !earlier.opsLate.includes(key)
  && String(current.opsWho[key] || '') === String(earlier.opsWho[key] || '');

/** [earlier]'s values, with each operations figure kept only where it can be compared with [current]'s: both
 *  weeks recorded it whole, by the same machines. */
function comparable(current, earlier) {
  return Object.fromEntries(METRICS.map((m) => [m.id, m.opsKey && !sameRecording(current, earlier, m.opsKey) ? null : earlier.values[m.id]]));
}

/** 'better' | 'worse' | 'same' for [value] against [base] under [better]; null when either is missing. */
function trendOf(value, base, better) {
  if (value === null || value === undefined || base === null || base === undefined) return null;
  if (Math.abs(value - base) <= SAME_WITHIN * Math.abs(base)) return 'same';
  return (value < base) === (better === 'down') ? 'better' : 'worse';
}

/** Each metric of this week against the mean of the earlier weeks that have it. */
function scorecard(current, earlier) {
  return METRICS.map((m) => {
    const value = current[m.id];
    const had = earlier.map((v) => v[m.id]).filter((v) => v !== null);
    const mean = had.length ? R1(sum(had) / had.length) : null;
    return { id: m.id, area: m.area, label: m.label, unit: m.unit, better: m.better, source: m.source, value, mean, weeks: had.length, trend: trendOf(value, mean, m.better) };
  });
}

function lossCandidates(values) {
  return CANDIDATES
    .map((c) => ({ id: c.id, label: c.label, metric: c.metric, amount: values[c.metric], unit: METRIC.get(c.metric).unit }))
    .filter((c) => c.amount !== null && c.amount > 0);
}

/** Last week's proposals, each with whether its number moved. */
function checkProposals(previous, values) {
  const list = previous && Array.isArray(previous.proposals) ? previous.proposals : [];
  return list.filter((p) => p && METRIC.has(p.metric)).map((p) => {
    const m = METRIC.get(p.metric);
    const now = values[p.metric];
    return { id: p.id, change: String(p.change || ''), metric: p.metric, label: m.label, unit: m.unit, valueThen: num(p.valueThen), valueNow: now, moved: trendOf(now, num(p.valueThen), m.better) };
  });
}

// --- the model ------------------------------------------------------------------------------

const show = (v, unit) => (v === null || v === undefined ? 'not recorded' : `${v}${unit ? ` ${unit}` : ''}`);

const NOT_COMPARABLE = 'not comparable, its definition changed';

/** The whole prompt: numbers and labels this module computed, never a title, a session name or a path. */
function buildPrompt({ week, card, losses, lastWeek }) {
  const lines = [
    'You review one week of one developer\'s work with AI coding agents. The numbers below were computed by scripts.',
    'Reply with ONE JSON object and nothing else:',
    '{"judgement": "<2 to 4 plain sentences on how the week went and what matters most>", "losses": [{"id": "<an id from LOSSES>", "change": "<one concrete change to try next week>"}]}',
    `Rules: at most ${MAX_LOSSES} losses, each id once, the ones that cost most first. judgement at most ${JUDGEMENT_MAX} characters, each change at most ${CHANGE_MAX}.`,
    'Do not write any number or percentage: the page prints the numbers itself. Plain English, no markdown. Do not invent facts that are not below.',
    'Notes: "M" means millions of weighted model cost units. Levers the developer has: which model a task runs on (Opus costs far more than Sonnet or Haiku), how long a session grows before it is handed to a fresh one, closing idle sessions, how often automation wakes a session, answering or pre-deciding questions, running tests before pushing.',
    '"Sessions waiting for you" counts every idle session, nights included, so only part of it is lost time.',
    'Every call re-reads its whole context, and a new session or subagent pays a cold start: handing off earlier cuts the first and adds to the second.',
    '',
    `WEEK STARTING ${week}`,
    'SCORECARD (this week | average of earlier weeks | which direction is better):',
    ...card.filter((m) => m.value !== null).map((m) => `- ${m.label}: ${show(m.value, m.unit)} | ${m.redefined && m.mean === null ? NOT_COMPARABLE : show(m.mean, m.unit)} | ${m.better}`),
    '',
    'LOSSES:',
    ...losses.map((l) => `- id ${l.id}: ${l.label}: ${show(l.amount, l.unit)}`),
  ];
  if (lastWeek.length) {
    lines.push('', 'LAST WEEK\'S PROPOSALS:', ...lastWeek.map((p) => `- ${p.change} (${p.label}: ${p.redefined ? NOT_COMPARABLE : `${show(p.valueThen, p.unit)} then, ${show(p.valueNow, p.unit)} now`})`));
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

// --- GitHub ----------------------------------------------------------------------------------

/** `async (args) => stdout` of the GitHub CLI, run in [cwd] so it answers for that checkout's origin. */
function createGh(cwd) {
  return (args) => new Promise((resolve, reject) => {
    execFile('gh', args, { cwd, windowsHide: true, timeout: 60e3, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => (err ? reject(new Error(String(err.code || err.message).slice(0, 80))) : resolve(stdout)));
  });
}

const RUN_LIMIT = 1000;
const PR_LIMIT = 200;
// #629 - issue events run ~400 a week here: 5 pages reached back two weeks, so earlier weeks had no figure
const API_PAGES = 20;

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
    out[week].ciMedianMin = Math.round(middle(mine.map((c) => (c.end - c.start) / 60e3)));
    if (firsts.length) out[week].ciFirstTryPct = Math.round((100 * firsts.filter((c) => c.ok).length) / firsts.length);
    out[week].ciFailedH = R1(sum(failed.map((x) => Math.max(0, Date.parse(x.updatedAt) - Date.parse(x.startedAt || x.createdAt)))) / 36e5);
  }
}

async function prFigures(gh, weeks, out) {
  const prs = JSON.parse(await gh(['pr', 'list', '--state', 'merged', '--limit', String(PR_LIMIT), '--search', `merged:>=${weeks[0]} sort:updated-desc`, '--json', 'createdAt,mergedAt']));
  if (prs.length >= PR_LIMIT) return;
  for (const week of weeks) {
    const took = prs.filter((p) => weekOf(p.mergedAt) === week).map((p) => (Date.parse(p.mergedAt) - Date.parse(p.createdAt)) / 36e5);
    if (took.length) out[week].prMergeH = R1(middle(took));
  }
}

/** Pages of a newest-first list until one reaches back past [sinceMs]; `{rows, from}`, from = how far back
 *  the rows are complete. */
async function pagesBack(gh, url, sinceMs, timeOfRow) {
  const rows = [];
  for (let page = 1; page <= API_PAGES; page++) {
    const batch = JSON.parse(await gh(['api', `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`]));
    rows.push(...batch);
    if (batch.length < 100) return { rows, from: -Infinity };
    if (timeOfRow(batch[batch.length - 1]) < sinceMs) return { rows, from: sinceMs };
  }
  return { rows, from: timeOfRow(rows[rows.length - 1]) };
}

async function reworkFigures(gh, weeks, out) {
  const since = Date.parse(`${weeks[0]}T00:00:00Z`);
  const events = await pagesBack(gh, 'repos/{owner}/{repo}/issues/events', since, (e) => Date.parse(e.created_at));
  const commits = await pagesBack(gh, `repos/{owner}/{repo}/commits?since=${weeks[0]}T00:00:00Z`, since, (c) => Date.parse(c.commit.committer.date));
  for (const week of weeks) {
    const start = Date.parse(`${week}T00:00:00Z`);
    if (start >= events.from) out[week].reopened = events.rows.filter((e) => e.event === 'reopened' && weekOf(e.created_at) === week).length;
    if (start >= commits.from) out[week].reverts = commits.rows.filter((c) => /^Revert\b/.test(c.commit.message) && weekOf(c.commit.committer.date) === week).length;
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
  await attempt('rework', () => reworkFigures(gh, weeks, byWeek));
  await attempt('open issues', async () => { issues = await openIssues(gh, now); });
  return { byWeek, issues, errors };
}

// --- the preview of the coming week ------------------------------------------------------------

/** Work items first seen over 7 days ago, touched in the last 14, whose last reported state is still planning,
 *  in progress or blocked, oldest first. `unknown`: the same age and not done, but from a machine whose records
 *  carry no state yet. */
function staleItems(records, now) {
  const by = new Map();
  for (const r of records) {
    if (r.type !== 'work-item') continue;
    const it = by.get(r.item) || { item: r.item, first: r.first, lastDay: r.lastDay, done: false, state: null, stateDay: '' };
    if (r.first < it.first) it.first = r.first;
    if (r.lastDay > it.lastDay) it.lastDay = r.lastDay;
    if (r.done) it.done = true;
    if (r.state && r.lastDay >= it.stateDay) { it.state = r.state; it.stateDay = r.lastDay; }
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
  const all = weeks.map((w) => weekValues(io.records, w, { now, gh: github.byWeek, workSource: io.workSource }));
  const current = all[all.length - 1];
  // #638 - a figure whose meaning changed is not compared across the change
  const changes = changeLog.foldChanges(changeLog.eventsOf(io.records));
  const breaks = changeLog.definitionBreaks(changes);
  const redefined = (id, from) => changeLog.brokenBetween(breaks, id, from, week);
  const earlier = all.slice(0, -1).map((x, i) => Object.fromEntries(Object.entries(comparable(current, x)).map(([id, v]) => [id, redefined(id, weeks[i]) ? null : v])));
  const card = scorecard(current.values, earlier).map((m) => { const on = redefined(m.id, weeks[0]); return on ? { ...m, redefined: on } : m; });
  const losses = lossCandidates(current.values);
  const lastWeek = checkProposals(io.previous, current.values).map((p) => {
    const on = redefined(p.metric, addDays(week, -7));
    return on ? { ...p, moved: null, redefined: on } : p;
  });

  let judged = null;
  let modelError = io.model ? null : 'not asked';
  if (io.model) {
    const out = await io.model(buildPrompt({ week, card, losses, lastWeek }));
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
    if (!byWeek.has(w)) byWeek.set(w, weekValues(io.records, w, { now, gh: github.byWeek, workSource: io.workSource }));
    return byWeek.get(w);
  };
  const changeSection = changeLog.changeReport(changes, {
    weeks, now, breaks, trendOf, figureOf: (id) => FIGURE.get(id),
    weekData: (w) => ({ values: weekData(w).watched, samples: weekData(w).samples }),
    comparableTo: (id, base, w) => { const m = FIGURE.get(id); return !m.opsKey || sameRecording(weekData(w), weekData(base), m.opsKey); },
  });

  return {
    version: 1, week, to: addDays(week, 6), generatedAt: new Date(now).toISOString(), partial: weekEndAt(week, now) >= now,
    card, losses, judgement: judged ? judged.judgement : null, modelError, proposals, lastWeek, preview, changes: changeSection,
    landed: landedSince(io.records, week, { now, workSource: io.workSource }),
    context: current.context,
    sources: { machines: current.how.logsFrom, logsMissing: current.how.logsMissing, opsFrom: current.how.opsFrom, githubErrors: github.errors },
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
  data.attempts = (before && !before.partial ? before.attempts || 1 : 0) + 1;
  writeRetro(dir, data);
  return data;
}

/** Should the saved [data] (or none) be built now? Yes when there is none, when it was saved while the week
 *  still ran, and, a few times an hour apart, when the model or GitHub failed it. */
function needsBuild(data, now) {
  if (!data || data.partial) return true;
  const failed = (data.modelError && data.modelError !== 'not asked') || data.sources.githubErrors.length > 0;
  return Boolean(failed) && (data.attempts || 1) < MAX_ATTEMPTS && now - Date.parse(data.generatedAt) >= RETRY_AFTER_MS;
}

// --- the page -------------------------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const missing = (source) => (source === 'github' ? 'not available' : 'not recorded');
const value = (v, unit, source) => (v === null || v === undefined ? `<span class="dim">${missing(source)}</span>` : `${esc(v)}${unit ? `&nbsp;${esc(unit)}` : ''}`);
const TREND = { better: ['good', 'better'], worse: ['bad', 'worse'], same: ['dim', 'same'] };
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
  return `<h2>Did last week's changes move their numbers?</h2><ul>${d.lastWeek.map((p) => `<li>${esc(p.change)}<br><span class="dim">${esc(p.label)}:</span> ${value(p.valueThen, p.unit)} then, ${value(p.valueNow, p.unit)} now - ${p.redefined ? redefinedNote(p.redefined) : trend(p.moved)}</li>`).join('')}</ul>`;
}

const redefinedNote = (on) => `<span class="dim">definition changed ${esc(on)}, not compared</span>`;

/** One figure of a recorded change: before, and in each whole week since. */
function changeFigureHtml(f) {
  const before = f.base === null ? '<span class="dim">no value before</span>' : `${value(f.base, f.unit)} before${f.baseWeek ? ` <span class="dim">(week of ${esc(f.baseWeek)})</span>` : ''}`;
  const week = (w) => `week of ${esc(w.week)}: ${value(w.value, f.unit)}${w.n === null ? '' : ` <span class="dim">(${esc(w.n)} ${esc(w.of)})</span>`}${w.trend ? ` ${trend(w.trend)}` : ''}${w.note ? ` <span class="dim">${esc(w.note)}, not compared</span>` : ''}`;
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

function cardHtml(d) {
  return `<h2>Scorecard</h2>${AREAS.map(([area, title]) => `<h3>${title}</h3>${table(['', 'This week', `Average of up to ${WEEKS_BEFORE} earlier`, 'Change'],
    d.card.filter((m) => m.area === area).map((m) => [esc(m.label), value(m.value, m.unit, m.source),
      m.redefined && m.mean === null ? '<span class="dim">not comparable</span>' : value(m.mean, m.unit, m.source),
      m.redefined ? `${m.trend ? `${trend(m.trend)} ` : ''}<span class="dim">definition changed ${esc(m.redefined)}</span>` : trend(m.trend)]))}`).join('')}`;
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

/** The page for a saved retrospective. [weeks] are the others to link to. EVERY string is escaped. */
function renderHtml(d, weeks = []) {
  const src = d.sources;
  const foot = [
    `Machines with logs: ${esc(src.machines.join(', ') || 'none')}.`,
    src.logsMissing.length ? `No log records from ${esc(src.logsMissing.join(', '))}.` : '',
    `Operations recorded by: ${esc(src.opsFrom.join(', ') || 'no machine for this week')}.`,
    src.githubErrors.length ? `GitHub: ${esc(src.githubErrors.join('; '))}.` : '',
    'Units are an estimate of weighted model cost, in millions.',
  ].filter(Boolean).join(' ');
  const nav = weeks.filter((w) => w !== d.week).slice(0, 12).map((w) => `<a href="/usage/retro/${esc(w)}">${esc(w)}</a>`).join(' ');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + `<title>Week of ${esc(d.week)}</title><style>${STYLE}</style></head><body>`
    + `<h1>Week of ${esc(d.week)} to ${esc(d.to)}${d.partial ? ' (not over yet)' : ''}</h1>`
    + `<p>${d.judgement ? esc(d.judgement) : '<span class="dim">No judgement this week.</span>'}</p>`
    + lossesHtml(d) + lastWeekHtml(d) + changesHtml(d) + cardHtml(d) + landedHtml(d) + contextHtml(d) + previewHtml(d)
    + `<p class="dim">${foot} Built ${esc(d.generatedAt.slice(0, 16).replace('T', ' '))}Z.</p>`
    + (nav ? `<p>Other weeks: ${nav}</p>` : '')
    + '</body></html>';
}

module.exports = {
  WEEKS_BEFORE, DEFAULT_MODEL, AREAS, METRICS, WATCHED, CANDIDATES,
  isWeek, addDays, dueWeek, weekEndAt, weekValues, scorecard, trendOf, lossCandidates, checkProposals,
  buildPrompt, parseJudgement, createModel, createGh, collectGithub, staleItems, checkStale, freshestLimit, projectLimit,
  buildRetro, runRetro, needsBuild, comparable, readRetro, writeRetro, listWeeks, renderHtml,
};
