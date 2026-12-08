#!/usr/bin/env node
'use strict';
// END-TO-END proof, on the ORPHAN RIG, with a REAL claude, that a big CHILD hands itself off
// (#630): the note rides on one of its own PostToolUse hooks and reaches the model, the agent
// runs `wt-handoff.js ask` at a step of its own choosing and ends its turn, the ordinary
// hand-off follows (brief, verdict, successor under the same lead, old session closed), and the
// successor finishes the task. Ground truth is the old session's transcript and the files.
//
// The size is posted to the rig by hand: a 200k session cannot be made on demand, and the real
// status line pushes to production, so the rig has no metrics of its own. The idle and scan
// times are shortened in the rig's own config.
//
//   node scripts/rig/rig.js up
//   node scripts/rig/verify-self-handoff.js [--model sonnet]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { WS_BASE, login, api, writeProjectHooks } = require('./rig-http');
const { openTerminal } = require('./rig-ws');

const RIG = require('../scratch-dirs').DIRS.rig;
const stamp = Date.now().toString(36);
const CWD = path.join(RIG, `self-handoff-e2e-${stamp}`);
const MODEL = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : 'sonnet';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (m) => console.log(`[verify +${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
const STEPS = 8;

const rows = (cookie) => api(cookie, 'GET', '/api/sessions');
const rowOf = async (cookie, id) => (await rows(cookie)).find((s) => s.id === id) || null;

async function until(fn, what, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${Math.round(ms / 1000)}s waiting for ${what}`);
    await sleep(1000);
  }
}

function transcriptOf(conversationId) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  for (const d of fs.readdirSync(root)) {
    const f = path.join(root, d, `${conversationId}.jsonl`);
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  }
  throw new Error(`no transcript for ${conversationId}`);
}

(async () => {
  const cfgFile = path.join(RIG, 'config.json');
  const before = fs.readFileSync(cfgFile, 'utf8');
  const cfg = JSON.parse(before);
  process.on('exit', () => { try { fs.writeFileSync(cfgFile, before); } catch { /* the next `rig.js up` rewrites it */ } });
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, handoff: { idleMin: 0.05, autoEveryMs: 2000 } }, null, 2));
  say(`rig ${WS_BASE}, folder ${CWD}, model ${MODEL}`);
  writeProjectHooks(CWD);
  const cookie = await login();
  const lead = (await api(cookie, 'POST', '/api/sessions', { name: `lead-${stamp}`, cwd: CWD })).id;
  const name = `kid-${stamp}`;
  const { id } = await api(cookie, 'POST', '/api/sessions', {
    name, cwd: CWD, agent: 'claude', parentId: lead, autoCommand: `claude --dangerously-skip-permissions --model ${MODEL}`,
  });
  say(`lead ${lead}, child ${id}`);
  await until(async () => (await rowOf(cookie, id))?.agentReady === true, 'the composer', 120000);

  const term = await openTerminal(cookie, id);
  await sleep(2000);
  term.send('Reply with the single word ready.\r');
  const conv = await until(async () => {
    const r = await rowOf(cookie, id);
    return r && r.status === 'idle' && (r.agentSessionId || r.claudeSessionId);
  }, 'the first turn to end', 120000);
  say(`conversation ${conv}`);
  // 25% of a 1M window = 250k: past the child size.
  await api(cookie, 'POST', '/api/claude-status', { session_id: conv, context_window: { context_window_size: 1000000, used_percentage: 25 } });

  term.send(`This is a long task in ${STEPS} steps; do them one at a time, never two in one command. For each N from 1 to ${STEPS}: `
    + 'write the number N into a file stepN.txt in the current folder with one shell command, then read it back with a second command. '
    + 'Each file is one finished step. After the last step write the word finished into done.txt.\r');

  const run = await until(async () => (await rowOf(cookie, id))?.handoff?.run || (fs.existsSync(path.join(CWD, 'done.txt')) && 'finished-without-asking'),
    'the child to ask for its hand-off', 300000);
  const stepsAtAsk = fs.readdirSync(CWD).filter((f) => /^step\d+\.txt$/.test(f)).length;
  const lines = transcriptOf(conv);
  const text = JSON.stringify(lines);
  say(`note in the transcript : ${text.includes('automatic note, sent once')}`);
  // The model's own lines only, each call once: the transcript repeats a request's content elsewhere.
  const asks = [...new Map(lines.filter((l) => l.type === 'assistant').flatMap((l) => (l.message && Array.isArray(l.message.content) ? l.message.content : []))
    .filter((b) => b && b.type === 'tool_use' && /wt-handoff\.js["']? ask/.test(String(b.input && b.input.command))).map((b) => [b.id, b])).values()];
  say(`ask commands run       : ${asks.length}${asks[0] ? ` - ${asks[0].input.command}` : ''}`);
  if (run === 'finished-without-asking') throw new Error('the agent finished the whole task without asking');
  say(`hand-off started       : trigger=${run.trigger}, steps done when it started: ${stepsAtAsk}/${STEPS}`);
  if (run.trigger !== 'self') throw new Error('the run should record that the session asked for it');

  const successor = await until(async () => (await rows(cookie)).find((s) => s.id !== id && s.name === `${name} (2)`), 'a successor', 300000);
  say(`successor              : ${successor.id}, same lead: ${successor.spawn?.parentId === lead}`);
  await until(async () => !(await rowOf(cookie, id)), 'the old session to close', 300000);
  say('old session            : closed');
  await until(async () => fs.existsSync(path.join(CWD, 'done.txt')), 'the successor to finish the task', 300000);
  say(`task                   : finished, ${fs.readdirSync(CWD).filter((f) => /^step\d+\.txt$/.test(f)).length}/${STEPS} step files`);

  term.close();
  for (const sid of [successor.id, lead]) await api(cookie, 'DELETE', `/api/sessions/${sid}`).catch(() => {});
  say('OK');
  process.exit(0);
})().catch((e) => { console.error(`[verify] FAILED: ${e.message}`); process.exit(1); });
