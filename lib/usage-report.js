'use strict';
// --- The fleet usage report (#529) --------------------------------------------------------
//
// ONE pure function over the folded ledger records (lib/usage-store.js `records()`), used by
// GET /api/usage/report and scripts/usage-report.js, so the two can never disagree.
//
// Windows. `days` counts LOCAL calendar days ending today (7 = today and the six before it). A session's
// units are taken day by day from its `byDay`, so a session that straddles the window's edge counts
// exactly the part inside. Every other figure of a session (tokens, models, wake-ups, time, prompts)
// is the session's whole life scaled by that same share: exact for a session inside the window, an
// approximation at the edges. `basis` says how each figure was measured.

const { WEIGHTS, unitsOf } = require('./usage-weights');
const { localDay, CALL_BANDS } = require('./usage-session');
const { createScoper } = require('./usage-classify');
const { isFixed, isEscalated } = require('./usage-bh');
const { buildQuality, complexityBandOf, MIN_N } = require('./usage-quality');
const { buildHowIWork, renderHowIWork } = require('./usage-how');
const { createWakeTally, renderWake } = require('./usage-wake');
const { buildLanded, renderLanded } = require('./usage-landed');
const { createEffortReport, workersEffort, renderEffort, NOTE: EFFORT_NOTE } = require('./usage-effort');
const { sessionPrice, SOURCE: PRICE_SOURCE } = require('./model-prices');
const { managerTest, ownUnits } = require('./usage-management');

/** Classes a script or another agent started to do a task, where the model was a choice (#634). Review
 *  sessions are their own figure (the gate reviewer is meant to be Opus), and a hand-off successor is the
 *  same work carried on, so neither is here - except a child's successor, which is still a child's. */
const ROUTINE_CLASSES = Object.freeze(['headless', 'child']);
const isSuccessor = (r) => Array.isArray(r.replaces) && r.replaces.length > 0;
// a successor web-terminal started is classed wt-automation by its first prompt, any other one handoff
const isRoutine = (r) => ROUTINE_CLASSES.includes(r.cls)
  || (Boolean(r.parentWt) && isSuccessor(r) && (r.cls === 'handoff' || r.cls === 'wt-automation'));
/** Is this record an automated check or watcher, and nobody's work? A web-terminal prompt that opens a session
 *  which replaced another is a hand-off successor: work. Disjoint from isRoutine. */
const isAutomation = (r) => r.cls === 'pipeline-check' || (r.cls === 'wt-automation' && !isSuccessor(r));
/** Is this record the bug hunter's (a worker or its orchestrator)? */
const isBugHunter = (r) => r.cls === 'bh-worker' || r.cls === 'bh-orchestrator';
// #675 - where the window's units went, as DISJOINT groups: the first predicate a session meets decides, so the groups
// add up to the window's units. The predicates are this file's own (isRoutine, isAutomation, isSuccessor), never a
// second definition. `part` is the share of a group that ran as something narrower: the bug hunter's orchestrator, and
// what a session you drive ran after a hand-off (it replaced another session).
const WHERE_GROUPS = Object.freeze([
  { id: 'bug-hunter', label: 'the bug hunter', is: isBugHunter, part: { id: 'orchestrator', label: 'was the orchestrator', is: (r) => r.cls === 'bh-orchestrator' } },
  { id: 'review', label: 'pull request reviews', is: (r) => r.cls === 'pr-review', part: null },
  { id: 'automation', label: 'automated checks and watchers', is: isAutomation, part: null },
  { id: 'routine', label: 'work handed to child and scripted sessions', is: isRoutine, part: null },
  { id: 'cloud', label: 'cloud sessions', is: (r) => r.cls === 'cloud', part: null }, // #997: which of them you drove is not known
  { id: 'driven', label: 'sessions you drive', is: () => true, part: { id: 'after-hand-off', label: 'ran after a hand-off', is: isSuccessor } },
]);
const WHERE_PROJECTS = 3;
const SIZE_STEPS = Object.freeze([200e3, 300e3]); // a session whose peak context passed these
const NO_PROJECT = '(none)';
const TOP_PROJECTS = 10;
const TOP_FAMILY_ROWS = 8; // the projects a family prints under it in the text report
const WHERE_FAMILIES = 3;
const TOP_LIST = 8;
const REJECT_RE = /^(reject|fix|fail|unclear|no-answer)$/i;

const R1 = (x) => Math.round(x * 10) / 10;
const M = (x) => R1(x / 1e6);
const sum = (a) => a.reduce((n, x) => n + x, 0);

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** The first and last local day of a window of [days] ending at [now]. */
function windowDays(now, days) {
  const to = localDay(now);
  const d = new Date(now);
  d.setDate(d.getDate() - (days - 1));
  return { from: localDay(d.getTime()), to };
}

const bump = (o, k, v) => { o[k] = (o[k] || 0) + v; };
const addTok = (a, b, f) => { for (const k of ['in', 'out', 'cr', 'cw', 'cw1h']) a[k] += (b[k] || 0) * f; };
const rank = (o, f) => Object.entries(o).map(([k, v]) => f(k, v)).sort((a, b) => b.units - a.units);

/** @param {object[]} records   the store's folded records
 *  @param {{now?: number, days?: number, scope?: 'work'|'private'|'all', machine?: string, workSource?: string|null}} o */
/** A session keeps growing after a machine is renamed: its new record lives under the new origin while the old
 *  one still exists. A Claude session is ONE session, so the newest record of each session id counts. Of a cloud session
 *  two servers may each hold the part their own reads saw (#997): the fuller record counts, whichever is newer. */
const fuller = (a, b) => (a.cls === 'cloud' && b.cls === 'cloud' ? (a.units || 0) - (b.units || 0) : 0);
function oneRecordPerSession(records) {
  const best = new Map();
  for (const r of records) {
    if (r.type !== 'session' || !r.sid) continue;
    const cur = best.get(r.sid);
    const more = cur ? fuller(r, cur) : 1;
    if (more > 0 || (more === 0 && (r.at > cur.at || (r.at === cur.at && r.origin > cur.origin)))) best.set(r.sid, r);
  }
  return records.filter((r) => r.type !== 'session' || !r.sid || best.get(r.sid) === r);
}

