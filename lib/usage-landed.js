'use strict';
// --- What it takes to land a fix, by model (#632) --------------------------------------------
//
// Pure, over the folded ledger records. Cost per TOKEN cannot say whether a cheaper model is cheaper:
// it may need a second attempt, more review rounds or a follow-up fix. So this counts per LANDED work
// item, by the model that wrote it.
//
//   landed     a work item whose dashboard state reached committed, ready for test or done, or a
//              bug-hunter item that ended fixed. Features count too: the ledger does not know the type.
//   its model  the main model of the sessions that made its commits or pull request. A model with at
//              least AUTHOR_SHARE of those commits (a session shared between items counts that share)
//              is the item's; else "mixed"; none seen = "not attributed".
//   its cost   the sessions that reported it (a session that reported several is shared evenly), without
//              orchestrators, which run whatever model does the work.
//   thrown away   an attempt another model took over: recorded with scripts/fix-log.js, or a bug-hunter
//              item whose later worker ran on another model without a hand-off.
//   follow-up  an item recorded as caused by an earlier one (fix-log.js caused-by): its cost belongs
//              to the item that caused it, and it is not counted as a fix of its own.
//   all-in     (cost of the model's fixes + its thrown-away attempts + the follow-ups of its fixes) / fixes.
//
// It never gives a verdict. Until MIN_DAYS of recording, and for any model with fewer than MIN_N fixes,
// a figure is printed with its n and "too few".

const { localDay } = require('./usage-session');
const { sessionPrice, priceName, SOURCE } = require('./model-prices');
const { MIN_N } = require('./usage-quality');

/** The first day take-overs and "caused by" links could be recorded: a fix landed before it would show
 *  no rework only because nothing wrote it down, so it is not counted. */
const RECORDED_FROM = '2026-12-08';
const MIN_DAYS = 21;
const LANDED_STATES = Object.freeze(['committed', 'ready-for-test', 'done']);
const MIXED = 'mixed';
const AUTHOR_SHARE = 0.8;
const UNKNOWN = 'not attributed';
const UNPRICED_TOLERANCE = 0.01; // a price that leaves out more of the units than this is not shown
const TOP_TAKEOVERS = 10;
const TOP_ROLES = 14;

const R1 = (x) => Math.round(x * 10) / 10;
const M = (x) => R1(x / 1e6);
const low = (x) => String(x).toLowerCase();
const sum = (a) => a.reduce((n, x) => n + x, 0);
const middle = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const idOf = (s) => s.sid || s.key;

/** The model that did a session's own work: the largest share of its main transcript. */
function modelOf(s) {
  const own = s.mainModels || Object.fromEntries(Object.entries(s.models || {}).map(([k, v]) => [k, v.units]));
  const top = Object.entries(own).sort((a, b) => b[1] - a[1])[0];
  return top ? priceName(top[0]) : null;
}

const produced = (s) => Boolean(s.made && (s.made.commits > 0 || (s.made.prs || []).length));

/** author (made commits or a pull request), reviewer, orchestrator, worker, or other. [parents] holds
 *  the web-terminal ids that started another session. */
function roleOf(s, parents) {
  if (s.cls === 'pr-review' || s.cls === 'pipeline-check') return 'reviewer';
  if (s.cls === 'bh-orchestrator') return 'orchestrator';
  if (produced(s)) return 'author';
  if (s.wtId && parents.has(low(s.wtId))) return 'orchestrator';
  if (s.cls === 'child' || s.cls === 'bh-worker' || s.cls === 'handoff') return 'worker';
  return 'other';
}

/** A tally of cost: units, list dollars of the priced part, and the units no price covers. */
const blankCost = () => ({ units: 0, usd: 0, unpriced: 0 });
function addCost(into, s, share) {
  const p = sessionPrice(s);
  into.units += (s.units || 0) * share;
  into.usd += p.usd * share;
  into.unpriced += p.unpricedUnits * share;
  return into;
}
const addUp = (into, c) => { into.units += c.units; into.usd += c.usd; into.unpriced += c.unpriced; return into; };
const usdOfCost = (c) => (c.unpriced > c.units * UNPRICED_TOLERANCE ? null : Math.round(c.usd * 100) / 100);

/** Every work item the ledger knows, with the sessions that reported it. */
function collectItems(records, { mine, bhItems }) {
  const items = new Map();
  const reported = new Map(); // wt id -> the items it reported
  const at = (key) => {
    if (!items.has(key)) items.set(key, { key, done: null, state: null, stateDay: '', wts: new Set(), bh: [] });
    return items.get(key);
  };
  for (const r of records) {
    if (r.type !== 'work-item' || !mine(r)) continue;
    const it = at(r.item);
    if (r.done && (!it.done || r.done < it.done)) it.done = r.done;
    if (r.state && r.lastDay >= it.stateDay) { it.state = r.state; it.stateDay = r.lastDay; }
    for (const id of r.sessions || []) {
      const wt = low(id);
      it.wts.add(wt);
      if (!reported.has(wt)) reported.set(wt, new Set());
      reported.get(wt).add(r.item);
    }
  }
  for (const b of bhItems) at(`ado:${b.item}`).bh.push(b);
  return { items, reported };
}

