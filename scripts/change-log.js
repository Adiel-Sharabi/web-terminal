#!/usr/bin/env node
'use strict';
// Record a change made to move a usage or quality figure (#638), so the weekly retrospective can show
// what it did. Run it from any repo; `--repo` defaults to the current checkout's name.
//
//   add    --ref '#630' --kind behaviour|definition --title 'what changed, in plain words'
//          [--metric id[=value before]]... [--figure 'name[=value before]']...
//          [--baseline-week <Monday>] [--expect up|down] [--review-after <date>] [--machines a,b|all]
//   live   --ref '#630' [--at <time>] [--pr N] [--machines a,b|all]
//   revert --ref '#630' [--at <time>]
//   review --ref '#630' --verdict worked|no-effect|worse|cannot-tell [--metric id=value]... [--figure 'name=value']...
//   list   [--json]
//
// `--metric` names a figure the report computes (`list` prints the ids); `--figure` one it does not.
// `--part word` tells apart two changes under one issue. `add` again to correct a record.
// One line goes to the web-terminal production checkout's logs/changes.jsonl (`WT_CHANGES_FILE`
// redirects it) and reaches the other machines through the usage ledger. Titles and figures only.
const fs = require('fs');
const path = require('path');
const ops = require('../lib/usage-ops');
const changeLog = require('../lib/usage-changes');
const retro = require('../lib/usage-retro');
const { weekOf } = require('../lib/usage-week');
const { createUsageStore } = require('../lib/usage-store');

const FLAGS = { ref: 'ref', repo: 'repo', part: 'part', kind: 'kind', title: 'title', pr: 'pr', machines: 'machines', expect: 'expect', at: 'at', verdict: 'verdict', 'baseline-week': 'baselineWeek', 'review-after': 'reviewAfter' };
const SWITCHES = ['json', 'force'];
const KNOWN = [...retro.METRICS, ...retro.WATCHED];

/** `{action, args}` or `{error}`. `--metric` and `--figure` repeat; each is `name[=number]`. */
function parseArgs(argv) {
  const [action, ...rest] = argv;
  const args = { figures: [] };
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z-]+)$/.exec(rest[i]);
    const name = m && m[1];
    if (name && SWITCHES.includes(name)) { args[name] = true; continue; }
    if (!name || !(Object.hasOwn(FLAGS, name) || name === 'metric' || name === 'figure') || i + 1 >= rest.length) return { error: `unknown or empty argument: ${rest[i]}` };
    const v = rest[++i];
    if (name === 'metric' || name === 'figure') {
      const cut = v.lastIndexOf('=');
      const what = cut < 0 ? v : v.slice(0, cut);
      const base = cut < 0 ? undefined : v.slice(cut + 1);
      if (name === 'metric' && !KNOWN.some((k) => k.id === what)) return { error: `${what} is not a figure the report computes (see: list); name another one with --figure` };
      args.figures.push({ ...(name === 'metric' ? { id: what } : { label: what }), ...(base === undefined ? {} : { base }) });
    } else args[FLAGS[name]] = v;
  }
  return { action, args };
}