function buildReport(allRecords, { now = Date.now(), days = 7, scope = 'all', machine = null, workSource = null } = {}) {
  const records = oneRecordPerSession(allRecords);
  const win = windowDays(now, days);
  const scoper = createScoper({ records, workSource });
  const want = machine ? String(machine).toLowerCase() : null;
  const inScope = (project) => scope === 'all' || scoper.scopeOf(project) === scope;

  const t = { units: 0, sessions: 0, tok: { in: 0, out: 0, cr: 0, cw: 0, cw1h: 0 }, subUnits: 0, human: 0, auto: 0, compactions: 0, compactedSessions: 0, peakCtx: 0 };
  const byMachine = {};
  const byScope = { work: { units: 0, sessions: 0 }, private: { units: 0, sessions: 0 } };
  const byClass = {};
  const byProject = {};
  const byModel = Object.create(null); // a model's name is a key, whatever it is called
  const wake = { n: 0, units: 0, autoN: 0, autoUnits: 0 };
  const wakeBy = createWakeTally(); // #680: the same wake-ups by cause, worth it, idle time
  const time = { activeMs: 0, idleMs: 0, waitYouMs: 0, waits: 0, waitsMin: [] };
  const routine = { units: 0, opus: 0, sessions: 0 };
  const automation = { units: 0, sessions: 0 };
  const management = { units: 0, sessions: 0 }; // #1021 - an estimate (lib/usage-management.js)
  const isManager = managerTest(records); // over every record, before the machine and scope filters
  const remote = { units: 0, sessions: 0, questions: 0, peakCtx: 0, byDay: Object.create(null), models: Object.create(null), toolOut: Object.create(null) }; // Remote Control (the Duet bridge); a tool's name is a key, whatever it is called
  const effort = createEffortReport(); // #998
  const cloud = { units: 0, sessions: 0, partial: 0, agents: 0, byDay: Object.create(null), models: Object.create(null), projects: Object.create(null) }; // #997
  let opusUnits = 0;
  const sessionRows = [];
  const qualityRows = [];
  const context = createContextTally(); // #630
  const where = createWhereTally(scoper.familyOf); // #675, #679
  const successors = new Map(); // wt id -> how many sessions replaced it (it was handed off)
  for (const r of records) if (r.type === 'session' && Array.isArray(r.replaces)) for (const id of r.replaces) successors.set(String(id).toLowerCase(), (successors.get(String(id).toLowerCase()) || 0) + 1);

  for (const r of records) {
    if (r.type !== 'session') continue;
    if (want && String(r.origin).toLowerCase() !== want) continue;
    if (!inScope(r.project)) continue;
    let inUnits = 0;
    for (const [day, u] of Object.entries(r.byDay || {})) if (day >= win.from && day <= win.to) inUnits += u;
    if (inUnits <= 0) continue;
    const f = r.units > 0 ? Math.min(1, inUnits / r.units) : 1;
    t.units += inUnits; t.sessions++;
    addTok(t.tok, r.tok || {}, f);
    t.subUnits += ((r.sub && r.sub.units) || 0) * f;
    t.human += ((r.prompts && r.prompts.human) || 0) * f; t.auto += ((r.prompts && r.prompts.auto) || 0) * f;
    t.compactions += (r.compactions || 0) * f; if (r.compactions) t.compactedSessions++;
    t.peakCtx = Math.max(t.peakCtx, r.peakCtx || 0);
    context.add(r, inUnits, f);
    where.add(r, inUnits);
    effort.add(r, f);
    const mb = byMachine[r.origin] ??= { units: 0, sessions: 0 };
    mb.units += inUnits; mb.sessions++;
    const sc = scoper.scopeOf(r.project);
    byScope[sc].units += inUnits; byScope[sc].sessions++;
    const cb = byClass[r.cls || 'interactive'] ??= { units: 0, sessions: 0, compactions: 0, peaks: [] };
    cb.units += inUnits; cb.sessions++;
    cb.compactions += (r.compactions || 0) * f; if (r.peakCtx) cb.peaks.push(r.peakCtx);
    const pb = byProject[r.project || NO_PROJECT] ??= { units: 0, sessions: 0, scope: sc };
    pb.units += inUnits; pb.sessions++;
    let sessionOpus = 0;
    const price = sessionPrice(r); // #632: list dollars beside the units, per model
    for (const [name, v] of Object.entries(r.models || {})) {
      const mb2 = byModel[name] ??= { units: 0, calls: 0, usd: 0, unpriced: 0 };
      mb2.units += v.units * f; mb2.calls += v.calls * f;
      if (price.models[name] === null) mb2.unpriced += v.units * f; else mb2.usd += price.models[name] * f;
      if (/opus/i.test(name)) sessionOpus += v.units * f;
    }
    opusUnits += sessionOpus;
    // the session's own model only; a record read before that was kept (hw < 2) has all of its Opus
    if (isRoutine(r)) { routine.units += inUnits; routine.opus += r.hw >= 2 ? (r.opusMain || 0) * f : sessionOpus; routine.sessions++; }
    if (isAutomation(r)) { automation.units += inUnits; automation.sessions++; }
    if (isManager(r)) { management.units += ownUnits(r, f); management.sessions++; }
    if (r.cls === 'remote') {
      remote.units += inUnits; remote.sessions++; remote.questions += ((r.prompts && r.prompts.human) || 0) * f;
      remote.peakCtx = Math.max(remote.peakCtx, r.peakCtx || 0);
      for (const [day, u] of Object.entries(r.byDay || {})) if (day >= win.from && day <= win.to) remote.byDay[day] = (remote.byDay[day] || 0) + u;
      for (const [name, v] of Object.entries(r.models || {})) remote.models[name] = (remote.models[name] || 0) + v.units * f;
      for (const [name, n] of Object.entries(r.toolOut || {})) remote.toolOut[name] = (remote.toolOut[name] || 0) + n * f;
    }
    if (r.cls === 'cloud') {
      cloud.units += inUnits; cloud.sessions++;
      if (r.cloud && r.cloud.partial) cloud.partial++;
      cloud.agents += (r.cloud && r.cloud.agents) || 0;
      bump(cloud.projects, r.project || NO_PROJECT, inUnits);
      for (const [day, u] of Object.entries(r.byDay || {})) if (day >= win.from && day <= win.to) bump(cloud.byDay, day, u);
      for (const [name, v] of Object.entries(r.models || {})) bump(cloud.models, name, v.units * f);
    }
    const w = r.wakes || {};
    wake.n += (w.n || 0) * f; wake.units += (w.units || 0) * f;
    wake.autoN += ((w.auto && w.auto.n) || 0) * f; wake.autoUnits += ((w.auto && w.auto.units) || 0) * f;
    wakeBy.add(r.wakes, f);
    const tm = r.time || {};
    time.activeMs += (tm.activeMs || 0) * f; time.idleMs += (tm.idleMs || 0) * f; time.waitYouMs += (tm.waitYouMs || 0) * f; time.waits += (tm.waits || 0) * f;
    // The individual waits only for a session that lies wholly inside the window: a share of a wait is no wait.
    if (f >= 0.999 && Array.isArray(tm.waitsMin)) time.waitsMin.push(...tm.waitsMin);
    if (!isBugHunter(r) && r.cls !== 'cloud') { // a cloud record holds no prompt or tool count
      const q = r.quality || {};
      qualityRows.push({ origin: r.origin, start: r.start, peakCtx: r.peakCtx || 0, human: (r.prompts && r.prompts.human) || 0, corrections: q.humanCorrections || 0,
        toolErrors: q.toolErrors || 0, denied: q.deniedTools || 0, toolCalls: q.toolCalls || 0, midTask: q.compactionsMidTask || 0,
        handoffs: r.wtId ? successors.get(String(r.wtId).toLowerCase()) || 0 : 0, unitsM: M(inUnits) });
    }
    sessionRows.push({ origin: r.origin, sid: String(r.sid || '').slice(0, 8), name: r.name || null, cls: r.cls, project: r.project, unitsM: M(inUnits), models: Object.keys(r.models || {}) });
  }

  const total = t.units;
  const bh = buildBugHunter(records, { win, want, scoper, scope });
  const share = (u) => (total > 0 ? Math.round((1000 * u) / total) / 10 : 0);
  const waits = time.waitsMin.slice().sort((a, b) => a - b);
  const report = {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    window: { days, from: win.from, to: win.to },
    filter: { scope, machine: machine || null, workSource, inventoryKnown: scoper.hasInventory, familiesKnown: scoper.hasFamilies },
    basis: {
      units: 'weighted cost units, millions (an estimate: the weekly limit\'s real weighting is not published); input 1, cache write 1.25 (5 min) / 2 (1 h), cache read 0.1, output 5',
      weights: WEIGHTS,
      window: 'local calendar days ending today; a session\'s units are summed from its per-day split, its other figures are scaled by the share of its units inside the window',
      wakeUp: 'the first main-session model call after more than 1 h idle; its cost is the cache write that call paid (the 1 h cache had expired)',
      wakeCause: 'what prompted that call: a prompt you typed, or an automation by the tag its prompt opens with (check-in, supervisor, hand-off, restart hold, usage-freeze notice), a finished background task, a message from another session, a scheduled wake-up; anything else automatic is "other". A prompt another session typed through the API with no tag reads as yours. A record written before the cause was kept shows its automatic wake-ups as "cause not recorded"',
      wakeWorth: 'a woken turn (from the wake call to the end of that turn) "changed nothing" when, leaving out its own reports back to web-terminal, it made at most 3 main-thread tool calls and none was a write-kind tool (Edit, Write, NotebookEdit, Agent, TaskStop, ScheduleWakeup, Monitor, CronCreate); it judges by tool name and count, never a shell command\'s meaning',
      wakeIdle: 'the time between the last model call and the wake-up call, in bands: 1-1.5 h, 1.5-3 h, 3-8 h, over 8 h',
      waitYou: 'from transcript gaps: a gap over the active limit (5 min) that ends in a human prompt after an assistant turn ended; idle is any other long gap',
      routineClasses: ROUTINE_CLASSES,
      routineAlso: 'the hand-off successor of a child (it has a parent and replaced a session)',
      effort: EFFORT_NOTE,
      management: 'an estimate: what the sessions that manage other sessions spent themselves, without their subagents. The work done inside managers and their search subagents cancel out; the reviews and builds they start are not in it',
      cloud: CLOUD_NOTE,
      opus: 'the share of units spent on models whose name contains "opus"',
      listUsd: `US dollars at published list price (${PRICE_SOURCE.url}, read ${PRICE_SOURCE.read}), computed from tokens; not what a subscription pays. A model with no listed price, or units whose tokens were not recorded per model, are left out; "for N%" says how much of a model's units the figure covers`,
    },
    totals: {
      unitsM: M(total), sessions: t.sessions,
      tokM: Object.fromEntries(Object.entries(t.tok).map(([k, v]) => [k, M(v)])),
      subagentUnitsM: M(t.subUnits), humanPrompts: Math.round(t.human), autoPrompts: Math.round(t.auto),
      opusUnitsM: M(opusUnits), opusSharePct: share(opusUnits),
      listUsd: Math.round(sum(Object.values(byModel).map((m) => m.usd))), unpricedUnitsM: M(sum(Object.values(byModel).map((m) => m.unpriced))),
    },
    machines: buildMachines(allRecords, { now, want }),
    byMachine: rank(byMachine, (k, v) => ({ machine: k, unitsM: M(v.units), sessions: v.sessions, sharePct: share(v.units), units: v.units })).map((r) => { const { units: _u, ...x } = r; return x; }),
    byScope: {
      work: { unitsM: M(byScope.work.units), sessions: byScope.work.sessions, sharePct: share(byScope.work.units) },
      private: { unitsM: M(byScope.private.units), sessions: byScope.private.sessions, sharePct: share(byScope.private.units) },
    },
    byClass: rank(byClass, (k, v) => ({ cls: k, unitsM: M(v.units), sessions: v.sessions, sharePct: share(v.units), compactions: Math.round(v.compactions), p90PeakCtxK: v.peaks.length ? Math.round(percentile(v.peaks.sort((a, b) => a - b), 90) / 1e3) : null, units: v.units })).map((r) => { const { units: _u, ...x } = r; return x; }),
    byProject: rank(byProject, (k, v) => ({ project: k, family: scoper.familyOf(k), scope: v.scope, unitsM: M(v.units), sessions: v.sessions, sharePct: share(v.units), units: v.units })).slice(0, TOP_PROJECTS).map((r) => { const { units: _u, ...x } = r; return x; }),
    byFamily: byFamilyOf(byProject, scoper.familyOf, share),
    byModel: rank(byModel, (k, v) => ({ model: k, unitsM: M(v.units), calls: Math.round(v.calls), sharePct: share(v.units), units: v.units, listUsd: v.units > v.unpriced ? Math.round(v.usd) : null, listUsdPct: v.units > 0 ? Math.round(100 * (1 - v.unpriced / v.units)) : null })).map((r) => { const { units: _u, ...x } = r; return x; }),
    wake: { n: Math.round(wake.n), unitsM: M(wake.units), sharePct: share(wake.units), autoN: Math.round(wake.autoN), autoUnitsM: M(wake.autoUnits), perWakeKUnits: wake.n ? Math.round(wake.units / wake.n / 1e3) : 0, ...wakeBy.result(total) },
    routine: { unitsM: M(routine.units), opusUnitsM: M(routine.opus), opusSharePct: routine.units > 0 ? Math.round((1000 * routine.opus) / routine.units) / 10 : 0, sessions: routine.sessions },
    automation: { unitsM: M(automation.units), sessions: automation.sessions },
    management: { unitsM: M(management.units), sessions: management.sessions, sharePct: share(management.units) },
    remote: remoteSummary(remote),
    cloud: cloudSummary(cloud),
    effort: effort.result(total, bh.rows, MIN_N),
    compactions: { n: Math.round(t.compactions), sessions: t.compactedSessions, maxPeakCtxK: Math.round(t.peakCtx / 1e3) },
    context: context.result(total),
    where: where.result(total),
    time: {
      activeH: R1(time.activeMs / 36e5), idleH: R1(time.idleMs / 36e5), waitYouH: R1(time.waitYouMs / 36e5), waits: Math.round(time.waits),
      waitYouMedianMin: percentile(waits, 50), waitYouP90Min: percentile(waits, 90), waitsMeasured: waits.length,
    },
    topSessions: sessionRows.sort((a, b) => b.unitsM - a.unitsM).slice(0, TOP_LIST),
    bugHunter: bh.summary,
    quality: buildQuality({ records, itemRows: bh.rows, sessionRows: qualityRows }),
    howIWork: buildHowIWork(records, { now, win, want, isRoutine, scoper, scope }),
    landed: buildLanded(records, { win, want, scoper, scope, bhItems: bh.landedItems }),
  };
  return report;
}