/** The local day an item landed, or null. */
function landedDay(it) {
  const hunted = it.bh.filter((b) => b.fixed && b.finishedAt).map((b) => localDay(Date.parse(b.finishedAt))).sort()[0];
  if (hunted) return hunted;
  if (it.done) return localDay(Date.parse(it.done));
  return LANDED_STATES.includes(it.state) ? it.stateDay : null;
}

/** The item's sessions with the share of each that is this item's. */
function sessionsOf(it, { byWt, reported }) {
  const rows = new Map();
  for (const wt of it.wts) for (const s of byWt.get(wt) || []) rows.set(idOf(s), { s, share: 1 / reported.get(wt).size });
  for (const b of it.bh) for (const s of b.workers) rows.set(idOf(s), { s, share: 1 }); // a worker does one item
  return rows;
}

/** The attempts of [it] that were thrown away: `session id -> {from, to, how}`. */
function discardedOf(it, rows, takeovers) {
  const out = new Map();
  for (const e of takeovers.get(it.key) || []) {
    for (const [id, { s }] of rows) {
      if (!s.wtId || low(s.wtId) !== e.session) continue;
      out.set(id, { from: e.from ? priceName(e.from) : modelOf(s), to: e.to ? priceName(e.to) : null, how: 'recorded' });
    }
  }
  for (const b of it.bh) {
    const workers = b.workers.slice().sort((a, c) => (a.start < c.start ? -1 : 1));
    const last = workers[workers.length - 1];
    const to = last ? modelOf(last) : null;
    for (const s of workers.slice(0, -1)) {
      const from = modelOf(s);
      if (!from || !to || from === to || out.has(idOf(s))) continue;
      if (s.wtId && (last.replaces || []).some((id) => low(id) === low(s.wtId))) continue; // handed over, not thrown away
      out.set(idOf(s), { from, to, how: 'bug hunter' });
    }
  }
  return out;
}

function authorOf(authors) {
  if (!authors.size) return UNKNOWN;
  const [model, weight] = [...authors].sort((a, b) => b[1] - a[1])[0];
  return weight >= AUTHOR_SHARE * sum([...authors.values()]) ? model : MIXED;
}

/** What one item took. */
function describe(it, ctx) {
  const rows = sessionsOf(it, ctx);
  const discarded = discardedOf(it, rows, ctx.takeovers);
  const cost = blankCost();
  const orchestration = blankCost();
  const thrown = [];
  const authors = new Map(); // model -> its weight in commits (a pull request with none counts one)
  for (const [id, { s, share }] of rows) {
    const gone = discarded.get(id);
    if (gone) { thrown.push({ ...gone, cost: addCost(blankCost(), s, share) }); continue; }
    const role = roleOf(s, ctx.parents);
    if (role === 'orchestrator') { addCost(orchestration, s, share); continue; }
    addCost(cost, s, share);
    const model = role === 'author' ? modelOf(s) : null;
    if (model) authors.set(model, (authors.get(model) || 0) + Math.max(1, s.made.commits) * share);
  }
  return {
    key: it.key, sessions: rows.size, cost, orchestration, thrown,
    model: authorOf(authors),
    projects: [...rows.values()].map((r) => r.s.project),
    bhRejects: it.bh.length ? sum(it.bh.map((b) => b.rejects)) : null,
  };
}

/** The first counted item up the "caused by" chain of [key], or null. */
function rootCause(key, causes, counted) {
  const seen = new Set([key]);
  let found = null;
  for (let k = causes.get(key); k && !seen.has(k); k = causes.get(k)) {
    seen.add(k);
    if (counted.has(k)) found = k;
  }
  return found;
}

const dayNumber = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86400e3);

