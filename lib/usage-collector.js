'use strict';
// --- The fleet usage ledger's collector: transcripts -> session records (#529) --------------
//
// Scripts only; never a model. The cost rules, because the transcripts are GIGABYTES:
//   - a session is re-read only when its files changed (a `size:mtime` signature per session);
//   - a session still being written is re-read at most every REEMIT_MS (2 h), and once it has
//     been quiet for FINAL_QUIET_MS (1 h) a final version is read - so a 50 MB transcript is not
//     re-summarised every half hour;
//   - one pass has a time budget; what is left waits for the next pass (a first backfill of weeks of
//     transcripts takes several), newest sessions first;
//   - a new record is written only when the summary actually changed.
// The reading runs in a worker thread (lib/usage-collector-worker.js): a transcript scan must never
// stall the server's event loop. This file holds the rules and the scan itself, so they are testable
// without a thread.
//
// Never in a record: prompt text, tool output. Names are the web-terminal session names the UI
// already shows.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const { wanted, createSessionAccumulator, isHeadless } = require('./usage-session');
const { NONE, projectKey, namedProject } = require('./usage-project');

const REEMIT_MS = 2 * 60 * 60e3;
const FINAL_QUIET_MS = 60 * 60e3;
const DEFAULT_BUDGET_MS = 90e3;

// --- what to read ----------------------------------------------------------------------

/** The session transcripts under `<claudeDir>/projects`: `sid -> { main, subs, sig, mtimeMs }`. A
 *  session's signature changes when any of its files does. Subagent files with no main transcript
 *  beside them are not sessions we can place (no cwd), so they are left out. [skipDirs]: the project folder
 *  name of a folder nothing under which is a session of this machine (#997: a cloud session's transcript, while it is read). */
function listSessions(claudeDir, fsx = fs, skipDirs = []) {
  const root = path.join(claudeDir, 'projects');
  const out = new Map();
  let dirs;
  try { dirs = fsx.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory() || skipDirs.some((p) => `${d.name}-`.toLowerCase().startsWith(`${p}-`.toLowerCase()))) continue;
    const pdir = path.join(root, d.name);
    let ents;
    try { ents = fsx.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const sid = e.name.slice(0, -'.jsonl'.length);
      let st;
      try { st = fsx.statSync(path.join(pdir, e.name)); } catch { continue; }
      const main = { path: path.join(pdir, e.name), size: st.size, mtimeMs: Math.round(st.mtimeMs) };
      const subs = [];
      const sdir = path.join(pdir, sid, 'subagents');
      let sents = [];
      try { sents = fsx.readdirSync(sdir); } catch { /* no subagents */ }
      for (const n of sents) {
        if (!/^agent-.+\.jsonl$/.test(n)) continue;
        try {
          const s = fsx.statSync(path.join(sdir, n));
          subs.push({ path: path.join(sdir, n), agent: n.slice(0, -'.jsonl'.length), size: s.size, mtimeMs: Math.round(s.mtimeMs) });
        } catch { /* gone */ }
      }
      const mtimeMs = Math.max(main.mtimeMs, ...subs.map((s) => s.mtimeMs));
      const sig = `${main.size}:${main.mtimeMs}|${subs.length}:${subs.reduce((n, s) => n + s.size, 0)}:${Math.max(0, ...subs.map((s) => s.mtimeMs))}`;
      out.set(sid, { main, subs, sig, mtimeMs });
    }
  }
  return out;
}

/** Should this session be read now? [known] is what the main thread remembers of it:
 *  `{sig, at, final}` (`at` = ms of the last record written, `final` = the quiet-hour version is out).
 *  Pure. */
function shouldScan({ known, sig, mtimeMs, now }) {
  if (!known) return true;
  if (known.sig === sig) return false;
  const quiet = now - mtimeMs >= FINAL_QUIET_MS;
  if (quiet) return true;                        // a final version (or the first one after a resume went quiet)
  return now - (known.at || 0) >= REEMIT_MS;     // still growing: not more often than every 2 h
}

// --- reading one session ---------------------------------------------------------------