// --- families (#679) -------------------------------------------------------------------

/** The window's projects grouped by their family (the Azure DevOps organisation of their origin; a project with none is its
 *  own family): the biggest TOP_PROJECTS families, each with ALL of its projects. A session has one project, so a family's
 *  sessions are the sum of its projects'. A family is 'work' / 'private' when all its projects are, else 'mixed'. */
function byFamilyOf(byProject, familyOf, share) {
  const fams = new Map();
  for (const [project, v] of Object.entries(byProject)) {
    const name = familyOf(project);
    const f = fams.get(name) || { units: 0, sessions: 0, scopes: new Set(), projects: [] };
    fams.set(name, f);
    f.units += v.units; f.sessions += v.sessions; f.scopes.add(v.scope); f.projects.push({ project, scope: v.scope, units: v.units, sessions: v.sessions });
  }
  const row = (p) => ({ project: p.project, scope: p.scope, unitsM: M(p.units), sessions: p.sessions, sharePct: share(p.units) });
  return [...fams.entries()].sort((a, b) => b[1].units - a[1].units || a[0].localeCompare(b[0])).slice(0, TOP_PROJECTS).map(([family, f]) => ({
    family, scope: f.scopes.size > 1 ? 'mixed' : [...f.scopes][0], unitsM: M(f.units), sessions: f.sessions, sharePct: share(f.units),
    projects: f.projects.sort((a, b) => b.units - a.units || a.project.localeCompare(b.project)).map(row),
  }));
}