/** Every change event this machine knows: its own log and what the ledger holds from any machine. */
function knownEvents(file, ledger) {
  let lines = [];
  for (const f of [`${file}.1`, file]) {
    let raw = '';
    try { raw = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    lines = lines.concat(raw.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
  }
  const store = createUsageStore({ dir: ledger, origin: 'reader', readOnly: true });
  return { own: lines, all: [...lines, ...changeLog.eventsOf(store.records())] };
}

/** The recorded change `--ref` (with `--repo`, `--part` when given) names: `{change}`, `{change: null}` when
 *  none is known, or `{error}` when several are. A bare `#N` is one repo's: [here] (the current checkout's)
 *  unless `--repo` says otherwise; `ado:N` and `owner/repo#N` need no repo. */
function find(changes, args, here) {
  const ref = String(args.ref || '');
  let hits = changes.filter((c) => c.ref === ref && (!args.part || c.part === args.part));
  if (ref.startsWith('#')) {
    if (args.repo) {
      if (hits.length && hits.every((c) => !c.repo)) return { error: `${ref} is recorded with no repo: leave --repo out` };
      hits = hits.filter((c) => c.repo === args.repo);
    }
    else if (hits.length) {
      const own = hits.filter((c) => c.repo && c.repo === here);
      const none = hits.filter((c) => !c.repo);
      if (!own.length && !none.length) return { error: `${ref} is recorded for ${[...new Set(hits.map((c) => c.repo))].join(', ')}, not for this checkout: say which with --repo` };
      hits = own.length ? own : none;
    }
  }
  // no --part names the change recorded without one, when there is such
  if (!args.part && hits.some((c) => !c.part)) hits = hits.filter((c) => !c.part);
  if (hits.length > 1) return { error: `${args.ref} names ${hits.length} changes: say which with --repo or --part` };
  return { change: hits[0] || null };
}

function list(changes, json) {
  if (json) { process.stdout.write(`${JSON.stringify(changes, null, 2)}\n`); return; }
  if (!changes.length) console.log('change-log: no changes recorded');
  for (const c of changes) {
    const when = c.status === 'planned' ? '' : ` ${(c.revertedAt || c.liveAt).slice(0, 10)}`;
    console.log(`${c.ref}${c.part ? ` [${c.part}]` : ''}  ${c.status}${when}  ${c.kind || '?'}  ${c.title || '(its record has not arrived)'}${c.verdict ? `  verdict: ${c.verdict}` : ''}`);
    for (const f of c.figures) console.log(`    ${f.id || f.label}${f.base === undefined ? '' : ` = ${f.base}`}`);
  }
  console.log(`\nfigures the report computes: ${KNOWN.map((k) => k.id).join(', ')}`);
}

function fail(message) {
  console.error(`change-log: ${message}`);
  process.exit(2);
}

function main() {
  const p = parseArgs(process.argv.slice(2));
  if (p.error) fail(p.error);
  const { action, args } = p;
  const logs = ops.mainLogsDir(path.join(__dirname, '..'));
  const file = process.env.WT_CHANGES_FILE || path.join(logs, 'changes.jsonl');
  const known = knownEvents(file, process.env.WT_FLEET_USAGE_DIR || path.join(logs, 'usage'));
  const changes = changeLog.foldChanges(known.all);
  if (action === 'list') return list(changes, args.json);

  const here = () => { const r = ops.repoName(process.cwd()); return r && /^[\w.-]{1,40}$/.test(r) ? r : undefined; };
  const fields = { ...args };
  if (action === 'add') {
    if (!fields.repo) fields.repo = here();
  } else {
    const found = find(changes, args, here());
    if (found.error) fail(found.error);
    if (found.change) {
      // exactly the recorded change's, none included: any other makes a second change with no title
      fields.repo = found.change.repo;
      fields.part = found.change.part;
    } else if (args.force) {
      if (!fields.repo) fields.repo = here();
    } else {
      fail(`no change recorded for ${args.ref}: add it first (one recorded on another machine arrives with the next sync; --force records this anyway)`);
    }
  }
  const rec = ops.changeRecord(action, fields, Date.now());
  if (rec.error) fail(rec.error);
  const week = weekOf(rec.t);
  if (known.own.filter((l) => weekOf(l.t) === week).length >= ops.MAX_WEEK_CHANGES) fail(`this machine already holds ${ops.MAX_WEEK_CHANGES} change events this week, the most a week's record carries`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
  const said = { add: `recorded (${rec.kind}, ${rec.figures ? rec.figures.length : 0} figure(s))`, live: `live from ${rec.at}`, revert: `reverted at ${rec.at}`, review: `reviewed: ${rec.verdict}` };
  console.log(`change-log: ${rec.ref} ${said[action]}`);
  return undefined;
}

if (require.main === module) main();
module.exports = { parseArgs, find };
