#!/usr/bin/env node
'use strict';
// Record one code review's findings (#612) for the weekly retrospective:
//   node scripts/review-log.js --ref '#612' --reviewer opus --must 1 --should 2 --nit 3 --fixed 5 [--pr 613] [--round 2]
// Run it after the final review of a change, from any repo: `--repo` defaults to the
// current checkout's folder name. One line goes to the web-terminal production checkout's
// logs/reviews.jsonl (`WT_REVIEWS_FILE` redirects it). Counts only, never the findings' text.
//
// An automated reviewer records each of its RUNS the same way (#631); `--outcome` marks it:
//   node scripts/review-log.js --reviewer pre-pr --outcome READY --ref ado:123 --diff <hash> --must 0 --nit 2 \
//     --passes 3 --chunks 1 --tokens in,out,cacheRead,cacheWrite,cacheWrite1h --repo name [--pr 12]
const path = require('path');
const { execFileSync } = require('child_process');
const ops = require('../lib/usage-ops');
const { appendRecord } = require('../lib/usage-log');

const KEYS = ['ref', 'pr', 'repo', 'reviewer', 'round', 'must', 'should', 'nit', 'fixed', 'outcome', 'diff', 'passes', 'chunks', 'tokens'];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z]+)$/.exec(argv[i]);
    if (!m || !KEYS.includes(m[1]) || i + 1 >= argv.length) return { error: `unknown or empty argument: ${argv[i]}` };
    out[m[1]] = argv[++i];
  }
  return { args: out };
}

function repoName() {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const name = path.basename(top);
    // A worktree folder (wt-612) is not the repo's name: ask for the common dir's parent.
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return path.basename(common) === '.git' ? path.basename(path.dirname(common)) : name;
  } catch { return null; }
}

function main() {
  const p = parseArgs(process.argv.slice(2));
  if (p.error) { console.error(`review-log: ${p.error}`); process.exit(2); }
  const args = { ...p.args };
  if (!args.repo) { const r = repoName(); if (r && /^[\w.-]{1,40}$/.test(r)) args.repo = r; }
  const rec = ops.reviewRecord(args, Date.now());
  if (rec.error) { console.error(`review-log: ${rec.error}`); process.exit(2); }
  const file = process.env.WT_REVIEWS_FILE || path.join(ops.mainLogsDir(path.join(__dirname, '..')), 'reviews.jsonl');
  appendRecord(file, rec); // bounded, best effort: a failed write is reported on stderr
  console.log(rec.event === 'review-run'
    ? `review-log: ${rec.ref || 'no item'} ${rec.reviewer}: ${rec.outcome}, ${rec.must} blocking, ${rec.units === null ? 'units unknown' : `${rec.units} units`}`
    : `review-log: ${rec.ref} ${rec.reviewer}: ${rec.findings} finding(s), ${rec.fixed} fixed (${rec.verdict})`);
}

if (require.main === module) main();
module.exports = { parseArgs };
