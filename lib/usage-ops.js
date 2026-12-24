'use strict';
// --- Operations recorders (#612) -----------------------------------------------
//
// The jsonl logs behind the weekly retrospective. Five nobody kept before Dec 2026, recorded so the weekly retrospective can
// report them (each week not recorded is lost for good):
//   test-runs.jsonl  - one line per Playwright run (scripts/playwright-run-log.js)
//   lease-log.jsonl  - one line per lease that ended, written by the lease AUTHORITY only
//   delivery.jsonl   - input the server could not deliver or confirm
//   health.jsonl     - a start line per server start, then an hourly sample of this machine
//   reviews.jsonl    - one line per recorded code review (scripts/review-log.js): a person's or agent's final
//                      review (`review`), or one run of an automated reviewer (`review-run`, #631)
//   changes.jsonl    - one line per event of a recorded change (#638, scripts/change-log.js)
// This module owns WHAT a line holds; lib/usage-log.js appendRecord owns how it is written
// (best effort, never throws, bounded). Only server.js, the week rollup and the scripts require it,
// so a change here deploys by hot reload.
//
// WHAT IS RECORDED: counts, names (resources, spec files, test titles, versions), ids and
// times. NEVER prompt text, answer text, a path or a token. This repo is public.

const path = require('path');
const { execFileSync } = require('child_process');
const { unitsOf } = require('./usage-weights');
const { parseModel } = require('./model-flag');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const iso = (ms) => new Date(ms).toISOString();
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v) => (Number.isInteger(v) ? v : null);
const gb1 = (bytes) => (num(bytes) === null ? null : Math.round((bytes / GB) * 10) / 10);
const mb = (bytes) => (num(bytes) === null ? null : Math.round(bytes / MB));
const cut = (s, n) => (typeof s === 'string' ? s.slice(0, n) : null);

const HEALTH_EVERY_MS = 60 * 60e3;
const HEALTH_FIRST_MS = 2 * 60e3;

/// The PRODUCTION checkout's logs dir for a script running in [fromDir], which may be a
/// worktree: suites and reviews run in worktrees that are deleted afterwards, and their
/// records must outlive them. Falls back to [fromDir]/logs when git cannot answer.
function mainLogsDir(fromDir) {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: fromDir, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (common && path.basename(common) === '.git') return path.join(path.dirname(common), 'logs');
  } catch { /* not a git checkout, or no git */ }
  return path.join(fromDir, 'logs');
}

/// The repo name of the checkout at [cwd] (a worktree answers its repo's), or null.
function repoName(cwd) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const top = git(['rev-parse', '--show-toplevel']);
    // A worktree folder (wt-612) is not the repo's name: ask for the common dir's parent.
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    return path.basename(common) === '.git' ? path.basename(path.dirname(common)) : path.basename(top);
  } catch { return null; }
}

// --- test runs ---------------------------------------------------------------

const FAILING_KEEP = 20;
const SLOWEST_KEEP = 10;
// Over the suite's longest full title (253, 2026-12-25): two titles cut to the same text would read as one test.
const TITLE_KEEP = 300;

/// One run's line. [tests] is every test the run collected: `{file, line, title, outcome, ms}`
/// with Playwright's outcome (expected | unexpected | flaky | skipped) and [ms] the time of all
/// its attempts. [status] is the run's own (passed | failed | timedout | interrupted). `known` on a test says it
/// is on this machine's known-red list (#806); [knownRed] false = the list could not be read, so nothing is marked.
/// [errors] counts errors outside any test (a teardown, a worker crash).
function testRunRecord({ machine, branch, commit, ci, status, startedAt, durationMs, tests, knownRed = true, errors = 0 }, now) {
  const list = Array.isArray(tests) ? tests : [];
  const counts = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  const perFile = new Map();
  const failing = [];
  const newFailing = [];
  let failedKnown = 0;
  for (const t of list) {
    if (Object.prototype.hasOwnProperty.call(counts, t.outcome)) counts[t.outcome] += 1;
    const file = cut(t.file, 120) || '?';
    perFile.set(file, (perFile.get(file) || 0) + (num(t.ms) || 0));
    if (t.outcome !== 'unexpected') continue;
    const entry = `${file}:${int(t.line) || 0} ${cut(t.title, TITLE_KEEP) || ''}`.trim();
    if (failing.length < FAILING_KEEP) failing.push(entry);
    if (t.known) failedKnown += 1;
    else if (newFailing.length < FAILING_KEEP) newFailing.push(entry);
  }
  const slowest = [...perFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, SLOWEST_KEEP)
    .map(([file, ms]) => ({ file, ms: Math.round(ms) }));
  return {
    t: iso(now), event: 'test-run', machine: cut(machine, 64), branch: cut(branch, 120), commit: cut(commit, 12),
    ci: !!ci, status: cut(status, 16), startedAt: num(startedAt) === null ? null : iso(startedAt),
    durationMs: num(durationMs) === null ? null : Math.round(durationMs),
    files: perFile.size, tests: list.length,
    passed: counts.expected, failed: counts.unexpected, flaky: counts.flaky, skipped: counts.skipped,
    failing, slowest,
    ...(knownRed ? { failedKnown, newFailing } : {}),
    ...(errors > 0 ? { errors: int(errors) } : {}),
  };
}