// --- where the units went (#675) ---------------------------------------------------------

/** The window's units split into WHERE_GROUPS (each with its sessions, its biggest projects as a share of ALL the
 *  window's units, and its `part`), the share with no project, and the share spent in sessions whose peak context
 *  passed each of SIZE_STEPS. A session's peak is its whole life's, as everywhere else in this report. */
function createWhereTally(familyOf = (p) => p) {
  const groups = WHERE_GROUPS.map((g) => ({ g, units: 0, sessions: 0, part: 0, projects: Object.create(null) }));
  const size = SIZE_STEPS.map(() => 0);
  let none = 0;
  return {
    add(r, inUnits) {
      const t = groups.find((x) => x.g.is(r));
      t.units += inUnits; t.sessions++;
      if (t.g.part && t.g.part.is(r)) t.part += inUnits;
      const project = r.project || NO_PROJECT;
      t.projects[project] = (t.projects[project] || 0) + inUnits;
      if (project === NO_PROJECT) none += inUnits;
      SIZE_STEPS.forEach((step, i) => { if ((r.peakCtx || 0) > step) size[i] += inUnits; });
    },
    result(total) {
      const pct = (part, whole = total) => (whole > 0 ? Math.round((1000 * part) / whole) / 10 : 0);
      const byUnits = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]);
      // the group's biggest FAMILIES (#679), each with its biggest projects: the retrospective names a family, and its parts only when it has several
      const familiesOf = (projects) => {
        const fams = new Map();
        for (const [project, u] of Object.entries(projects)) {
          if (project === NO_PROJECT) continue;
          const name = familyOf(project);
          const f = fams.get(name) || { units: 0, projects: [] };
          fams.set(name, f); f.units += u; f.projects.push([project, u]);
        }
        return [...fams.entries()].map(([name, f]) => [name, f.units, f.projects]).sort(byUnits).slice(0, WHERE_FAMILIES)
          .map(([family, u, ps]) => ({ family, sharePct: pct(u), projects: ps.sort(byUnits).slice(0, WHERE_PROJECTS).map(([project, pu]) => ({ project, sharePct: pct(pu) })) }));
      };
      return {
        groups: groups.map((x) => ({
          id: x.g.id, label: x.g.label, unitsM: M(x.units), sharePct: pct(x.units), sessions: x.sessions,
          projects: Object.entries(x.projects).filter(([p]) => p !== NO_PROJECT).sort(byUnits)
            .slice(0, WHERE_PROJECTS).map(([project, u]) => ({ project, sharePct: pct(u) })),
          families: familiesOf(x.projects),
          part: x.g.part ? { id: x.g.part.id, label: x.g.part.label, ofGroupPct: pct(x.part, x.units) } : null,
        })),
        noProjectSharePct: pct(none),
        size: { over200kPct: pct(size[0]), over300kPct: pct(size[1]) },
      };
    },
  };
}

// --- context cost (#630) -----------------------------------------------------------------

const TOP_TOOLS = 8;
const CHARS_PER_TOKEN = 4; // an estimate: a tool result is measured in characters

/** Cache traffic by the context each call sent, cold starts, and what tool results put into the context, over
 *  the records that carry them (a record written before #630, or by a machine on an older version, does not).
 *  `measuredPct` is the share of the window's units those records are. */
