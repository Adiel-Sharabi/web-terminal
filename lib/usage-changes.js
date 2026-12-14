'use strict';
// --- The change log (#638): what changed, and what that did to its figures -----------------
//
// A change made to move a usage or quality figure is recorded: what, when it took effect, which
// figures, their value before. The events are lines of each machine's logs/changes.jsonl
// (lib/usage-ops.js owns a line, scripts/change-log.js writes it) and reach the machine that builds
// the retrospective inside the `week` records of the usage ledger (lib/usage-week.js), as the review
// log's counts do. This module owns the fold of those events and what the retrospective says.
//
// TWO KINDS. `behaviour`: the change should move a figure, so the figure is compared with its value
// before, in WHOLE weeks that began after the change went live (and ended before it was reverted);
// until one has passed it is "too early". `definition`: what a figure means changed, so weeks on the
// two sides are not comparable - no trend is shown across it, here or in the scorecard.
//
// Pure: every weekly number comes from the caller (lib/usage-retro.js).
// HOT-RELOAD ONLY: never required by pty-worker.js.

const { readChange } = require('./usage-ops');
const { weekOf } = require('./usage-week');

const DAY = 86400e3;
const WEEK = 7 * DAY;
const REVIEW_AFTER_DAYS = 21; // a behaviour change with no date of its own
const MAX_SHOWN = 20;

const startOf = (week) => Date.parse(`${week}T00:00:00Z`);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** One change's identity. `#12` means nothing without its repo; `owner/repo#12` and `ado:12` do. */
const keyOf = (e) => `${e.ref.startsWith('#') ? e.repo || '' : ''}|${e.ref}|${e.part || ''}`;

/** The change events the ledger [records] carry. */
const eventsOf = (records) => records.flatMap((r) => (r.type === 'week' && Array.isArray(r.changes) ? r.changes : []));

/** [events] (any order, from any machine) as one entry per change. Later events win. */
function foldChanges(events) {
  const sorted = events.map(readChange).filter(Boolean).sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  const by = new Map();
  for (const e of sorted) {
    const key = keyOf(e);
    const c = by.get(key) || {
      key, ref: e.ref, repo: e.repo || null, part: e.part || null, title: null, kind: null, figures: [], expect: null,
      baselineWeek: null, reviewAfter: null, machines: [], pr: null, status: 'planned', liveAt: null, revertedAt: null,
      verdict: null, reviewedAt: null, measured: [], switches: [], addedAt: null,
    };
    if (e.pr) c.pr = e.pr;
    if (e.machines) c.machines = e.machines;
    if (e.event === 'change') {
      c.addedAt = c.addedAt || e.t;
      Object.assign(c, { title: e.title, kind: e.kind, figures: e.figures, expect: e.expect || null, baselineWeek: e.baselineWeek || null, reviewAfter: e.reviewAfter || null });
    } else if (e.event === 'change-live') {
      // switches: every time it went on or off. The same event again is a corrected time, not a second switch
      if (c.status === 'live') c.switches.pop();
      c.switches.push(e.at);
      Object.assign(c, { status: 'live', liveAt: e.at, revertedAt: null });
    } else if (e.event === 'change-reverted') {
      if (c.status === 'reverted') c.switches.pop();
      c.switches.push(e.at);
      Object.assign(c, { status: 'reverted', revertedAt: e.at });
    } else {
      Object.assign(c, { verdict: e.verdict, reviewedAt: e.t, measured: e.figures });
    }
    by.set(key, c);
  }
  return [...by.values()];
}

/** Figure id -> the times its meaning changed: each time a definition change went live or was
 *  reverted. */
function definitionBreaks(changes) {
  const out = new Map();
  for (const c of changes) {
    if (c.kind !== 'definition' || !c.liveAt) continue;
    for (const f of c.figures) {
      if (!f.id) continue;
      if (!out.has(f.id)) out.set(f.id, []);
      for (const t of c.switches) out.get(f.id).push(Date.parse(t));
    }
  }
  return out;
}

/** The day figure [id]'s meaning changed after week [from] began and before week [to] ended, so the
 *  two cannot be compared (a week the change fell in is mixed, and compares with none); else null. */
function brokenBetween(breaks, id, from, to) {
  const hit = (breaks.get(id) || []).filter((t) => t > startOf(from) && t < startOf(to) + WEEK);
  return hit.length ? dayOf(Math.max(...hit)) : null;
}

/** The weeks of [weeks] that are over, began after the change went live and ended before it was
 *  reverted. */
function weeksAfter(change, weeks, now) {
  const live = Date.parse(change.liveAt);
  const back = change.revertedAt ? Date.parse(change.revertedAt) : Infinity;
  return weeks.filter((w) => startOf(w) >= live && startOf(w) + WEEK <= Math.min(now, back));
}