function modelRows(fixes, followUpsOf, thrown) {
  const by = new Map();
  const row = (model) => {
    if (!by.has(model)) by.set(model, { model, units: [], usd: [], cost: blankCost(), gone: 0, goneCost: blankCost(), follow: 0, followCost: blankCost(), rejects: [] });
    return by.get(model);
  };
  for (const f of fixes) {
    const r = row(f.model);
    r.units.push(f.cost.units);
    r.usd.push(usdOfCost(f.cost));
    addUp(r.cost, f.cost);
    if (f.bhRejects !== null) r.rejects.push(f.bhRejects);
    for (const u of followUpsOf.get(f.key) || []) { r.follow++; addUp(r.followCost, u.cost); }
  }
  for (const t of thrown) { const r = row(t.from || UNKNOWN); r.gone++; addUp(r.goneCost, t.cost); }
  return [...by.values()].map((r) => {
    const n = r.units.length;
    const all = [r.cost, r.goneCost, r.followCost].reduce(addUp, blankCost());
    const priced = r.usd.filter((x) => x !== null);
    const allUsd = usdOfCost(all);
    return {
      model: r.model, fixes: n, tooFew: n < MIN_N,
      medianUnitsM: n ? M(middle(r.units)) : null, medianUsd: priced.length === n && n ? middle(priced) : null,
      thrownAway: { n: r.gone, unitsM: M(r.goneCost.units) }, followUps: { n: r.follow, unitsM: M(r.followCost.units) },
      allInUnitsM: n ? M(all.units / n) : null, allInUsd: n && allUsd !== null ? Math.round((100 * allUsd) / n) / 100 : null,
      bhFixes: r.rejects.length, bhRejectsPerFix: r.rejects.length ? R1(sum(r.rejects) / r.rejects.length) : null,
    };
  }).sort((a, b) => b.fixes - a.fixes || (a.model < b.model ? -1 : 1));
}

/** Sessions of the window by role and main model, with what they produced. */
function roleRows(sessions, { parents, win, scoper, scope }) {
  const by = new Map();
  for (const s of sessions) {
    if (scope !== 'all' && scoper.scopeOf(s.project) !== scope) continue;
    let units = 0;
    for (const [d, u] of Object.entries(s.byDay || {})) if (d >= win.from && d <= win.to) units += u;
    if (units <= 0) continue;
    const role = roleOf(s, parents);
    const model = modelOf(s) || UNKNOWN;
    const k = `${role}|${model}`;
    if (!by.has(k)) by.set(k, { role, model, sessions: 0, units: 0, commits: 0, prs: new Set() });
    const r = by.get(k);
    r.sessions++;
    r.units += units;
    r.commits += (s.made && s.made.commits) || 0;
    for (const id of (s.made && s.made.prs) || []) r.prs.add(id);
  }
  return [...by.values()].sort((a, b) => b.units - a.units).slice(0, TOP_ROLES)
    .map((r) => ({ role: r.role, model: r.model, sessions: r.sessions, unitsM: M(r.units), commits: r.commits, prs: r.prs.size }));
}

/** @param {object[]} records  folded ledger records, one per Claude session
 *  @param {{win: {from: string, to: string}, want: string|null, scoper: object, scope: string,
 *           bhItems: {item: number, finishedAt: string|null, fixed: boolean, rejects: number, workers: object[]}[]}} o */
function buildLanded(records, { win, want, scoper, scope, bhItems }) {
  const mine = (r) => !want || String(r.origin).toLowerCase() === want;
  const sessions = records.filter((r) => r.type === 'session' && mine(r));
  const byWt = new Map();
  const parents = new Set();
  for (const r of records) if (r.type === 'session' && r.parentWt) parents.add(low(r.parentWt));
  for (const s of sessions) {
    if (!s.wtId) continue;
    if (!byWt.has(low(s.wtId))) byWt.set(low(s.wtId), []);
    byWt.get(low(s.wtId)).push(s);
  }
  const takeovers = new Map(); // item -> its recorded take-overs
  const causes = new Map();    // item -> the item that caused it (the last one recorded)
  const events = records.filter((r) => r.type === 'week').flatMap((r) => r.fixEvents || []).sort((a, b) => (a.t < b.t ? -1 : 1));
  for (const e of events) {
    if (e.kind === 'takeover' && e.session) { if (!takeovers.has(e.ref)) takeovers.set(e.ref, []); takeovers.get(e.ref).push(e); }
    if (e.kind === 'caused-by' && e.by) causes.set(e.ref, e.by);
  }

  const { items, reported } = collectItems(records, { mine, bhItems });
  const ctx = { byWt, reported, parents, takeovers };
  const from = win.from > RECORDED_FROM ? win.from : RECORDED_FROM;
  const counted = new Map();
  let noSessions = 0;
  for (const it of items.values()) {
    const day = landedDay(it);
    if (!day || day < from || day > win.to) continue;
    const d = describe(it, ctx);
    if (!d.sessions) { noSessions++; continue; }
    if (scope !== 'all' && !d.projects.some((p) => scoper.scopeOf(p) === scope)) continue;
    counted.set(it.key, d);
  }

  const followUpsOf = new Map();
  const fixes = [];
  let outside = 0;
  for (const d of counted.values()) {
    const cause = rootCause(d.key, causes, counted);
    if (cause) {
      if (!followUpsOf.has(cause)) followUpsOf.set(cause, []);
      followUpsOf.get(cause).push(d);
      continue;
    }
    if (causes.has(d.key)) outside++; // it fixes something older than what is counted: a fix of its own here
    fixes.push(d);
  }
  const all = [...counted.values()];
  const thrown = all.flatMap((d) => d.thrown.map((t) => ({ ...t, item: d.key })));
  const days = win.to >= RECORDED_FROM ? dayNumber(win.to) - dayNumber(RECORDED_FROM) + 1 : 0;
  return {
    recordedFrom: RECORDED_FROM, days, minDays: MIN_DAYS, tooFew: days < MIN_DAYS, minN: MIN_N,
    fixes: fixes.length, noSessions,
    models: modelRows(fixes, followUpsOf, thrown),
    takeovers: {
      n: thrown.length,
      list: thrown.slice().sort((a, b) => b.cost.units - a.cost.units).slice(0, TOP_TAKEOVERS).map((t) => ({ item: t.item, from: t.from, to: t.to, how: t.how, unitsM: M(t.cost.units) })),
    },
    followUps: { linked: sum([...followUpsOf.values()].map((l) => l.length)), ofOlderWork: outside },
    orchestratorUnitsM: M(sum(all.map((d) => d.orchestration.units))),
    roles: roleRows(sessions, { parents, win, scoper, scope }),
    price: { ...SOURCE },
  };
}

