'use strict';
// --- The effort level each model call ran at (#998) -----------------------------------------
//
// THE SOURCE IS THE TRANSCRIPT. Claude writes `effort` on every assistant line, main and subagent alike. Measured
// on one machine (58,806 calls of 6 days, CLI 2.1.352 to 2.1.358): every call has it, a subagent's equals the level
// in its own `.meta.json` wherever that names one, and after `/effort` in the middle of a session the next call
// carries the new level. The other two are not a record of what ran: settings.json says what a NEW session starts
// with (a general level, overridden per model, and a cloud session or a subagent has its own), and the status line
// shows only the main session's level at this moment.
//
// A call whose line names no level is "unknown": it is counted as that, and never guessed from the settings.
//
// Pure. HOT-RELOAD ONLY: never required by pty-worker.js.

const UNKNOWN = 'unknown';
const MIXED = 'mixed';
/** A session's level is the one that at least this much of its own work ran at; else it is "mixed". */
const MAIN_SHARE = 0.8;
const LEVEL_RE = /^[a-z]{2,16}$/;
/** The order levels are listed in; one this build does not know comes after them, "mixed" and "unknown" last. */
const ORDER = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

const R1 = (x) => Math.round(x * 10) / 10;
const M = (x) => R1(x / 1e6);
const rankOf = (level) => (level === UNKNOWN ? 99 : level === MIXED ? 98 : ORDER.includes(level) ? ORDER.indexOf(level) : 50);
const byLevel = (a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b);

/** The level a transcript line [o] ran at, or "unknown". */
const levelOf = (o) => (o && typeof o.effort === 'string' && LEVEL_RE.test(o.effort) ? o.effort : UNKNOWN);

/** Adds up a session's calls by model and level: `{model: {level: {calls, units, main}}}`, `main` = the units of the
 *  session's own calls, without its subagents'. */
function createEffortTally() {
  const models = new Map();
  return {
    add({ model, effort, units, main }) {
      if (!models.has(model)) models.set(model, new Map());
      const levels = models.get(model);
      if (!levels.has(effort)) levels.set(effort, { calls: 0, units: 0, main: 0 });
      const e = levels.get(effort);
      e.calls++; e.units += units;
      if (main) e.main += units;
    },
    value: () => Object.fromEntries([...models].map(([model, levels]) => [model,
      Object.fromEntries([...levels].map(([level, e]) => [level, { calls: e.calls, units: Math.round(e.units), main: Math.round(e.main) }]))])),
  };
}

/** Every `[model, level, {calls, units, main}]` of session record [r]. One written before the level was kept, or by a
 *  source that does not say it, has its models under "unknown". */
function effortsOf(r) {
  if (r.efforts) return Object.entries(r.efforts).flatMap(([model, levels]) => Object.entries(levels).map(([level, e]) => [model, level, e]));
  return Object.entries(r.models || {}).map(([model, v]) => [model, UNKNOWN, { calls: v.calls || 0, units: v.units || 0, main: v.units || 0 }]);
}

/** The level of a tally `level -> units`: the one with MAIN_SHARE of it, else "mixed"; "unknown" for none. */
function mostOf(tally) {
  const total = [...tally.values()].reduce((n, u) => n + u, 0);
  if (!(total > 0)) return UNKNOWN;
  const [level, units] = [...tally].sort((a, b) => b[1] - a[1])[0];
  return units >= MAIN_SHARE * total ? level : MIXED;
}

/** The level the session's OWN work ran at (its subagents have theirs). */
function mainEffortOf(r) {
  const tally = new Map();
  for (const [, level, e] of effortsOf(r)) tally.set(level, (tally.get(level) || 0) + (e.main || 0));
  return mostOf(tally);
}

/** The level the worker sessions of one bug-hunter item ran at, each weighed by its units. */
function workersEffort(workers) {
  const tally = new Map();
  for (const s of workers) tally.set(mainEffortOf(s), (tally.get(mainEffortOf(s)) || 0) + (s.units || 0));
  return mostOf(tally);
}