/// Is this red run red for something NEW (#806)? False for a passed run and for one whose every failure is known
/// red; null when the line does not say (an older version wrote it, or the list was unreadable). A run that died
/// with no failing test (a timeout, an interrupt) or with an error outside any test is new: no known spec explains it.
function isNewRed(r) {
  if (r.status === 'passed') return false;
  if (r.errors > 0) return true;
  if (!Number.isFinite(r.failedKnown)) return null;
  return !(r.status === 'failed' && r.failed > 0 && r.failedKnown === r.failed);
}

// --- leases ------------------------------------------------------------------

/// The leases that ended between two lease tables: every `released` entry of [next] whose id
/// [prev] did not hold (lib/leases.js `remember` unshifts one per lease that leaves the table).
/// waitMs = asked until granted (or until it left the queue unserved); holdMs = granted until it ended.
function leaseEndRecords(prev, next) {
  const before = new Set(((prev && prev.released) || []).map((r) => r.id));
  const out = [];
  for (const r of (next && next.released) || []) {
    if (before.has(r.id) || !num(r.at)) continue;
    const asked = num(r.requestedAt);
    const granted = num(r.grantedAt);
    out.push({
      t: iso(r.at), event: 'lease-ended', resource: cut(r.resource, 120),
      server: cut(r.holder && r.holder.server, 64), role: cut(r.role, 32), why: cut(r.why, 32),
      granted: granted !== null,
      waitMs: asked === null ? null : Math.max(0, (granted !== null ? granted : r.at) - asked),
      holdMs: granted === null ? null : Math.max(0, r.at - granted),
    });
  }
  return out.reverse(); // oldest first, as they happened
}

// --- delivery ----------------------------------------------------------------

const DELIVERY_EVENTS = new Set(['submit-unconfirmed', 'input-dropped', 'prompt-refused']);

/// One line for input the server could not deliver or confirm. [event]:
///   submit-unconfirmed - the worker saw no hook after a CR (#179)
///   input-dropped      - input refused or lost: reason over-cap | buffer-full | peer-unreachable (#193/#209).
///                        bytes is the wire's own figure (UTF-16 units for over-cap). peer-unreachable
///                        is the WHOLE outage's loss, so it includes the buffer-full write before it.
///   prompt-refused     - a prompt the server itself typed was not written: reason draft | worker-down (#479/#443)
function deliveryRecord(event, { id, reason, bytes, writes } = {}, now) {
  if (!DELIVERY_EVENTS.has(event)) return null;
  // An id is a session id; anything else (the cluster proxy's id comes from a URL) is not kept.
  const rec = { t: iso(now), event, id: typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null };
  if (reason) rec.reason = cut(reason, 32);
  if (int(bytes) !== null) rec.bytes = bytes;
  if (int(writes) !== null) rec.writes = writes;
  return rec;
}

// --- health ------------------------------------------------------------------

/// Counts console.error calls from now on (each is one line of error.log). take() answers
/// the count since the last take(). Wraps [con] once; the original still prints.
function errorCounter(con) {
  let n = 0;
  if (!con.__wtErrorCounted) {
    const orig = con.error.bind(con);
    con.error = (...args) => { n += 1; return orig(...args); };
    con.__wtErrorCounted = true;
  }
  return { take() { const v = n; n = 0; return v; } };
}