function createContextTally() {
  let units = 0;
  const bands = Object.fromEntries(CALL_BANDS.map(([k]) => [k, { calls: 0, cr: 0, cw: 0, cw1h: 0 }]));
  const cold = { n: 0, units: 0, subN: 0, subUnits: 0 };
  const tools = Object.create(null); // a tool's name is a key, whatever it is called
  return {
    add(r, inUnits, f) {
      if (!r.ctxBands) return;
      units += inUnits;
      for (const [k, b] of Object.entries(bands)) for (const field of Object.keys(b)) b[field] += ((r.ctxBands[k] || {})[field] || 0) * f;
      for (const k of Object.keys(cold)) cold[k] += ((r.cold || {})[k] || 0) * f;
      for (const [name, chars] of Object.entries(r.toolOut || {})) bump(tools, name, chars * f);
    },
    result(total) {
      if (!(units > 0)) return null;
      const pct = (part, whole) => (whole > 0 ? Math.round((1000 * part) / whole) / 10 : 0);
      const cost = Object.fromEntries(Object.entries(bands).map(([k, b]) => [k, unitsOf(b)]));
      const cacheUnits = sum(Object.values(cost));
      return {
        measuredPct: pct(units, total),
        bands: CALL_BANDS.map(([k, label]) => ({
          band: label, calls: Math.round(bands[k].calls), readTokM: M(bands[k].cr), writeTokM: M(bands[k].cw),
          unitsM: M(cost[k]), sharePct: pct(cost[k], cacheUnits),
        })),
        cold: { n: Math.round(cold.n), unitsM: M(cold.units), sharePct: pct(cold.units, units), subN: Math.round(cold.subN), subUnitsM: M(cold.subUnits) },
        toolOut: Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, TOP_TOOLS).map(([tool, chars]) => ({ tool, kTok: Math.round(chars / CHARS_PER_TOKEN / 1000) })),
      };
    },
  };
}

// --- machines ----------------------------------------------------------------------------

/** What the report says about a monitor that is not the newest copy, or that is not there. */
const OLD_COPY_NOTE = 'old copy - re-register from C:\\dev\\claude-memory';

/** One row per machine (origin): when it last wrote a record, and the state and version of its alert monitor
 *  (the `monitor` record, lib/usage-monitor-state.js). A record's own time is `at`; the newest record per key is
 *  all `records` holds, which still includes a machine's last record (it is the newest of its own key).
 *  `monitor` is null for a machine that has written no `monitor` record (a server older than this report). */
function buildMachines(records, { now, want }) {
  const last = new Map();
  const monitors = new Map();
  for (const r of records) {
    if (!r.origin) continue;
    const t = Date.parse(r.at);
    if (Number.isFinite(t) && t > (last.get(r.origin) || 0)) last.set(r.origin, t);
    if (r.type === 'monitor') monitors.set(r.origin, r);
  }
  const versions = [...monitors.values()].map((m) => m.version).filter((x) => Number.isInteger(x));
  const newest = versions.length ? Math.max(...versions) : null;
  const rows = [...last.keys()].filter((o) => !want || o.toLowerCase() === want).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).map((origin) => {
    const m = monitors.get(origin);
    const version = m && Number.isInteger(m.version) ? m.version : null;
    const state = m ? m.state : 'unknown';
    const note = state === 'none' ? 'no monitor' : (m && (version === null || version < newest) ? OLD_COPY_NOTE : null);
    return {
      machine: origin, lastAt: new Date(last.get(origin)).toISOString(), lastAgeMin: Math.max(0, Math.round((now - last.get(origin)) / 60e3)),
      // `asOf`: a monitor record is written only when the state changes, so it says WHEN the state was last seen to change
      monitor: m ? { state, version, note, asOf: m.at, asOfAgeMin: Math.max(0, Math.round((now - Date.parse(m.at)) / 60e3)) } : null,
    };
  });
  return { monitorVersionMax: newest, rows };
}

// --- bug hunter ------------------------------------------------------------------------

function buildBugHunter(records, { win, want, scoper, scope }) {
  const items = records.filter((r) => r.type === 'bh-item' && (!want || String(r.origin).toLowerCase() === want));
  const sessions = records.filter((r) => r.type === 'session' && r.bh && (!want || String(r.origin).toLowerCase() === want));
  const inWin = (iso) => { if (!iso) return false; const d = localDay(Date.parse(iso)); return d >= win.from && d <= win.to; };
  const picked = items.filter((r) => inWin(r.finishedAt) || (!r.finishedAt && inWin(r.startedAt)));
  const rows = [];
  const landedItems = []; // #632: what lib/usage-landed.js needs of each, with the worker sessions matched here
  for (const it of picked) {
    const worker = sessions.filter((s) => s.origin === it.origin && s.bh.role === 'worker' && s.bh.item === it.item
      && ((it.workers && it.workers.includes(s.wtId)) || overlaps(s, it)));
    if (scope !== 'all' && worker.length && !worker.some((s) => scoper.scopeOf(s.project) === scope)) continue;
    const row = itemRow(it, worker);
    rows.push(row);
    landedItems.push({ item: it.item, finishedAt: it.finishedAt || null, fixed: row.fixed, rejects: row.rejects, workers: worker });
  }
  const overheadUnits = sum(sessions.filter((s) => s.bh.role === 'orchestrator').map((s) => sumDays(s, win)));
  const finished = rows.filter((r) => r.outcome && !/^(in-progress|skipped.*)$/.test(r.outcome));
  const fixed = finished.filter((r) => isFixed(r.outcome));
  const escalated = finished.filter((r) => isEscalated(r.outcome));
  const firstPass = fixed.filter((r) => (r.attempts || 1) <= 1 && r.rejects === 0);
  const gateFails = {};
  const reasons = {};
  const phaseMin = {};
  for (const r of rows) {
    for (const [g, n] of Object.entries(r.gateFailsByGate)) bump(gateFails, g, n);
    if (r.escalation && r.escalation.reason) bump(reasons, r.escalation.reason, 1);
    for (const [p, m] of Object.entries(r.phaseMin)) (phaseMin[p] ??= []).push(m);
  }
  const avg = (a) => (a.length ? R1(sum(a) / a.length) : null);
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, TOP_LIST).map(([k, n]) => ({ what: k, n }));
  const cx = rows.filter((r) => r.complexity);
  const summary = {
    items: rows.length, finished: finished.length, fixed: fixed.length, firstPass: firstPass.length, escalated: escalated.length,
    firstPassYieldPct: fixed.length ? Math.round((1000 * firstPass.length) / fixed.length) / 10 : null,
    escalationRatePct: finished.length ? Math.round((1000 * escalated.length) / finished.length) / 10 : null,
    topEscalationReasons: top(reasons),
    gatesFailedByGate: top(gateFails),
    reviewsRejected: sum(rows.map((r) => r.rejects)),
    humanPrompts: sum(rows.map((r) => r.humanPrompts)),
    avgDurationMin: avg(rows.map((r) => r.durationMin).filter((x) => x !== null)),
    avgWorkerUnitsM: avg(rows.map((r) => r.workerUnitsM)),
    orchestratorOverheadUnitsM: M(overheadUnits),
    medianPhaseMin: Object.fromEntries(Object.entries(phaseMin).map(([p, a]) => [p, percentile(a.slice().sort((x, y) => x - y), 50)])),
    complexity: cx.length ? {
      measured: cx.length, avgFiles: avg(cx.map((r) => r.complexity.files || 0)), avgLines: avg(cx.map((r) => (r.complexity.linesAdded || 0) + (r.complexity.linesDeleted || 0))),
      guiPct: Math.round((100 * cx.filter((r) => r.complexity.gui).length) / cx.length), hwPct: Math.round((100 * cx.filter((r) => r.complexity.hw).length) / cx.length), dbPct: Math.round((100 * cx.filter((r) => r.complexity.db).length) / cx.length),
    } : null,
    measured: 'per item: outcome and times from the run\'s state.json, phases/gates/reviews/complexity from its events.jsonl (absent in older runs: those items show no phases), tokens from the worker sessions (a session\'s subagents included); the orchestrator is overhead, shown once',
    list: rows.slice().sort((a, b) => b.workerUnitsM - a.workerUnitsM).slice(0, 30).map(listRow),
  };
  return { summary, rows, landedItems };
}

