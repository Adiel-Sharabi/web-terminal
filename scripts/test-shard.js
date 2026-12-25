#!/usr/bin/env node
'use strict';
// One shard of the Playwright suite, balanced by TIME (#810). Playwright's own `--shard`
// balances by test COUNT, and the time sits in a few heavy specs: 27 / 27 / 10 / 14 minutes.
//
//   node scripts/test-shard.js 2/6 [playwright args]   run shard 2 of 6
//   node scripts/test-shard.js --plan 6                print the predicted minutes per shard
//   node scripts/test-shard.js --update <dir>          rewrite the table from a GREEN CI run:
//       gh run download <run id> --pattern 'spec-durations-*' --dir <new empty dir>
//
// The file list is Playwright's own (`--list`), so its testIgnore stays the only filter. A spec
// with no recorded time gets the median and still runs: the table can go stale, never drop a test.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TABLE = process.env.WT_SPEC_TABLE_FILE || path.join(ROOT, 'tests', 'spec-durations.json');
const STALE_SHARE = 0.15;

/// [files] split into [total] lists, longest first onto the emptiest shard. Every file lands in
/// exactly one shard, and the same input gives the same split on every runner (ties by name).
function planShards(files, durations, total) {
  const known = files.map((f) => durations[f]).filter((ms) => ms >= 0).sort((a, b) => a - b);
  const median = known.length ? known[Math.floor(known.length / 2)] : 1;
  const weigh = (f) => (durations[f] >= 0 ? durations[f] : median);
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const shards = Array.from({ length: total }, () => ({ ms: 0, files: [] }));
  for (const f of [...new Set(files)].sort((a, b) => weigh(b) - weigh(a) || byName(a, b))) {
    const s = shards.reduce((least, x) => (x.ms < least.ms || (x.ms === least.ms && x.files.length < least.files.length) ? x : least));
    s.files.push(f);
    s.ms += weigh(f);
  }
  for (const s of shards) s.files.sort(byName);
  return { shards, unmeasured: files.filter((f) => !(durations[f] >= 0)) };
}

/// `2/6` as `{index: 2, total: 6}`, or null.
function parseShard(arg) {
  const m = /^(\d+)\/(\d+)$/.exec(arg || '');
  const [index, total] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  return index >= 1 && index <= total ? { index, total } : null;
}

const playwright = (args, opts) => spawnSync(process.execPath, [require.resolve('@playwright/test/cli'), 'test', ...args],
  { cwd: ROOT, windowsHide: true, ...opts });

/// The files of a `--list --reporter=json` answer, one per top suite. Throws for a test declared in ANOTHER file
/// (a shared helper's): `--test-list` picks by the declaring file, so that test would run in no shard, silently.
function filesOfListing(out) {
  const walk = (suite, file) => {
    for (const s of suite.specs || []) {
      if (s.file !== file) throw new Error(`${file}: "${s.title}" is declared in ${s.file}, so no shard would run it. Declare the test in the spec file.`);
    }
    for (const inner of suite.suites || []) walk(inner, file);
  };
  return out.suites.map((s) => { walk(s, s.file); return s.file; });
}

/// The spec files Playwright would run, as `tests/x.spec.js`, and the folder a test list is relative to.
function listSpecs() {
  const r = playwright(['--list', '--reporter=json'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`playwright --list failed (${r.status}): ${String(r.stderr || r.stdout).slice(0, 2000)}`);
  const out = JSON.parse(r.stdout);
  const rootDir = out.config.rootDir;
  const files = filesOfListing(out).map((f) => path.relative(ROOT, path.resolve(rootDir, f)).split(path.sep).join('/'));
  if (!files.length) throw new Error('playwright --list found no spec files');
  return { files, rootDir };
}

const readTable = () => JSON.parse(fs.readFileSync(TABLE, 'utf8')).ms;
const minutes = (ms) => (ms / 60000).toFixed(1);

function update(dir) {
  const found = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => /spec-durations[^\\/]*\.json$/.test(f));
  if (!found.length) throw new Error(`no spec-durations*.json under ${dir}`);
  const measured = Object.assign({}, ...found.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))));
  // A spec this run did not cover keeps its old time; one that no longer exists leaves the table.
  const old = fs.existsSync(TABLE) ? readTable() : {};
  const ms = {};
  for (const f of listSpecs().files.sort()) {
    const v = measured[f] >= 0 ? measured[f] : old[f];
    if (v >= 0) ms[f] = Math.round(v / 100) * 100;
  }
  fs.writeFileSync(TABLE, `${JSON.stringify({ about: 'CI time per spec file; written by scripts/test-shard.js --update', ms }, null, 1)}\n`);
  console.log(`${Object.keys(ms).length} specs from ${found.length} file(s), ${minutes(Object.values(ms).reduce((a, b) => a + b, 0))} min in all`);
}

function printPlan(plan, only) {
  plan.shards.forEach((s, i) => {
    if (!only || only === i + 1) console.log(`shard ${i + 1}/${plan.shards.length}: ${s.files.length} specs, about ${minutes(s.ms)} min`);
  });
  const total = plan.shards.reduce((a, s) => a + s.files.length, 0);
  if (plan.unmeasured.length > total * STALE_SHARE) {
    console.log(`::warning::${plan.unmeasured.length} of ${total} specs have no recorded time: refresh tests/spec-durations.json (scripts/test-shard.js --update)`);
  }
}

function main(argv) {
  if (argv[0] === '--update' && argv[1]) { update(argv[1]); return 0; }
  if (argv[0] === '--plan' && Number(argv[1]) >= 1) {
    printPlan(planShards(listSpecs().files, readTable(), Number(argv[1])));
    return 0;
  }
  const shard = parseShard(argv[0]);
  if (!shard) { console.error('usage: test-shard.js <i>/<n> [playwright args] | --plan <n> | --update <dir>'); return 2; }
  const { files, rootDir } = listSpecs();
  const plan = planShards(files, readTable(), shard.total);
  printPlan(plan, shard.index);
  const mine = plan.shards[shard.index - 1].files;
  if (!mine.length) { console.error(`shard ${argv[0]} has no specs`); return 2; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-shard-'));
  try {
    const list = path.join(dir, 'list.txt');
    fs.writeFileSync(list, `${mine.map((f) => path.relative(rootDir, path.join(ROOT, f)).split(path.sep).join('/')).join('\n')}\n`);
    const r = playwright(['--test-list', list, ...argv.slice(1)], { stdio: 'inherit' });
    if (r.status === null) console.error(`playwright did not finish: ${r.error ? r.error.message : r.signal}`);
    return r.status === null ? 1 : r.status;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { planShards, parseShard, filesOfListing, listSpecs, readTable };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