/// The numbers of monitor.js's status file (monitor-status.json), nothing else; null fields
/// when it is absent (a server run without the monitor, as under the test suite).
function monitorNumbers(status) {
  const part = (p) => (p && typeof p === 'object'
    ? { pid: int(p.pid), startedAt: cut(p.startedAt, 40), restarts: int(p.restarts), crashes: int(p.totalCrashes) }
    : null);
  if (!status || typeof status !== 'object') return null;
  return { startedAt: cut(status.monitorStartedAt, 40), worker: part(status.worker), web: part(status.web) };
}

function healthStartRecord({ machine, version, commit, pid, node }, now) {
  return { t: iso(now), event: 'start', machine: cut(machine, 64), version: cut(version, 32), commit: cut(commit, 12), pid: int(pid), node: cut(node, 16) };
}

/// One hourly sample. [profile] is lib/machine-profile.js shapeProfile's answer (its owner
/// reads memory, commit and disks); [proc] is process.memoryUsage(); [errors] the count of
/// error lines since the last sample; [monitor] monitorNumbers().
function healthSampleRecord({ machine, version, uptimeSec, proc, profile, errors, monitor, workerPid }, now) {
  const p = profile || {};
  const mem = (p.memory) || {};
  const commit = p.commit || null;
  return {
    t: iso(now), event: 'sample', machine: cut(machine, 64), version: cut(version, 32),
    uptimeSec: int(Math.round(uptimeSec)), hostUptimeSec: int(p.uptimeSec), workerPid: int(workerPid),
    rssMb: mb(proc && proc.rss), heapMb: mb(proc && proc.heapUsed),
    memFreeGb: gb1(mem.availBytes), memTotalGb: gb1(mem.totalBytes),
    commitFreeGb: commit ? gb1(commit.availBytes) : null,
    disks: Array.isArray(p.disks) ? p.disks.map((d) => ({ root: cut(d.root, 8), freeGb: gb1(d.freeBytes), totalGb: gb1(d.totalBytes) })) : null,
    cpuPct: num(p.cpu && p.cpu.pct), sessions: int(p.sessions && p.sessions.count), errors: int(errors), monitor: monitor || null,
  };
}

// --- reviews -----------------------------------------------------------------

const REF_RE = /^(?:[\w.-]+\/[\w.-]+)?#\d{1,7}$|^ado:\d{1,9}$/;
const WORD_RE = /^[\w.-]{1,40}$/;
const COUNT_MAX = 999;
const RUN_MAX = 9999;
const PR_MAX = 9999999;
const OUTCOME_RE = /^[A-Za-z-]{1,24}$/;
const DIFF_RE = /^[0-9a-f]{6,64}$/;
const RUN_ONLY = Object.freeze(['diff', 'passes', 'chunks', 'tokens']);
const given = (v) => v !== undefined && v !== null && v !== '';

/// A whole number from 0 to [max], null when absent, undefined when it is neither.
function whole(v, max) {
  if (!given(v)) return null;
  const x = Number(v);
  return Number.isInteger(x) && x >= 0 && x <= max ? x : undefined;
}