/** A row without the fields only the quality section needs. */
function listRow(r) {
  const { startedAt, peakCtx, complexityBand, effort, firstPass, fixed, escalated, finished, reviewsTotal, gatesTotal, ...rest } = r; // eslint-disable-line no-unused-vars
  return rest;
}

function overlaps(s, it) {
  const slack = 10 * 60e3;
  const a = Date.parse(s.start);
  const lo = Date.parse(it.startedAt || it.finishedAt);
  const hi = Date.parse(it.finishedAt || it.startedAt);
  return Number.isFinite(a) && Number.isFinite(lo) && a >= lo - slack && a <= hi + slack;
}

function sumDays(s, win) {
  let u = 0;
  for (const [d, x] of Object.entries(s.byDay || {})) if (d >= win.from && d <= win.to) u += x;
  return u;
}

function itemRow(it, workers) {
  const rejects = sum(Object.entries(it.reviews || {}).filter(([k]) => REJECT_RE.test(k.split(':')[1] || '')).map(([, n]) => n));
  const start = Date.parse(it.startedAt);
  const end = Date.parse(it.finishedAt);
  const durationMin = Number.isFinite(start) && Number.isFinite(end) && end >= start ? R1((end - start) / 60e3) : (typeof it.durationMin === 'number' ? it.durationMin : null);
  const phaseMin = {};
  const ph = it.phases || [];
  for (let i = 0; i < ph.length; i++) {
    const a = Date.parse(ph[i].at);
    const b = i + 1 < ph.length ? Date.parse(ph[i + 1].at) : end;
    if (Number.isFinite(a) && Number.isFinite(b) && b >= a) bump(phaseMin, ph[i].phase, R1((b - a) / 60e3));
  }
  return {
    origin: it.origin, item: it.item, outcome: it.outcome, band: it.band, attempts: it.attempts, durationMin, phaseMin,
    workerUnitsM: M(sum(workers.map((s) => s.units))), workerSessions: workers.length,
    humanPrompts: sum(workers.map((s) => (s.prompts && s.prompts.human) || 0)),
    gateFails: it.gates ? it.gates.fail : 0,
    gateFailsByGate: Object.fromEntries(Object.entries((it.gates && it.gates.byGate) || {}).filter(([, v]) => v.fail > 0).map(([g, v]) => [g, v.fail])),
    rejects, escalation: it.escalation || null, complexity: it.complexity || null,
    // for the quality section (lib/usage-quality.js)
    startedAt: it.startedAt || it.finishedAt, peakCtx: Math.max(0, ...workers.map((s) => s.peakCtx || 0)), complexityBand: complexityBandOf(it),
    fixed: isFixed(it.outcome), escalated: isEscalated(it.outcome), finished: Boolean(it.outcome) && !/^(in-progress|skipped.*)$/.test(it.outcome),
    effort: workersEffort(workers), // #998
    firstPass: isFixed(it.outcome) && (it.attempts || 1) <= 1 && rejects === 0,
    reviewsTotal: sum(Object.values(it.reviews || {})), gatesTotal: it.gates ? it.gates.pass + it.gates.fail : 0,
  };
}

// --- text ------------------------------------------------------------------------------

const pad = (s, n) => String(s).padEnd(n);
const rpad = (s, n) => String(s).padStart(n);
const table = (rows, cols) => rows.map((r) => `  ${cols.map(([k, w, right]) => (right ? rpad(r[k], w) : pad(r[k], w))).join('  ')}`).join('\n');

const mark = (c) => (c.tooFew ? ' (too few)' : '');
const v = (x, unit = '') => (x === null || x === undefined ? '-' : `${x}${unit}`);

/** The "Quality by context" lines of the text report. */
function renderQuality(q) {
  const o = ['Quality by context (n is printed per cell; a cell with fewer than ' + q.minN + ' is "too few": no trend is claimed from it):'];
  if (q.regimes.length) o.push('  settings regimes seen: ' + q.regimes.map((r) => `${r.origin} from ${r.at.slice(0, 10)}: ${r.label}`).join('; '));
  o.push('  bug-hunter items, within a complexity band - ' + q.bugHunter.note);
  for (const c of q.bugHunter.byContext) {
    o.push(`    ${c.complexity.padEnd(8)} ctx ${String(c.ctxBand).padEnd(9)} n=${c.n}${mark(c)}: first-pass ${v(c.firstPassYieldPct, '%')}, review rejects ${v(c.reviewRejectRatePct, '%')}, gate fails ${v(c.gateFailRatePct, '%')}, attempts ${v(c.avgAttempts)}, escalated ${v(c.escalationRatePct, '%')}, ${v(c.avgDurationMin, ' min')}, ${v(c.avgWorkerUnitsM, 'M')} units`);
  }
  if (!q.bugHunter.byContext.length) o.push('    (no bug-hunter item with a measured context in this window)');
  o.push('  other sessions - ' + q.sessions.note);
  for (const c of q.sessions.byContext) {
    o.push(`    ctx ${String(c.ctxBand).padEnd(9)} n=${c.n}${mark(c)}: corrections ${v(c.correctionsPer10Prompts)} per 10 prompts, tool errors ${v(c.toolErrorsPer100Calls)} per 100 calls, denied ${v(c.deniedPer100Calls)} per 100, handed off ${v(c.handedOffPct, '%')}, mid-task compactions ${v(c.midTaskCompactionsPerSession)} per session`);
  }
  for (const c of q.sessions.byRegime) {
    o.push(`    regime ${c.regime} n=${c.n}${mark(c)}: corrections ${v(c.correctionsPer10Prompts)} per 10 prompts, tool errors ${v(c.toolErrorsPer100Calls)} per 100 calls, handed off ${v(c.handedOffPct, '%')}`);
  }
  return o;
}

