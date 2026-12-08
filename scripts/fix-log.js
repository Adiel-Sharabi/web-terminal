#!/usr/bin/env node
'use strict';
// Record what a fix took (#632), for the usage report's "landed by model" figures. From any repo:
//
//   node scripts/fix-log.js takeover  --ref '#12' --session <id|me> [--from sonnet-5-5] [--to opus-5-5]
//       An attempt at the item was thrown away and another model took it over. --session names the
//       ATTEMPT THAT WAS THROWN AWAY (a web-terminal session id; `me` = this one, giving up).
//   node scripts/fix-log.js caused-by --ref '#15' --by '#12'
//       Item #15 fixes something that #12's change broke.
//
// `#N` is the issue of the current checkout's GitHub origin; elsewhere say owner/repo#N or ado:N.
// One line goes to the web-terminal production checkout's logs/fix-events.jsonl
// (`WT_FIX_EVENTS_FILE` redirects it). Item keys, ids and model names only, never a title or a reason.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ops = require('../lib/usage-ops');
const { globalKey, parseOrigin } = require('../lib/session-brief');

const KEYS = ['ref', 'by', 'session', 'from', 'to'];

function parseArgs(argv) {
  const [kind, ...rest] = argv;
  if (!ops.FIX_KINDS.includes(kind)) return { error: `usage: fix-log.js ${ops.FIX_KINDS.join('|')} --ref <item> ...` };
  const args = { kind };
  for (let i = 0; i < rest.length; i += 2) {
    const m = /^--([a-z]+)$/.exec(rest[i]);
    if (!m || !KEYS.includes(m[1]) || i + 1 >= rest.length) return { error: `unknown or empty argument: ${rest[i]}` };
    args[m[1]] = rest[i + 1];
  }
  return { args };
}

function originHere(cwd) {
  try {
    return parseOrigin(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch { return null; }
}

function main() {
  const p = parseArgs(process.argv.slice(2));
  if (p.error) { console.error(`fix-log: ${p.error}`); process.exit(2); }
  const args = { ...p.args };
  const origin = originHere(process.cwd());
  for (const k of ['ref', 'by']) if (args[k] !== undefined) args[k] = globalKey(args[k], origin).toLowerCase();
  if (args.session === 'me') args.session = process.env.WT_SESSION_ID || '';
  const rec = ops.fixEventRecord(args, Date.now());
  if (rec.error) { console.error(`fix-log: ${rec.error}`); process.exit(2); }
  const file = process.env.WT_FIX_EVENTS_FILE || path.join(ops.mainLogsDir(path.join(__dirname, '..')), 'fix-events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
  console.log(`fix-log: ${rec.kind} ${rec.ref}${rec.by ? ` caused by ${rec.by}` : ''}${rec.session ? `, attempt ${rec.session.slice(0, 8)} thrown away` : ''}`);
}

if (require.main === module) main();
module.exports = { parseArgs };