/// One run of an automated reviewer (#631), or {error}: [outcome] its own word (READY, FIX, ...), [diff] the hash
/// of what it read, [must] the blocking findings, [passes]/[chunks] the model calls it made, [tokens]
/// `in,out,cacheRead,cacheWrite,cacheWrite1h` of those calls. [ref] may be `none`: a branch with no work item.
/// `units` is null when no token count was given - unknown, never zero.
function reviewRunRecord(a, now) {
  const ref = !given(a.ref) || a.ref === 'none' ? null : String(a.ref);
  if (ref !== null && !REF_RE.test(ref)) return { error: '--ref must be #N, owner/repo#N, ado:N or none' };
  if (!WORD_RE.test(String(a.reviewer || ''))) return { error: '--reviewer must be one word (pre-pr, pr-review)' };
  if (given(a.repo) && !WORD_RE.test(String(a.repo))) return { error: '--repo must be one word' };
  if (!OUTCOME_RE.test(String(a.outcome))) return { error: '--outcome must be one word' };
  if (given(a.diff) && !DIFF_RE.test(String(a.diff))) return { error: '--diff must be a hex hash' };
  if (['should', 'fixed', 'round'].some((k) => given(a[k]))) return { error: '--should, --fixed and --round are not part of a run record' };
  const n = {};
  for (const [k, max] of [['pr', PR_MAX], ['must', RUN_MAX], ['nit', RUN_MAX], ['passes', RUN_MAX], ['chunks', RUN_MAX]]) {
    n[k] = whole(a[k], max);
    if (n[k] === undefined) return { error: `--${k} must be a whole number` };
  }
  let units = null;
  if (given(a.tokens)) {
    const t = String(a.tokens).split(',').map((x) => whole(x, 1e12));
    if (t.length !== 5 || t.some((x) => x === null || x === undefined)) return { error: '--tokens must be in,out,cacheRead,cacheWrite,cacheWrite1h' };
    units = Math.round(unitsOf({ in: t[0], out: t[1], cr: t[2], cw: t[3], cw1h: t[4] }));
  }
  return {
    t: iso(now), event: 'review-run', ref, pr: n.pr, repo: a.repo || null, reviewer: String(a.reviewer),
    outcome: String(a.outcome), diff: given(a.diff) ? String(a.diff) : null,
    must: n.must || 0, nit: n.nit || 0, passes: n.passes, chunks: n.chunks, units,
  };
}

/// One review's line, or {error}. [ref] the work item (#612, owner/repo#12, ado:123); [pr]
/// the PR number when there is one; [reviewer] the model or tool (opus, sonnet, pre-pr);
/// [must]/[should]/[nit] findings by severity; [fixed] how many of them were fixed.
/// With [outcome] it is a run of an automated reviewer instead (reviewRunRecord above).
function reviewRecord(args, now) {
  if (given(args.outcome)) return reviewRunRecord(args, now);
  const stray = RUN_ONLY.find((k) => given(args[k]));
  if (stray) return { error: `--${stray} needs --outcome (a run record)` };
  const { ref, pr, repo, reviewer, round, must, should, nit, fixed } = args;
  if (!REF_RE.test(String(ref || ''))) return { error: '--ref must be #N, owner/repo#N or ado:N' };
  if (!WORD_RE.test(String(reviewer || ''))) return { error: '--reviewer must be one word (opus, sonnet, pre-pr)' };
  if (repo !== undefined && repo !== null && !WORD_RE.test(String(repo))) return { error: '--repo must be one word' };
  const n = {};
  for (const [k, v] of Object.entries({ must, should, nit, fixed, pr, round })) {
    if (v === undefined || v === null || v === '') { n[k] = (k === 'pr' || k === 'round') ? null : 0; continue; }
    const x = Number(v);
    if (!Number.isInteger(x) || x < 0 || x > (k === 'pr' ? PR_MAX : COUNT_MAX)) return { error: `--${k} must be a whole number` };
    n[k] = x;
  }
  const findings = n.must + n.should + n.nit;
  if (n.fixed > findings) return { error: '--fixed cannot exceed the findings' };
  return {
    t: iso(now), event: 'review', ref: String(ref), pr: n.pr, repo: repo || null, reviewer: String(reviewer),
    round: n.round, must: n.must, should: n.should, nit: n.nit, findings, fixed: n.fixed,
    verdict: n.must + n.should > 0 ? 'issues' : 'clean',
  };
}

// --- what a landed fix took (#632) -------------------------------------------
// Two things only the one who did them knows, so they are recorded by hand (scripts/fix-log.js):
//   takeover  - an attempt at an item was thrown away and another model took it over
//   caused-by - this item fixes something an earlier item's change broke
// Item keys, a web-terminal session id and model names only: never a title or a reason.

