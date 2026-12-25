#!/usr/bin/env node
'use strict';
// #626 - does the submit CR survive when Claude is NOT READING while it is typed?
//
// The worker writes the text, then the CR alone `submit.gapMs` later. That gap is on the
// WRITING side: a reader that is busy for longer than it picks both up in one read. This
// probe makes that happen on purpose - it SUSPENDS claude, writes text, waits the gap,
// writes the CR, resumes - and takes the verdict from the transcript: is the prompt there
// as a user turn. Modes ending in `bracketed` send the text as a bracketed paste, the others plain (as typed
// before the fix); `startup-*` types as soon as the session reads as ready. [pad] sizes the prompt.
//
//   node scripts/rig/probe-stalled-cr.js [control,stalled,stalled-bracketed,startup-stalled,startup-stalled-bracketed] [repeats] [pad]
//
// Own PTY, own scratch cwd (under a trusted tree), no web-terminal server. Windows only.
// Kills only the PTY it spawned.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pty = require('node-pty');
const { DIRS } = require('../scratch-dirs');
const agents = require('../../lib/agents');

const CWD = path.join(DIRS.rig, 'stalled-cr');
const GAP_MS = agents.submitPolicy('claude').gapMs;
const COMPOSER = agents.readinessMarker('claude');
const SETTLED = agents.readinessSettledMarker('claude');
const PAD = Number(process.argv[4] || 7);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SUSPEND_PS1 = `
param([int]$Id, [string]$Verb)
Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'
$h = (Get-Process -Id $Id -ErrorAction Stop).Handle
if ($Verb -eq 'suspend') { $r = [W.N]::NtSuspendProcess($h) } else { $r = [W.N]::NtResumeProcess($h) }
if ($r -ne 0) { exit 1 }
`;
const ps1 = path.join(os.tmpdir(), `wt626-suspend-${process.pid}.ps1`);
const suspension = (pid, verb) => execFileSync('powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Id', String(pid), '-Verb', verb], { windowsHide: true });

function claudeExe() {
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...String(process.env.PATH || '').split(path.delimiter)];
  const found = dirs.map((d) => path.join(d, 'claude.exe')).find((f) => fs.existsSync(f));
  if (!found) throw new Error('ABORT: no claude.exe found');
  return found;
}

function transcriptHas(tag, also = '') {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const dir = path.join(root, CWD.replace(/[^A-Za-z0-9]/g, '-'));
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).some((f) =>
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').some((l) => l.includes(tag) && l.includes(also) && l.includes('"type":"user"')));
}

async function trial(mode, n) {
  const tag = `probe626-${mode}-${n}-${Date.now()}`;
  const prompt = `${tag} reply with exactly the single word OK and nothing else. ${'This sentence only pads the line. '.repeat(PAD)}`;
  // Scrubbed: a nested claude must not report to the session that runs this probe.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|WT_)/i.test(k)));
  const term = pty.spawn(claudeExe(), ['--dangerously-skip-permissions', '--model', 'haiku'],
    { cwd: CWD, env, cols: 120, rows: 40, useConptyDll: true });
  let out = '';
  term.onData((d) => { out += d; });
  let suspended = false;
  try {
    for (let i = 0; i < 300; i++) {
      const m = COMPOSER.exec(out);
      if (m && SETTLED.test(out.slice(m.index))) break;
      if (i === 299) throw new Error('ABORT: claude never settled - setup failure, not a verdict');
      await sleep(100);
    }
    // `startup-*`: typed the moment the session reads as ready, as a hand-off successor's prompt is.
    if (!mode.startsWith('startup')) await sleep(3000); // well past startup: only the stall under test is left
    const body = mode.endsWith('bracketed') ? `\u001b[200~${prompt}\u001b[201~` : prompt;
    const stall = mode.includes('stalled');
    if (stall) { suspension(term.pid, 'suspend'); suspended = true; }
    const before = out.length;
    term.write(body);
    await sleep(GAP_MS);
    term.write('\r');
    if (stall) {
      await sleep(500);
      if (out.length !== before && /probe626/.test(out.slice(before))) throw new Error('ABORT: claude echoed while suspended - the stall did not take');
      suspension(term.pid, 'resume'); suspended = false;
    }
    let turned = false;
    for (let i = 0; i < 40 && !turned; i++) { await sleep(500); turned = transcriptHas(tag); }
    // What the lost CR became: type one letter, send, and read how the turn was recorded.
    let held = null;
    if (!turned) {
      term.write('Z');
      await sleep(1000);
      term.write('\r');
      for (let i = 0; i < 40 && !transcriptHas(tag); i++) await sleep(500);
      held = transcriptHas('pads the line. \\nZ') || transcriptHas('pads the line.\\nZ') ? 'a newline' : 'other';
    }
    console.log(JSON.stringify({ mode, n, bytes: prompt.length, verdict: turned ? 'TURN' : 'NO-TURN', ...(turned ? { wrapped: transcriptHas(tag, '<pasted_content') } : {}), ...(held ? { crBecame: held } : {}) }));
    return turned;
  } finally {
    if (suspended) { try { suspension(term.pid, 'resume'); } catch {} }
    try { term.kill(); } catch {}
    await sleep(1500);
  }
}

(async () => {
  fs.mkdirSync(CWD, { recursive: true });
  fs.writeFileSync(ps1, SUSPEND_PS1);
  const modes = (process.argv[2] || 'control,stalled,stalled-bracketed').split(',');
  const repeats = Number(process.argv[3] || 3);
  const tally = {};
  try {
    for (const m of modes) {
      for (let n = 0; n < repeats; n++) tally[m] = (tally[m] || 0) + ((await trial(m, n)) ? 1 : 0);
    }
  } finally {
    fs.rmSync(ps1, { force: true });
  }
  console.log('--- summary');
  for (const m of modes) console.log(`${m.padEnd(18)} ${tally[m]}/${repeats} turned`);
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(2); });
