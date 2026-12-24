#!/usr/bin/env node
'use strict';
// This machine's list of specs known to fail (#806, lib/known-red.js). A failure on it is counted as known, every
// other failing run as NEW red. Per machine: run it on the machine where the spec fails.
//   node scripts/known-red.js list
//   node scripts/known-red.js add tests/x.spec.js:89 --ref '#N'    a failure this machine recorded; the item that tracks it
//   node scripts/known-red.js remove tests/x.spec.js:89            by the line `list` shows, once it is fixed
const fs = require('fs');
const path = require('path');
const { mainLogsDir } = require('../lib/usage-ops');
const { knownRedFile, readKnownRed, keyOf, entryFromRuns } = require('../lib/known-red');

const ROOT = path.join(__dirname, '..');
const die = (msg) => { console.error(`known-red: ${msg}`); process.exit(2); };

function readRuns() {
  const file = process.env.WT_TEST_RUNS_FILE || path.join(mainLogsDir(ROOT), 'test-runs.jsonl');
  const out = [];
  for (const f of [`${file}.1`, file]) {
    if (!fs.existsSync(f)) continue;
    for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
      try { const r = JSON.parse(l); if (r && r.event === 'test-run') out.push(r); } catch { /* blank or torn line */ }
    }
  }
  return out;
}

function save(file, list) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(list, null, 1)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

const show = (e) => `${e.file}:${e.line} ${e.title} (since ${e.since || '?'}, ${e.ref})`;

function main(argv) {
  const [cmd, where] = argv;
  const file = knownRedFile(ROOT);
  const known = readKnownRed(file);
  if (known.state === 'unreadable') die(`${path.basename(file)} cannot be read; fix or delete it, nothing was changed`);
  if (cmd === 'list' && argv.length === 1) {
    console.log(known.list.length ? known.list.map(show).join('\n') : 'nothing is known red on this machine');
    return;
  }
  const at = /^([\w./-]+\.spec\.js):(\d+)$/.exec(where || '');
  if (cmd === 'add' && at && argv.length === 4 && argv[2] === '--ref' && /^([\w.-]+\/[\w.-]+)?#\d+$/.test(argv[3])) {
    const e = entryFromRuns(readRuns(), at[1], Number(at[2]));
    if (e.error) die(e.error);
    const entry = { ...e, ref: argv[3] };
    save(file, [...known.list.filter((k) => keyOf(k.file, k.title) !== keyOf(e.file, e.title)), entry]);
    console.log(`known red: ${show(entry)}`);
    return;
  }
  if (cmd === 'remove' && at && argv.length === 2) {
    const left = known.list.filter((k) => !(k.file === at[1] && k.line === Number(at[2])));
    if (left.length === known.list.length) die(`${where} is not on the list`);
    save(file, left);
    console.log(`removed ${where}`);
    return;
  }
  die("usage: known-red.js list | add <file>:<line> --ref '#N' | remove <file>:<line>");
}

main(process.argv.slice(2));