const FIX_KINDS = Object.freeze(['takeover', 'caused-by']);
const FIX_KEY_RE = /^(?:ado:[1-9]\d{0,9}|[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}#[1-9]\d{0,9})$/;
const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// [ref] and [by] are full item keys (`owner/repo#12`, `ado:12`), as the work-item log writes them.
function fixEventRecord({ kind, ref, by, session, from, to }, now) {
  if (!FIX_KINDS.includes(kind)) return { error: `kind must be one of ${FIX_KINDS.join(', ')}` };
  const key = (v) => typeof v === 'string' && FIX_KEY_RE.test(v);
  if (!key(ref)) return { error: '--ref must be owner/repo#N or ado:N' };
  const rec = { t: iso(now), event: 'fix', kind, ref };
  if (kind === 'caused-by') {
    if (!key(by)) return { error: '--by must be owner/repo#N or ado:N' };
    if (by === ref) return { error: 'an item cannot cause itself' };
    return { ...rec, by };
  }
  if (!SESSION_RE.test(String(session || ''))) return { error: '--session must be the id of the attempt that was thrown away' };
  for (const [k, v] of Object.entries({ from, to })) {
    if (v !== undefined && v !== null && !parseModel(v).model) return { error: `--${k} must be a model name (opus-5-5, sonnet-5-5)` };
  }
  return { ...rec, session: String(session).toLowerCase(), ...(from ? { from: String(from) } : {}), ...(to ? { to: String(to) } : {}) };
}

// --- changes (#638) ------------------------------------------------------------

const CHANGE_KINDS = Object.freeze(['behaviour', 'definition']);
const VERDICTS = Object.freeze(['worked', 'no-effect', 'worse', 'cannot-tell']);
const CHANGE_EVENTS = Object.freeze({ add: 'change', live: 'change-live', revert: 'change-reverted', review: 'change-review' });
const MAX_FIGURES = 8;
const MAX_TITLE = 120;
const MAX_LABEL = 60;
const MAX_REF = 80;
/// The events one machine's week record carries (lib/usage-week.js): a record over the ledger's
/// size limit is dropped whole, so this bounds it.
const MAX_WEEK_CHANGES = 30;
const FIGURE_ID_RE = /^[a-z][a-z0-9_]{1,39}$/;
const DATE_RE = /^\d{4}-\d\d-\d\d$/;

// A title or a figure's name is words: never a path, an address or a credential (this repo is public).
const UNSAFE_TEXT = Object.freeze([
  [/[\x00-\x1f\x7f]/, 'a control character or a line break'],
  [/\\|\b[A-Za-z]:\/|(?:^|[\s"'(=])~?\/[\w.-]+\//, 'a file path'],
  [/:\/\/|[\w.+-]+@[\w-]+\.\w/, 'an address'],
  [/gh[pousr]_|github_pat_|sk-ant-|xox[baprs]-|PRIVATE KEY|[A-Za-z0-9+_=]{32,}/, 'what looks like a credential'],
]);

/// Why [s] may not be stored, or null.
function textProblem(s, max) {
  if (typeof s !== 'string' || !s.trim()) return 'is empty';
  if (s.length > max) return `is over ${max} characters`;
  const hit = UNSAFE_TEXT.find(([re]) => re.test(s));
  return hit ? `holds ${hit[1]}` : null;
}

/// A change's figures: `{id}` is one the report computes, `{label}` one it does not; `base` its
/// number (the value before, or at a review the value measured).
function figuresOf(list) {
  if (list === undefined || list === null) return { figures: [] };
  if (!Array.isArray(list) || list.length > MAX_FIGURES) return { error: `at most ${MAX_FIGURES} figures` };
  const figures = [];
  for (const f of list) {
    const o = {};
    if (f && f.id !== undefined) {
      if (!FIGURE_ID_RE.test(String(f.id))) return { error: 'a figure id is lower case letters, digits and _' };
      o.id = String(f.id);
    } else {
      const bad = textProblem(f && f.label, MAX_LABEL);
      if (bad) return { error: `a figure's name ${bad}` };
      o.label = f.label.trim();
    }
    if (f.base !== undefined && f.base !== null && f.base !== '') {
      const x = Number(f.base);
      if (!Number.isFinite(x)) return { error: `the value of ${o.id || o.label} is not a number` };
      o.base = x;
    }
    figures.push(o);
  }
  return { figures };
}

const isDate = (s) => typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`))
  && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;

/// One line of changes.jsonl, or {error}. [action] add | live | revert | review. The scripts write
/// through it and every reader reads through it ([readChange]): a line from a peer is not trusted.
function changeRecord(action, f, now) {
  if (!Object.prototype.hasOwnProperty.call(CHANGE_EVENTS, action)) return { error: 'the action must be add, live, revert or review' };
  if (!REF_RE.test(String(f.ref || ''))) return { error: '--ref must be #N, owner/repo#N or ado:N' };
  if (String(f.ref).length > MAX_REF) return { error: `--ref is over ${MAX_REF} characters` };
  const rec = { t: iso(now), event: CHANGE_EVENTS[action], ref: String(f.ref) };
  for (const k of ['repo', 'part']) {
    if (f[k] === undefined || f[k] === null || f[k] === '') continue;
    if (!WORD_RE.test(String(f[k]))) return { error: `--${k} must be one word` };
    rec[k] = String(f[k]);
  }
  if (f.pr !== undefined && f.pr !== null && f.pr !== '') {
    const pr = Number(f.pr);
    if (!Number.isInteger(pr) || pr < 1 || pr > 9999999) return { error: '--pr must be a whole number' };
    rec.pr = pr;
  }
  if (f.machines !== undefined && f.machines !== null && f.machines !== '') {
    const list = Array.isArray(f.machines) ? f.machines : String(f.machines).split(',');
    const machines = list.map((m) => String(m).trim()).filter(Boolean);
    if (machines.length > 12 || machines.some((m) => !WORD_RE.test(m))) return { error: '--machines is a comma list of machine names, or all' };
    if (machines.length) rec.machines = machines;
  }
  const got = figuresOf(f.figures);
  if (got.error) return got;
  if (action === 'add') {
    if (!CHANGE_KINDS.includes(f.kind)) return { error: '--kind must be behaviour or definition' };
    const bad = textProblem(f.title, MAX_TITLE);
    if (bad) return { error: `--title ${bad}` };
    rec.kind = f.kind;
    rec.title = f.title.trim();
    rec.figures = got.figures;
    if (f.expect !== undefined && f.expect !== null) {
      if (f.expect !== 'up' && f.expect !== 'down') return { error: '--expect must be up or down' };
      rec.expect = f.expect;
    }
    for (const [key, name] of [['baselineWeek', '--baseline-week'], ['reviewAfter', '--review-after']]) {
      if (f[key] === undefined || f[key] === null) continue;
      if (!isDate(f[key])) return { error: `${name} must be a date as YYYY-MM-DD` };
      rec[key] = f[key];
    }
    if (rec.baselineWeek && new Date(`${rec.baselineWeek}T12:00:00Z`).getUTCDay() !== 1) return { error: '--baseline-week must be a Monday' };
  } else if (action === 'review') {
    if (!VERDICTS.includes(f.verdict)) return { error: `--verdict must be ${VERDICTS.join(', ')}` };
    rec.verdict = f.verdict;
    rec.figures = got.figures;
  } else {
    const at = f.at === undefined || f.at === null ? now : Date.parse(f.at);
    if (!Number.isFinite(at)) return { error: '--at must be a time, as 2026-12-08T14:30:00Z' };
    rec.at = iso(at);
  }
  return rec;
}

/// A stored line as [changeRecord] would write it now, or null when it is not one.
function readChange(line) {
  if (!line || typeof line !== 'object') return null;
  const action = Object.keys(CHANGE_EVENTS).find((a) => CHANGE_EVENTS[a] === line.event);
  const t = Date.parse(line.t);
  if (!action || !Number.isFinite(t)) return null;
  const rec = changeRecord(action, line, t);
  return rec.error ? null : rec;
}

module.exports = {
  FIX_KINDS, fixEventRecord,
  HEALTH_EVERY_MS, HEALTH_FIRST_MS, FAILING_KEEP, SLOWEST_KEEP,
  CHANGE_KINDS, VERDICTS, MAX_FIGURES, MAX_WEEK_CHANGES, repoName, changeRecord, readChange, textProblem,
  mainLogsDir, testRunRecord, isNewRed, TITLE_KEEP, leaseEndRecords, deliveryRecord,
  errorCounter, monitorNumbers, healthStartRecord, healthSampleRecord, reviewRecord,
};