/** An age in minutes as `12 min`, `3.4 h` or `2.1 d`. */
function ageText(min) {
  if (min < 90) return `${min} min`;
  if (min < 36 * 60) return `${R1(min / 60)} h`;
  return `${R1(min / 1440)} d`;
}

/** The "Machines" lines of the text report: freshness of each machine's ledger and its alert monitor. */
function renderMachines(m) {
  const o = ['Machines (last record written; the usage alert monitor as of the last time its state changed - a machine whose last record is old may no longer be collecting):'];
  for (const r of m.rows) {
    const mon = r.monitor ? `${r.monitor.state}${r.monitor.state !== 'none' ? ` v${r.monitor.version ?? '-'}` : ''}, as of ${ageText(r.monitor.asOfAgeMin)} ago${r.monitor.note ? ` - ${r.monitor.note}` : ''}` : 'not reported';
    o.push(`  ${pad(r.machine, 16)}  ${pad(`last record ${r.lastAt.slice(0, 16).replace('T', ' ')}Z (${ageText(r.lastAgeMin)} ago)`, 46)}  monitor ${mon}`);
  }
  if (!m.rows.length) o.push('  (no records)');
  return o;
}

/** The context-cost lines of the text report (#630). */
function renderContext(c) {
  const o = [`Cache by context size (what each call sent; measured on ${c.measuredPct}% of units):`];
  for (const b of c.bands) o.push(`  ${pad(b.band, 12)}reads ${rpad(b.readTokM, 8)}M tok  writes ${rpad(b.writeTokM, 7)}M tok  cost ${rpad(b.unitsM, 7)}M units (${b.sharePct}% of cache cost), ${b.calls} calls`);
  o.push(`Cold starts ${c.cold.n} (${c.cold.subN} of them subagents): ${c.cold.unitsM}M units of cache writes = ${c.cold.sharePct}%`);
  if (c.toolOut.length) o.push(`Tool results put into main contexts (about, thousand tokens): ${c.toolOut.map((x) => `${x.tool} ${x.kTok}`).join(', ')}`);
  return o;
}

/** The Remote Control figure (the Duet bridge): only the machine-side half of a Duet question. Duet's own model
 *  turns run in Anthropic's cloud and are in no transcript, so no ledger can count them. Thousands of units, not
 *  millions: a bridge question is tens of thousands. */
function remoteSummary(v) {
  const K = (x) => Math.round(x / 1e3);
  const questions = Math.round(v.questions);
  return {
    kUnits: K(v.units), sessions: v.sessions, questions,
    kUnitsPerQuestion: questions ? K(v.units / questions) : null,
    peakCtxK: K(v.peakCtx),
    byDay: Object.keys(v.byDay).sort().map((day) => ({ day, kUnits: K(v.byDay[day]) })),
    models: Object.entries(v.models).sort((a, b) => b[1] - a[1]).map(([model, u]) => ({ model, kUnits: K(u) })),
    toolOutK: Object.entries(v.toolOut).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([tool, n]) => ({ tool, kChars: K(n) })),
  };
}

/** The Remote Control lines of the text report; also printed alone by `usage-report.js --remote`. */
function renderRemote(rm) {
  if (!rm) return ['Remote Control (Duet bridge): not reported (a server older than 1.166.0)']; // never a false "no session"
  if (!rm.sessions) return ['Remote Control (Duet bridge): no session in this window'];
  const o = [`Remote Control (Duet bridge): ${rm.kUnits}k units, ${rm.questions} question(s), ${rm.kUnitsPerQuestion === null ? '-' : rm.kUnitsPerQuestion + 'k'} per question, ${rm.sessions} session(s), peak context ${rm.peakCtxK}k`];
  o.push('  by day: ' + rm.byDay.map((d) => `${d.day} ${d.kUnits}k`).join(', '));
  if (rm.models.length) o.push('  models: ' + rm.models.map((m) => `${m.model} ${m.kUnits}k`).join(', '));
  if (rm.toolOutK.length) o.push('  biggest tool results (k chars): ' + rm.toolOutK.map((x) => `${x.tool} ${x.kChars}`).join(', '));
  o.push("  (the bridge only: Duet's own model turns run in the cloud and are in no transcript)");
  return o;
}

// #997 - what no record of a cloud session can hold, said wherever its units are shown
const CLOUD_NOTE = 'counted from what each read of a cloud session showed. Missing: a session started on claude.ai or in the app that is not on the '
  + 'cloud list, the subagents a cloud session ran, and, in one marked incomplete, the calls it made before a compaction that no read saw';

/** The cloud sessions of the window (Claude Code on Anthropic's machine, #975). */
function cloudSummary(c) {
  const rows = (o, name) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, u]) => ({ [name]: k, unitsM: M(u) }));
  return {
    unitsM: M(c.units), sessions: c.sessions, incomplete: c.partial, subagentCalls: c.agents,
    byDay: Object.keys(c.byDay).sort().map((day) => ({ day, unitsM: M(c.byDay[day]) })),
    models: rows(c.models, 'model'), projects: rows(c.projects, 'project'),
  };
}

/** The cloud lines of the text report; also printed alone by `usage-report.js --cloud`. */
function renderCloud(c) {
  if (!c) return ['Cloud sessions: not reported (a server older than 1.216.0)'];
  if (!c.sessions) return ['Cloud sessions: none in this window'];
  const list = (rows, name) => rows.map((x) => `${x[name]} ${x.unitsM}M`).join(', ');
  return [
    `Cloud sessions: ${c.unitsM}M units, ${c.sessions} session(s), ${c.incomplete} of them incomplete${c.subagentCalls ? `, ${c.subagentCalls} subagent(s) started and not counted` : ''}`,
    `  by day: ${list(c.byDay, 'day')}`, `  models: ${list(c.models, 'model')}`, `  projects: ${list(c.projects, 'project')}`, `  (${CLOUD_NOTE})`,
  ];
}

/** The rows of "Top projects": one row per project as before; once a machine has published its repositories' families (#679) a
 *  family of several projects is one row with its total and its projects indented under it, a family of one prints its
 *  project as before. A report with no families known (or from a server older than #679) prints exactly what it always did. */