async function eachLine(file, fn, fsx = fs) {
  const rl = readline.createInterface({ input: fsx.createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!wanted(line)) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      fn(o);
    }
  } finally { rl.close(); }
}

function agentTypeOf(file, fsx = fs) {
  try {
    const meta = JSON.parse(fsx.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return typeof meta.agentType === 'string' && meta.agentType ? meta.agentType.slice(0, 40) : 'unknown';
  } catch { return 'unknown'; }
}

/** The summary of one listed session (lib/usage-session.js), plus its `project`. A transcript that
 *  cannot be read answers null: the pass leaves the session as it was and tries again later. */
async function summarizeSession(listed, { activeGapMs, projectCache, dirs, fsx = fs } = {}) {
  const acc = createSessionAccumulator({ activeGapMs });
  try {
    await eachLine(listed.main.path, (o) => acc.main(o), fsx);
    for (const s of listed.subs) {
      const type = agentTypeOf(s.path, fsx);
      await eachLine(s.path, (o) => acc.sub(o, type, s.agent), fsx);
    }
  } catch { return null; }
  const summary = acc.finish();
  if (!summary) return { empty: true };
  summary.project = projectKey(summary.cwd, { fsx, cache: projectCache, dirs });
  // #679: a session that started outside any repository takes the one its tool calls named most; one that started
  // inside a repository keeps that one. The paths are read here and go no further: only the key is kept.
  if (summary.project === NONE) summary.project = namedProject(acc.named(), { fsx, dirs });
  return summary;
}

/** One pass over the transcripts: every session the rules say to read, newest first, until
 *  [budgetMs] is spent. Resolves `{ sessions: [{sid, sig, mtimeMs, summary|null, empty?}], left }`
 *  where `left` is how many were due but not reached. */
async function scanTranscripts({ claudeDir, known = {}, now = Date.now(), budgetMs = DEFAULT_BUDGET_MS, activeGapMs, projectCache = new Map(), dirCache = new Map(), skipDirs = [], fsx = fs, clock = Date.now }) {
  const listed = listSessions(claudeDir, fsx, skipDirs);
  const due = [];
  for (const [sid, l] of listed) if (shouldScan({ known: known[sid], sig: l.sig, mtimeMs: l.mtimeMs, now })) due.push([sid, l]);
  due.sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
  const started = clock();
  const sessions = [];
  let i = 0;
  for (; i < due.length; i++) {
    if (clock() - started >= budgetMs) break;
    const [sid, l] = due[i];
    const summary = await summarizeSession(l, { activeGapMs, projectCache, dirs: dirCache, fsx });
    if (summary && summary.empty) sessions.push({ sid, sig: l.sig, mtimeMs: l.mtimeMs, summary: null, empty: true });
    else if (summary) sessions.push({ sid, sig: l.sig, mtimeMs: l.mtimeMs, summary });
  }
  return { sessions, left: due.length - i };
}

// --- turning a summary into a record -----------------------------------------------------

// The name a Bug Hunter worker session carries: "BH worker #<id>" (the first hunter), "BH1A worker #<id>"
// (1A) and "BH2A worker #<id>" (2A). Reading only the first left every 1A/2A worker in another class:
// no item got a worker session or tokens, and the bh-worker totals held nothing from 1A or 2A.
const BH_WORKER_RE = /^BH(?:1A|2A)? worker #(\d+)/i;

/** A session already recorded whose web-terminal [name] reads as a bug-hunter worker but was recorded
 *  under another class (its name was not understood when it was read): it is read once more, though its
 *  transcript did not change. [prev] is the main thread's memory of it `{hash, cls}`. Pure. */
function needsReclass({ prev, name }) {
  return Boolean(prev && prev.hash && prev.cls !== 'bh-worker' && BH_WORKER_RE.test(name || ''));
}

/** The revision of the rule that reads a session's entrypoint (#597). A recorded session whose state
 *  entry does not carry it was classed before the entrypoint was read. */
const ENTRYPOINT_REV = 1;
/** The classes a headless entrypoint takes over: the ones decided from web-terminal links alone. A
 *  session recorded under any other class (a bug hunter, a first-prompt class) is not changed by it. */
const ENTRYPOINT_CLASSES = new Set(['interactive', 'handoff', 'child']);

/** A session already recorded, under a class the entrypoint can change, before the entrypoint was
 *  read: it is read once more, though its transcript did not change, so a headless one is re-classed.
 *  [prev] is the main thread's memory of it `{hash, cls, ev}`. Pure. */
function needsEntrypointRead({ prev }) {
  return Boolean(prev && prev.hash && prev.ev !== ENTRYPOINT_REV && (!prev.cls || ENTRYPOINT_CLASSES.has(prev.cls)));
}

/** The revision of what a session record counts: 1 for "How I work" (#611: card answers, questions asked,
 *  check-ins per week), 2 for #634 (prompts, corrections and peak context per week), 3 for #632 (each model's
 *  tokens, the main transcript's models, commits and pull requests). A recorded session whose state entry does
 *  not carry it is read once more, and the record says it with `hw`. */
const HOW_REV = 3;
/** [prev] is the main thread's memory of a session `{hash, hv}`. Pure. */
function needsHowRead({ prev }) {
  return Boolean(prev && prev.hash && prev.hv !== HOW_REV);
}

/** The revision of what a session record says about its context (#630: cache reads and writes per band, cold
 *  starts, the size of tool results). A recorded session whose state entry does not carry it is read once more. */
const CONTEXT_REV = 1;
/** [prev] is the main thread's memory of a session `{hash, cv}`. Pure. */
function needsContextRead({ prev }) {
  return Boolean(prev && prev.hash && prev.cv !== CONTEXT_REV);
}

/** The revision of what a session record says about its wake-ups (#680: the cause of each, whether the woken turn changed
 *  anything, the idle time before it). A recorded session whose state entry does not carry it is read once more; its wake-up
 *  totals do not move, only its automatic count (a task notification or a usage-freeze notice is no typed prompt) and the new map. */
const WAKE_REV = 1;
/** [prev] is the main thread's memory of a session `{hash, wv}`. Pure. */
function needsWakeRead({ prev }) {
  return Boolean(prev && prev.hash && prev.wv !== WAKE_REV);
}

/** The revision of what a session record says about effort (#998: calls and units per model and effort level). A recorded
 *  session whose state entry does not carry it is read once more. */
const EFFORT_REV = 1;
/** [prev] is the main thread's memory of a session `{hash, xv}`. Pure. */
function needsEffortRead({ prev }) {
  return Boolean(prev && prev.hash && prev.xv !== EFFORT_REV);
}

/** The revision of the rule that gives a session its project (#679: a session that started outside a repository takes
 *  the one its tool calls named most). A session recorded with NO project whose state entry does not carry it is read once
 *  more; one recorded under a project is not (starting inside a repository is unchanged). */
const PROJECT_REV = 1;
/** [prev] is the main thread's memory of a session `{hash, pv}`, [project] the project its record says. Pure. */
function needsProjectRead({ prev, project }) {
  return Boolean(prev && prev.hash && prev.pv !== PROJECT_REV && project === NONE);
}

/** The revision of what an inventory record says (#679: the family of each project). The inventory is read once a day,
 *  and once more when its state does not carry this. */
const FAMILY_REV = 1;

/** The ledger's class of a session. Order: bug-hunter worker, bug-hunter orchestrator, what the
 *  first prompt says it is (pr-review, pipeline-check, continued, wt-automation, slash), headless (a
 *  script ran it: `claude -p` / the Agent SDK, by entrypoint; it comes before hand-off and child because a
 *  nested `claude -p` inherits its parent's web-terminal link), a hand-off successor, a child, else an
 *  interactive session. `remote` (a Remote Control session: claude.ai, the phone app or Claude Duet types into it,
 *  found by the `bridge-session` line Claude writes) comes right after the bug hunter: who drives it decides,
 *  whatever its first prompt looks like. */
function classOf({ facts, wt, isOrchestrator }) {
  const w = wt || {};
  if (BH_WORKER_RE.test(w.name || '')) return 'bh-worker';
  if (isOrchestrator || (facts && facts.startsBugHunter)) return 'bh-orchestrator';
  if (facts && facts.remote) return 'remote';
  if (facts && facts.firstClass && !['human', 'duet-start'].includes(facts.firstClass)) return facts.firstClass;
  if (facts && isHeadless(facts.entrypoint)) return 'headless';
  if (Array.isArray(w.replaces) && w.replaces.length) return 'handoff';
  if (w.parentId) return 'child';
  return 'interactive';
}

function bhOf(cls, wt) {
  if (cls === 'bh-worker') { const m = BH_WORKER_RE.exec((wt && wt.name) || ''); return { item: Number(m[1]), role: 'worker' }; }
  if (cls === 'bh-orchestrator') return { item: null, role: 'orchestrator' };
  return null;
}

/** The web-terminal sessions that started bug-hunter workers: a session whose id or name is in
 *  this set is an orchestrator. [entries] are agent-session map entries (lib/usage-agent-sessions.js). */
function orchestratorKeys(entries) {
  const s = new Set();
  for (const e of entries) {
    if (!BH_WORKER_RE.test(e.name || '')) continue;
    if (e.parentId) s.add(String(e.parentId).toLowerCase());
    if (e.spawnedBy) s.add(String(e.spawnedBy).toLowerCase());
  }
  return s;
}

/** The draft of a `session` record (the store stamps origin, seq, at). [entry] is the agent-session
 *  map entry of this Claude session, or null when no hook ever named it. */
function buildSessionRecord({ origin, sid, summary, entry, orchestrators = new Set() }) {
  const wt = entry ? { name: entry.name, parentId: entry.parentId, replaces: entry.replaces, spawnedBy: entry.spawnedBy } : null;
  const isOrchestrator = Boolean(entry) && (orchestrators.has(String(entry.wtId).toLowerCase()) || (entry.name ? orchestrators.has(String(entry.name).toLowerCase()) : false));
  const cls = classOf({ facts: summary.facts, wt, isOrchestrator });
  const { facts, ...rest } = summary; // eslint-disable-line no-unused-vars
  return {
    type: 'session', key: `${origin}|${sid}`, sid,
    start: rest.start, end: rest.end, project: rest.project, branch: rest.branch || undefined,
    wtId: entry ? entry.wtId : null, name: entry ? entry.name || null : null,
    parentWt: entry ? entry.parentId || null : null, spawnedBy: entry ? entry.spawnedBy || null : null, replaces: entry && entry.replaces ? entry.replaces : undefined,
    cls, bh: bhOf(cls, wt),
    tok: rest.tok, units: rest.units, models: rest.models, sub: rest.sub, prompts: rest.prompts, wakes: rest.wakes,
    time: rest.time, compactions: rest.compactions, peakCtx: rest.peakCtx, byDay: rest.byDay, quality: rest.quality,
    weekly: rest.weekly, mainModels: rest.mainModels, made: rest.made, opusMain: rest.opusMain,
    ctxBands: rest.ctxBands, cold: rest.cold, toolOut: rest.toolOut, efforts: rest.efforts,
    hw: HOW_REV,
  };
}

/** A stable fingerprint of a draft: when it equals the last one written, nothing is written. The
 *  parts that move with the session's identity (name, class) are in it, so a rename or a later
 *  attribution is a change. */
function hashOf(draft) {
  return crypto.createHash('sha1').update(JSON.stringify(draft)).digest('hex').slice(0, 16);
}

module.exports = {
  REEMIT_MS, FINAL_QUIET_MS, DEFAULT_BUDGET_MS, BH_WORKER_RE, ENTRYPOINT_REV, ENTRYPOINT_CLASSES, HOW_REV, CONTEXT_REV, WAKE_REV, PROJECT_REV, FAMILY_REV, EFFORT_REV, needsEffortRead, needsProjectRead, needsReclass, needsEntrypointRead, needsHowRead, needsContextRead, needsWakeRead,
  listSessions, shouldScan, summarizeSession, scanTranscripts, classOf, bhOf, orchestratorKeys, buildSessionRecord, hashOf,
};