/** The window's units by level. `add(r, f)`: session record [r], [f] = its share inside the window. */
function createEffortReport() {
  const pairs = new Map();  // `model|level` -> {model, effort, units, calls, sessions}
  const levels = new Map(); // level -> {units, calls, sessions}: a session counts under its main level
  const at = (map, key, init) => { if (!map.has(key)) map.set(key, { units: 0, calls: 0, sessions: 0, ...init }); return map.get(key); };
  return {
    add(r, f) {
      for (const [model, effort, e] of effortsOf(r)) {
        const p = at(pairs, `${model}|${effort}`, { model, effort });
        p.units += e.units * f; p.calls += e.calls * f; p.sessions++;
        const l = at(levels, effort);
        l.units += e.units * f; l.calls += e.calls * f;
      }
      at(levels, mainEffortOf(r)).sessions++;
    },
    /** [total]: the window's units; [bhRows]: the bug hunter's items, each with `effort`, `fixed`, `firstPass`; [minN]: under it, "too few". */
    result(total, bhRows, minN) {
      const pct = (u) => (total > 0 ? Math.round((1000 * u) / total) / 10 : 0);
      const row = (x) => ({ unitsM: M(x.units), sharePct: pct(x.units), calls: Math.round(x.calls), sessions: x.sessions });
      const fixed = bhRows.filter((r) => r.fixed);
      return {
        levels: [...levels].sort((a, b) => byLevel(a[0], b[0])).map(([effort, x]) => ({ effort, ...row(x) })),
        rows: [...pairs.values()].sort((a, b) => b.units - a.units).map((x) => ({ model: x.model, effort: x.effort, ...row(x) })),
        bugHunter: [...new Set(fixed.map((r) => r.effort))].sort(byLevel).map((effort) => {
          const mine = fixed.filter((r) => r.effort === effort);
          const first = mine.filter((r) => r.firstPass).length;
          return { effort, fixed: mine.length, firstPass: first, firstPassYieldPct: Math.round((1000 * first) / mine.length) / 10, tooFew: mine.length < minN };
        }),
      };
    },
  };
}

const NOTE = 'A level is what each call ran at, as Claude wrote it; "unknown" is a call that names none, or a record from before it was kept. '
  + '"Mixed": no level had 80% of it. A level is not compared at equal work or on the same model, so a difference is a lead, not proof.';

/** The effort lines of the text report; [landed] is the report's, for what a landed fix took by level. */
function renderEffort(e, landed) {
  if (!e) return ['Effort level: not reported (a server older than 1.216.0)'];
  const o = ['By effort level (sessions: under the level of their own work):'];
  const line = (name, x) => `  ${name.padEnd(28)}${String(x.unitsM).padStart(8)}M ${String(x.sharePct).padStart(5)}%  ${String(x.calls).padStart(7)} calls  ${x.sessions} sessions`;
  for (const x of e.levels) o.push(line(x.effort, x));
  o.push('By model and effort level (sessions: every one that used the pair):');
  for (const x of e.rows) o.push(line(`${x.model} ${x.effort}`, x));
  const few = (t) => (t ? ', too few' : '');
  if (e.bugHunter.length) o.push(`Bug hunter first-pass by effort level: ${e.bugHunter.map((x) => `${x.effort} ${x.firstPassYieldPct}% (n=${x.fixed}${few(x.tooFew)})`).join('; ')}`);
  if (landed && landed.efforts && landed.efforts.length) {
    o.push('Units per finished item by effort level (median; then all-in: with thrown-away attempts and follow-ups):');
    for (const x of landed.efforts) o.push(`  ${x.effort.padEnd(16)} ${x.medianUnitsM ?? '-'}M  all-in ${x.allInUnitsM ?? '-'}M per landed fix  (n=${x.fixes}${few(landed.tooFew || x.tooFew)})`);
  }
  o.push(`  ${NOTE}`);
  return o;
}

module.exports = { UNKNOWN, MIXED, MAIN_SHARE, NOTE, levelOf, createEffortTally, effortsOf, mainEffortOf, workersEffort, createEffortReport, renderEffort, byLevel };
