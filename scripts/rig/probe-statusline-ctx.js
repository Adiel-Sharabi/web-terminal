#!/usr/bin/env node
'use strict';
// What do the status line's context numbers MEAN on the installed claude?
//
// lib/context-budget.js reads a session's context occupancy out of this payload. The
// percentage's denominator and the token fields' meaning are claude's to change between
// releases, with no test able to notice - so this re-measures them on a real agent:
// one short turn, `/compact`, one more turn, printing the payload's numbers each time
// they change. Numbers only: no text, no paths (the repo is public).
//
//   node scripts/rig/probe-statusline-ctx.js [model] [autoCompactWindow]
//
// Standalone: its own PTY, no web-terminal server or worker is touched. User settings are
// left out (`--setting-sources project`): a user PreCompact hook can block the `/compact`.

const fs = require('fs');
const path = require('path');
const pty = require('node-pty');
const { DIRS } = require('../scratch-dirs');

const model = process.argv[2] || 'sonnet';
const window_ = Number(process.argv[3] || 400000);
const dir = path.join(DIRS.rig, 'statusline-ctx');
const dump = path.join(dir, 'payloads.jsonl');
const settings = path.join(dir, 'probe-settings.json');
const COMPOSER = String.fromCodePoint(0x276f, 0x00a0); // ASCII-only source, as lib/agents.js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(dir, { recursive: true });
fs.rmSync(dump, { force: true });
const sink = path.join(dir, 'sink.js');
fs.writeFileSync(sink, `let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
require('fs').appendFileSync(${JSON.stringify(dump)}, JSON.stringify(JSON.parse(d))+'\\n');process.stdout.write('probe');});`);
fs.writeFileSync(settings, JSON.stringify({
  autoCompactWindow: window_,
  statusLine: { type: 'command', command: `node "${sink.replace(/\\/g, '/')}"` },
}));

// Scrubbed: a probe run from inside Claude Code or web-terminal must inherit neither.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|WT_)/i.test(k)));

function payloads() {
  let text = '';
  try { text = fs.readFileSync(dump, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

let printed = '';
function report(step) {
  for (const p of payloads()) {
    const c = p.context_window || {};
    const u = c.current_usage;
    const sum = u ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) : null;
    const row = JSON.stringify({ version: p.version, size: c.context_window_size, used_percentage: c.used_percentage,
      total_input_tokens: c.total_input_tokens, current_usage_sum: sum, output: c.total_output_tokens });
    if (row !== printed) { printed = row; console.log(step.padEnd(12), row); }
  }
  fs.rmSync(dump, { force: true });
}

async function main() {
  const term = pty.spawn('cmd.exe', ['/c', 'claude', '--model', model, '--setting-sources', 'project', '--settings', settings], {
    name: 'xterm-256color', cols: 160, rows: 45, cwd: dir, env,
  });
  let out = '';
  term.onData((d) => { out += d; if (d.includes('\u001b[c')) term.write('\u001b[?1;2c'); });
  const waitFor = async (what, ms, test) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (test()) return; await sleep(250); }
    throw new Error(`ABORT: ${what} not seen within ${ms} ms - setup failure, not a verdict`);
  };
  const send = async (text) => { term.write(text); await sleep(600); term.write('\r'); };
  const replied = () => payloads().some((p) => p.context_window && p.context_window.current_usage);
  try {
    await waitFor('composer', 60000, () => out.includes(COMPOSER));
    await sleep(5000);
    report('start');
    await send('Reply with the single word OK.');
    await waitFor('first reply', 90000, replied);
    await sleep(8000);
    report('turn-1');
    await send('Reply with the single word OK again.');
    await sleep(15000);
    report('turn-2');
    await send('/compact');
    await sleep(60000);
    report('compacted');
    await send('Reply with the single word OK once more.');
    await sleep(20000);
    report('turn-3');
  } finally {
    term.kill(); // the one process this probe started
  }
}

main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
