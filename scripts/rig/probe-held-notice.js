#!/usr/bin/env node
'use strict';
// #864 - what does the byte stream say when a prompt the server typed sits UNSENT in Claude's
// input line, and does a lone Enter then send it? Types the real "machine is back" notice while
// claude is suspended (the Enter becomes a newline, #626), judges the bytes with
// lib/composer-holds.js, sends one CR, and takes the verdict from the transcript. `control`
// types it into a reading claude: the notice is submitted, and the rule must then say "not held".
// What is written is the frame the server types (#626, a bracketed paste); `held` leaves that
// paste in the box with no CR; `stalled-plain` is the unbracketed write #864 was measured with.
//
//   node scripts/rig/probe-held-notice.js [control,held,stalled,stalled-plain] [repeats] [dump-dir]
//
// Own PTY, own scratch cwd (under a trusted tree), no web-terminal server. Windows only.
// Kills only the PTY it spawned. A dump holds the session's raw bytes: never check one in.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pty = require('node-pty');
const { DIRS } = require('../scratch-dirs');
const agents = require('../../lib/agents');
const { backPrompt } = require('../../lib/maintenance');
const { typedPromptFrame } = require('../../lib/submit-frames');
let composerHolds = null;
try { ({ composerHolds } = require('../../lib/composer-holds')); } catch { /* measuring before the rule exists */ }

const CWD = path.join(DIRS.rig, 'held-notice');
const GAP_MS = agents.submitPolicy('claude').gapMs;
const COMPOSER = agents.readinessMarker('claude');
const SETTLED = agents.readinessSettledMarker('claude');
const DUMP = process.argv[4] || null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SUSPEND_PS1 = `
param([int]$Id, [string]$Verb)
Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'
$h = (Get-Process -Id $Id -ErrorAction Stop).Handle
if ($Verb -eq 'suspend') { $r = [W.N]::NtSuspendProcess($h) } else { $r = [W.N]::NtResumeProcess($h) }
if ($r -ne 0) { exit 1 }
`;
const ps1 = path.join(os.tmpdir(), `wt864-suspend-${process.pid}.ps1`);
const suspension = (pid, verb) => execFileSync('powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Id', String(pid), '-Verb', verb], { windowsHide: true });

function claudeExe() {
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...String(process.env.PATH || '').split(path.delimiter)];
  const found = dirs.map((d) => path.join(d, 'claude.exe')).find((f) => fs.existsSync(f));
  if (!found) throw new Error('ABORT: no claude.exe found');
  return found;
}

function turnRecorded(tag) {
  const dir = path.join(os.homedir(), '.claude', 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'));
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).some((f) =>
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').some((l) => l.includes(tag) && l.includes('"type":"user"')));
}
async function turned(tag, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (turnRecorded(tag)) return true;
  return false;
}

async function trial(mode, n) {
  const tag = `probe864${mode}${n}x${Date.now() % 1e6}`;
  const prompt = `${backPrompt(tag)} This is a test: reply OK, run nothing.`;
  // Scrubbed: a nested claude must not report to the session that runs this probe.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|WT_)/i.test(k)));
  const term = pty.spawn(claudeExe(), ['--dangerously-skip-permissions', '--model', 'haiku'],
    { cwd: CWD, env, cols: 120, rows: 40, useConptyDll: true });
  let out = '';
  term.onData((d) => { out += d; });
  const holds = () => (composerHolds ? composerHolds(out, prompt, COMPOSER) : null);
  let suspended = false;
  try {
    for (let i = 0; i < 300; i++) {
      const m = COMPOSER.exec(out);
      if (m && SETTLED.test(out.slice(m.index))) break;
      if (i === 299) throw new Error('ABORT: claude never settled - setup failure, not a verdict');
      await sleep(100);
    }
    await sleep(3000);
    const typedAt = out.length;
    const stall = mode.startsWith('stalled');
    if (stall) { suspension(term.pid, 'suspend'); suspended = true; }
    const body = mode.endsWith('-plain') ? prompt
      : typedPromptFrame(prompt, agents.submitPolicy('claude')).subarray(0, -1).toString('utf8');
    term.write(body);
    await sleep(GAP_MS);
    if (mode !== 'held') term.write('\r');
    if (stall) { await sleep(500); suspension(term.pid, 'resume'); suspended = false; }
    const first = await turned(tag, 10000);
    const heldBefore = holds();
    const cut = out.length;
    let second = null;
    if (!first) { term.write('\r'); second = await turned(tag, 15000); }
    await sleep(4000);
    console.log(JSON.stringify({ mode, n, bytes: Buffer.byteLength(prompt), firstEnter: first ? 'TURN' : 'NO-TURN', heldBefore, loneEnter: second === null ? null : second ? 'TURN' : 'NO-TURN', heldAfter: holds() }));
    if (DUMP) fs.writeFileSync(path.join(DUMP, `${mode}-${n}.json`), JSON.stringify({ prompt, before: out.slice(0, typedAt), typed: out.slice(typedAt, cut), after: out.slice(cut) }));
  } finally {
    if (suspended) { try { suspension(term.pid, 'resume'); } catch {} }
    try { term.kill(); } catch {}
    await sleep(1500);
  }
}

(async () => {
  fs.mkdirSync(CWD, { recursive: true });
  fs.writeFileSync(ps1, SUSPEND_PS1);
  try {
    for (const m of (process.argv[2] || 'control,held,stalled').split(',')) {
      for (let n = 0; n < Number(process.argv[3] || 3); n++) await trial(m, n);
    }
  } finally { fs.rmSync(ps1, { force: true }); }
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(2); });