function topProjectRows(rep) {
  if (!rep.filter.familiesKnown || !Array.isArray(rep.byFamily)) return rep.byProject;
  const rows = [];
  for (const f of rep.byFamily) {
    if (f.projects.length === 1) { rows.push(f.projects[0]); continue; }
    rows.push({ project: f.family, scope: f.scope, unitsM: f.unitsM, sharePct: f.sharePct, sessions: f.sessions });
    for (const p of f.projects.slice(0, TOP_FAMILY_ROWS)) rows.push({ ...p, project: `  ${p.project}` });
    if (f.projects.length > TOP_FAMILY_ROWS) rows.push({ project: `  ... and ${f.projects.length - TOP_FAMILY_ROWS} more`, scope: '', unitsM: '', sharePct: '', sessions: '' });
  }
  return rows;
}

/** The report as plain text for a terminal. */
function renderText(rep) {
  const o = [];
  const sc = rep.filter.scope === 'all' ? 'all projects' : `${rep.filter.scope} projects`;
  o.push(`Usage ${rep.window.from} .. ${rep.window.to} (${rep.window.days} days), ${sc}${rep.filter.machine ? `, machine ${rep.filter.machine}` : ''}`);
  if (!rep.filter.inventoryKnown && rep.filter.scope !== 'all') o.push(`  note: ${rep.filter.workSource ? `no inventory from "${rep.filter.workSource}" yet` : 'no work-source machine is set (usageLedger.workSource)'}, so every project reads as private unless classified`);
  const t = rep.totals;
  o.push(`Total ${t.unitsM}M units, ${t.sessions} sessions, opus ${t.opusSharePct}%, subagents ${t.subagentUnitsM}M, prompts ${t.humanPrompts} human / ${t.autoPrompts} automated`);
  o.push(...renderMachines(rep.machines));
  o.push('By machine:'); o.push(table(rep.byMachine, [['machine', 16], ['unitsM', 8, 1], ['sharePct', 6, 1], ['sessions', 8, 1]]));
  o.push(`Work ${rep.byScope.work.unitsM}M (${rep.byScope.work.sharePct}%) / private ${rep.byScope.private.unitsM}M (${rep.byScope.private.sharePct}%)`);
  o.push('By class:'); o.push(table(rep.byClass, [['cls', 16], ['unitsM', 8, 1], ['sharePct', 6, 1], ['sessions', 8, 1]]));
  o.push('Top projects:'); o.push(table(topProjectRows(rep), [['project', 24], ['scope', 8], ['unitsM', 8, 1], ['sharePct', 6, 1], ['sessions', 8, 1]]));
  const priced = rep.byModel.map((m) => ({ ...m, listUsd: m.listUsd === null || m.listUsd === undefined ? '-' : `$${m.listUsd}${m.listUsdPct < 100 ? ` for ${m.listUsdPct}%` : ''}` }));
  o.push('By model (units, then US dollars at list price):'); o.push(table(priced, [['model', 28], ['unitsM', 8, 1], ['sharePct', 6, 1], ['calls', 8, 1], ['listUsd', 16, 1]]));
  o.push(...renderWake(rep.wake));
  o.push(`Opus as main model in routine classes (${ROUTINE_CLASSES.join(', ')}, and a child's hand-off successor): ${rep.routine.opusUnitsM}M of ${rep.routine.unitsM}M = ${rep.routine.opusSharePct}%`);
  o.push(...renderRemote(rep.remote));
  o.push(...renderCloud(rep.cloud));
  o.push(...renderEffort(rep.effort, rep.landed));
  o.push(`Automated checks and watchers (pipeline-check, and wt-automation that replaced no session): ${rep.automation.unitsM}M in ${rep.automation.sessions} sessions`);
  o.push(`Compactions ${rep.compactions.n} in ${rep.compactions.sessions} sessions, largest context ${rep.compactions.maxPeakCtxK}k`);
  if (rep.context) o.push(...renderContext(rep.context));
  o.push(`Time: active ${rep.time.activeH}h, waiting on you ${rep.time.waitYouH}h (${rep.time.waits} waits; median ${rep.time.waitYouMedianMin ?? '-'} min, p90 ${rep.time.waitYouP90Min ?? '-'} min over ${rep.time.waitsMeasured} measured), idle ${rep.time.idleH}h`);
  const b = rep.bugHunter;
  o.push(`Bug hunter: ${b.items} items (${b.fixed} fixed, ${b.escalated} escalated); first-pass yield ${b.firstPassYieldPct ?? '-'}%, escalation rate ${b.escalationRatePct ?? '-'}%, avg ${b.avgDurationMin ?? '-'} min and ${b.avgWorkerUnitsM ?? '-'}M units per item, orchestrator overhead ${b.orchestratorOverheadUnitsM}M, reviews rejected ${b.reviewsRejected}, human prompts ${b.humanPrompts}`);
  if (b.topEscalationReasons.length) o.push(`  top escalation reasons: ${b.topEscalationReasons.map((x) => `${x.what} (${x.n})`).join('; ')}`);
  if (b.gatesFailedByGate.length) o.push(`  gates failed: ${b.gatesFailedByGate.map((x) => `${x.what} (${x.n})`).join('; ')}`);
  if (Object.keys(b.medianPhaseMin).length) o.push(`  median minutes per phase: ${Object.entries(b.medianPhaseMin).map(([p, m]) => `${p} ${m}`).join(', ')}`);
  if (b.complexity) o.push(`  complexity (${b.complexity.measured} items): ${b.complexity.avgFiles} files, ${b.complexity.avgLines} lines; gui ${b.complexity.guiPct}%, hw ${b.complexity.hwPct}%, db ${b.complexity.dbPct}%`);
  o.push(...renderQuality(rep.quality));
  if (rep.howIWork) o.push(...renderHowIWork(rep.howIWork)); // a peer's older server sends none
  if (rep.landed) o.push(...renderLanded(rep.landed));
  o.push(`Measured: ${rep.basis.units}.`);
  o.push(`  ${rep.basis.window}.`);
  o.push(`  Wait-you: ${rep.basis.waitYou}.`);
  if (rep.basis.listUsd) o.push(`  List price: ${rep.basis.listUsd}.`);
  return `${o.join('\n')}\n`;
}

module.exports = {
  oneRecordPerSession, ROUTINE_CLASSES, CLOUD_NOTE, renderRemote, renderCloud, renderEffort, isAutomation, OLD_COPY_NOTE, percentile, windowDays, buildReport, renderText };