// --- text -------------------------------------------------------------------------------

const cell = (x) => (x === null || x === undefined ? '-' : String(x));

function table(rows, cols) {
  const widths = cols.map(([head, get]) => Math.max(head.length, ...rows.map((r) => cell(get(r)).length)));
  const line = (cells) => `  ${cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ')}`.trimEnd();
  return [line(cols.map((c) => c[0])), ...rows.map((r) => line(cols.map((c) => cell(c[1](r)))))];
}

/** One line saying how much is recorded; the same words on the weekly page. */
function recordedNote(l) {
  return l.tooFew
    ? `${l.days} of ${l.minDays} days recorded since ${l.recordedFrom}: too few, no conclusion can be drawn yet`
    : `recorded since ${l.recordedFrom} (${l.days} days); a model with fewer than ${l.minN} fixes is marked too few`;
}

const enough = (l, r) => (l.tooFew || r.tooFew ? `n=${r.fixes}, too few` : `n=${r.fixes}`);

const thrownText = (x) => (x.n ? `${x.n} (${x.unitsM}M)` : '0');

function renderLanded(l) {
  const o = [`What a landed fix took, by model (${recordedNote(l)}):`];
  if (!l.models.length) o.push('  (no landed work item with a session in this window)');
  else {
    o.push(...table(l.models, [['model', (r) => r.model], ['fixes', (r) => enough(l, r)], ['units M (median)', (r) => r.medianUnitsM], ['list $ (median)', (r) => r.medianUsd],
      ['thrown away', (r) => thrownText(r.thrownAway)], ['follow-ups', (r) => thrownText(r.followUps)], ['all-in M/fix', (r) => r.allInUnitsM], ['all-in $/fix', (r) => r.allInUsd],
      ['BH rejects/fix', (r) => r.bhRejectsPerFix]]));
  }
  o.push(`  A fix is a work item that reached committed, ready for test or done (features count); a model's fixes are those it made at least 80% of the commits of. Cost: the sessions that reported it, orchestrators left out (${l.orchestratorUnitsM}M). All-in adds the model's thrown-away attempts and the follow-ups of its fixes.`);
  if (l.noSessions) o.push(`  ${l.noSessions} more landed with no session in the ledger and are left out.`);
  if (l.followUps.linked || l.followUps.ofOlderWork) o.push(`  Follow-ups: ${l.followUps.linked} folded into the fix that caused them; ${l.followUps.ofOlderWork} fix older work and count as fixes of their own.`);
  if (l.takeovers.n) o.push(`  Taken over (${l.takeovers.n}): ${l.takeovers.list.map((t) => `${t.item} ${cell(t.from)} -> ${cell(t.to)}, ${t.unitsM}M (${t.how})`).join('; ')}`);
  if (l.roles.length) {
    o.push('  sessions by role and model:');
    o.push(...table(l.roles, [['role', (r) => r.role], ['model', (r) => r.model], ['sessions', (r) => r.sessions], ['units M', (r) => r.unitsM], ['commits', (r) => r.commits], ['PRs', (r) => r.prs]]));
  }
  o.push(`  List price per ${l.price.url}, read ${l.price.read}: not what a subscription pays.`);
  return o;
}

module.exports = { RECORDED_FROM, MIN_DAYS, LANDED_STATES, MIXED, UNKNOWN, modelOf, roleOf, buildLanded, renderLanded, recordedNote };