const reviewDay = (c) => c.reviewAfter || (c.kind === 'behaviour' && c.liveAt ? dayOf(Date.parse(c.liveAt) + REVIEW_AFTER_DAYS * DAY) : null);

/** One figure of a change: its value before, and in each whole week since.
 *  @param {{figureOf: Function, weekData: Function, comparableTo: Function, trendOf: Function, breaks: Map}} io
 *    figureOf(id) -> {label, unit, better, source} or undefined; weekData(week) -> {values, samples};
 *    comparableTo(id, baseWeek, week) -> may these two weeks' figures be compared at all */
function figureRow(change, f, after, io) {
  const info = f.id ? io.figureOf(f.id) : null;
  const measured = change.measured.find((m) => (f.id ? m.id === f.id : m.label === f.label));
  const behaviour = change.kind === 'behaviour';
  const row = {
    id: f.id || null, label: info ? info.label : f.label || f.id, unit: info ? info.unit : '', base: f.base ?? null,
    baseWeek: change.baselineWeek, measured: measured && measured.base !== undefined ? measured.base : null, weeks: [], state: 'not-computed',
  };
  if (!info) return row;
  // a definition change's own figure keeps the number written down: recomputed, it would be the new meaning
  if (row.base === null && behaviour && change.baselineWeek) row.base = io.weekData(change.baselineWeek).values[f.id] ?? null;
  // with no baseline week named, the value written down is from before it was first added or went live
  const from = change.baselineWeek || (change.liveAt ? weekOf(Math.min(Date.parse(change.liveAt), Date.parse(change.addedAt)) - WEEK) : null);
  row.weeks = after.map((week) => {
    const d = io.weekData(week);
    const value = d.values[f.id] ?? null;
    const sample = d.samples[f.id] || null;
    const broke = behaviour && from ? io.brokenAt(f.id, from, week) : null;
    const note = broke ? `definition changed ${broke}` : behaviour && from && value !== null && !io.comparableTo(f.id, from, week) ? 'recorded differently' : null;
    const better = change.expect || info.better;
    const n = sample ? sample.n : null;
    // #675 - an optional io.levelled(id, {...}) reads a figure that grows with the work at this week's level of work
    const lv = behaviour && !note && io.levelled ? io.levelled(f.id, { value, base: row.base, better, n, week, baseWeek: change.baselineWeek }) : null;
    const trend = behaviour && !note ? (lv ? lv.trend : io.trendOf(value, row.base, better, { kind: info.kind, n })) : null;
    return { week, value, n, of: sample ? sample.of : null, trend, ...(lv && lv.basis === 'rate' ? { expected: lv.expected } : {}), note };
  });
  if (!behaviour) row.state = 'definition';
  else if (!row.weeks.length) row.state = 'too-early';
  else row.state = row.weeks.some((w) => w.trend) ? 'compared' : 'not-comparable';
  return row;
}

/** What the retrospective says about the changes: the live and reverted ones with their figures, the
 *  planned ones, and those due for review. [weeks] are the report's weeks, oldest first. */
function changeReport(changes, { weeks, now, ...io }) {
  const breaks = io.breaks || definitionBreaks(changes);
  const tools = { ...io, brokenAt: (id, from, to) => brokenBetween(breaks, id, from, to) };
  const known = changes.filter((c) => c.title);
  const today = dayOf(now);
  const shown = known.filter((c) => c.liveAt)
    // a change already judged leaves the page once its verdict is older than the weeks shown
    .filter((c) => !c.reviewedAt || Date.parse(c.reviewedAt) >= startOf(weeks[0]))
    .sort((a, b) => (a.liveAt < b.liveAt ? 1 : -1))
    .slice(0, MAX_SHOWN);
  const live = shown.map((c) => {
    const after = weeksAfter(c, weeks, now);
    return {
      ref: c.ref, repo: c.repo, pr: c.pr, title: c.title, kind: c.kind, status: c.status, liveOn: c.liveAt.slice(0, 10),
      revertedOn: c.revertedAt ? c.revertedAt.slice(0, 10) : null, machines: c.machines, verdict: c.verdict,
      reviewOn: reviewDay(c), figures: c.figures.map((f) => figureRow(c, f, after, tools)),
    };
  });
  const due = known.filter((c) => c.status === 'live' && !c.verdict && reviewDay(c) && reviewDay(c) <= today)
    .map((c) => ({ ref: c.ref, title: c.title, reviewOn: reviewDay(c) }));
  const planned = known.filter((c) => !c.liveAt).map((c) => ({ ref: c.ref, title: c.title, kind: c.kind })).slice(0, MAX_SHOWN);
  return { live, planned, due };
}

module.exports = { REVIEW_AFTER_DAYS, keyOf, eventsOf, foldChanges, definitionBreaks, brokenBetween, weeksAfter, reviewDay, changeReport };
