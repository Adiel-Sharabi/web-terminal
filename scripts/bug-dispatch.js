#!/usr/bin/env node
'use strict';
// The bug-hunt dispatcher from a terminal (#1021, docs/BUG-DISPATCHER.md). Everything here only READS.
//
//   node scripts/bug-dispatch.js status                 the switch, and what the last look decided
//   node scripts/bug-dispatch.js log [--last 40]        its log: one line per new decision
//   node scripts/bug-dispatch.js cases                  what it handed to the manager, with the facts
//   node scripts/bug-dispatch.js compare [--json]       a dry run against what the manager really did
//   node scripts/bug-dispatch.js baseline --manager '<start of its session name>' --from <time> [--to <time>] [--json]
//        units of the manager's chain of sessions per bug worker run that ended, by day (this machine's copy of the usage ledger); the
//        minutes from a worker's final status to its close; the minutes from a question to the manager to its answer. The last two
//        read the runs named in `bugDispatch.runs` and the workers' own transcripts over the cluster API.
//
// Run it on the machine that holds the leases (config `leases.authority`): the log and the cluster's tokens are there.
const fs = require('fs');
const path = require('path');
const api = require('./wt-api');
const D = require('../lib/bug-dispatch');
const R = require('../lib/bug-dispatch-report');
const { readLines } = require('../lib/work-item-log');
const { createUsageStore } = require('../lib/usage-store');

const HANDOFFS = process.env.WT_HANDOFF_DIR || path.join(api.ROOT, 'handoffs');
const LOG = path.join(HANDOFFS, 'bug-dispatch-log.jsonl');
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const when = (t) => { const d = new Date(t); return `${R.dayOf(t).slice(5)} ${d.toTimeString().slice(0, 5)}`; };
const k = (u) => `${Math.round(u / 1000)}K`;
const mins = (s) => (s.n ? `${s.n} measured, median ${s.median.toFixed(1)} min, 90% within ${s.p90.toFixed(0)}, longest ${s.max.toFixed(0)}` : 'none measured');
const rowOf = (l) => `${when(l.at)}  ${String(l.mode).padEnd(4)} ${l.act.padEnd(13)} ${l.item ? `#${[l.item, ...(l.also || [])].join('+')}` : l.on || ''} ${[l.server, l.slot].filter(Boolean).join(' ')}  ${l.why || l.result || l.outcome || ''}`;

const config = () => { try { return JSON.parse(fs.readFileSync(process.env.WT_CONFIG_FILE || path.join(api.ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } };

/** One read on [server] through its /api/exec: the text it printed. */
async function on(server, command) {
  const t = server === config().serverName ? api.target() : api.target(server);
  const r = await api.call(t, 'POST', '/api/exec', { command, timeout: 60000 }, 70000);
  if (r.status !== 200 || r.json.exitCode !== 0) throw new Error(`${server}: ${r.status === 200 ? `exit ${r.json.exitCode}` : `HTTP ${r.status}`}`);
  return r.json.stdout;
}

/** Every closed worker of the configured runs: when its status said it was over, and when it was closed. */
async function closedWorkers(runs) {
  const out = [];
  for (const r of runs) {
    const run = D.runOf(await on(r.server, D.readRunCommand(r.dir)), { ...r, slots: r.slots || [] });
    if (!run.ok) throw new Error(`${r.server}: ${run.why}`);
    const closed = run.workers.filter((w) => w.closedAt);
    for (let i = 0; i < closed.length; i += 100) {
      const texts = D.splitStatus(await on(r.server, D.readStatusCommand(r.dir, closed.slice(i, i + 100).map((w) => w.item))));
      // The status file is the item's LAST attempt's, so an earlier attempt of it reads as written after its close and is left out.
      for (const w of closed.slice(i, i + 100)) { const s = D.statusOf(texts[w.item], w.item); if (s && s.outcome) out.push({ item: w.item, finishedAt: s.updated, closedAt: w.closedAt }); }
    }
  }
  return out;
}

// Runs on the worker's machine: the first words each session got after each time given. A note of its own background work, a script of
// this server and a check-in are not an answer.
const NEXT_WORDS = 'const fs=require("fs"),p=require("path"),b=p.join(process.env.USERPROFILE,".claude","projects"),q=JSON.parse(process.argv[1]);'
  + 'for(const [s,t] of q){let a=null;for(const d of fs.readdirSync(b)){const f=p.join(b,d,s+".jsonl");if(!fs.existsSync(f))continue;'
  + 'for(const l of fs.readFileSync(f,"utf8").split("\\n")){let j;try{j=JSON.parse(l)}catch{continue}const at=Date.parse(j.timestamp);if(!(at>t)||j.isSidechain||j.isMeta)continue;'
  + 'const c=j.type==="user"&&j.message?j.message.content:j.type==="attachment"&&j.attachment&&j.attachment.type==="queued_command"?j.attachment.prompt:null;'
  + 'const x=typeof c==="string"?c:Array.isArray(c)?c.filter(y=>y.type==="text").map(y=>y.text).join(" "):"";'
  + 'if(!x.trim()||/^\\s*(<task-notification|<local-command|<command-|\\[web-terminal (check-in|supervisor|restart|usage))/.test(x))continue;if(!a||at<a)a=at}}console.log(s+" "+t+" "+a)}';

/** The questions workers put to the manager (a reported wait on their lead, from the supervisor's log) and when each was answered. */
async function questions(records, closed, { manager, from, to }) {
  const chain = new Set(R.chainOf(records, { manager, from, to }).map((r) => r.wtId));
  const kids = new Map(records.filter((r) => r.type === 'session' && chain.has(r.parentWt)).map((r) => [r.wtId, r]));
  const waits = new Map();
  for (const l of readLines(path.join(HANDOFFS, 'supervisor-log.jsonl'))) {
    if (l && l.event === 'wait-state' && l.kind === 'lead' && l.waitAt >= from && l.waitAt < to && kids.has(l.id)) waits.set(`${l.id}|${l.waitAt}`, { at: l.waitAt, server: l.server, sid: kids.get(l.id).sid, item: (/#?(\d{4,7})/.exec(kids.get(l.id).name) || [])[1], answeredAt: null });
  }
  const list = [...waits.values()];
  for (const server of new Set(list.map((w) => w.server))) {
    const mine = list.filter((w) => w.server === server && /^[0-9a-f-]{36}$/.test(w.sid));
    for (let i = 0; i < mine.length; i += 25) {
      const ask = JSON.stringify(mine.slice(i, i + 25).map((w) => [w.sid, w.at]));
      for (const l of (await on(server, `node -e '${NEXT_WORDS}' '${ask}'`)).trim().split(/\r?\n/)) {
        const [sid, at, got] = l.split(' ');
        const w = mine.find((x) => x.sid === sid && String(x.at) === at);
        if (w && Number(got)) w.answeredAt = Number(got);
      }
    }
  }
  // One that got no words was answered by being closed.
  for (const w of list) if (!w.answeredAt) w.answeredAt = Math.min(...closed.filter((c) => c.item === w.item && c.closedAt >= w.at).map((c) => c.closedAt)) || null;
  return list.map((w) => (Number.isFinite(w.answeredAt) ? w : { ...w, answeredAt: null }));
}

async function baseline() {
  const manager = opt('--manager'), from = Date.parse(opt('--from')), to = opt('--to') ? Date.parse(opt('--to')) : Date.now();
  if (!manager || !(from < to)) throw new Error("baseline --manager '<start of its session name>' --from <time> [--to <time>]");
  const records = createUsageStore({ dir: process.env.WT_FLEET_USAGE_DIR || path.join(api.ROOT, 'logs', 'usage'), origin: 'reader' }).records();
  const cost = R.costPerItem(records, { manager, from, to });
  const runs = (config().bugDispatch || {}).runs || [];
  const closed = await closedWorkers(runs);
  const handled = R.handledIn(closed, { from, to });
  const answers = R.answeredIn(await questions(records, closed, { manager, from, to }));
  if (args.includes('--json')) return console.log(JSON.stringify({ from, to, cost, handled, answers }, null, 1));
  console.log(`The manager's chain, ${cost.sessions} sessions, ${when(from)} to ${when(to)}`);
  for (const d of cost.days) console.log(`  ${d.day}  ${k(d.units).padStart(7)} units  ${String(d.items).padStart(3)} worker runs ended  ${d.perItem === null ? '-' : k(d.perItem)} per run`);
  console.log(`  all         ${k(cost.units)} units  ${cost.items} worker runs ended  ${cost.perItem === null ? '-' : k(cost.perItem)} per run`);
  console.log(`A finished worker until it was closed: ${mins(handled)}${runs.length ? '' : ' (no bugDispatch.runs in config.json)'}`);
  console.log(`A question to the manager until its answer: ${mins(answers)}${answers.open ? `, ${answers.open} with none` : ''}`);
  return undefined;
}

async function main() {
  const cmd = args[0];
  if (cmd === 'baseline') return baseline();
  if (cmd === 'status') {
    const r = await api.call(api.target(), 'GET', '/api/bug-dispatch');
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    console.log(`mode: ${r.json.mode}${r.json.why ? ` (${r.json.why})` : ''}${r.json.authority ? '' : ', and another machine is the one that decides'}`);
    for (const d of (r.json.last && r.json.last.decisions) || []) console.log(rowOf({ mode: r.json.mode, ...d }));
    return undefined;
  }
  const lines = readLines(LOG);
  if (cmd === 'log') { for (const l of lines.slice(-(Number(opt('--last')) || 40))) console.log(rowOf(l)); return undefined; }
  if (cmd === 'cases') {
    for (const l of lines.filter((x) => ['manager', 'case-answer', 'case'].includes(x.act)).slice(-20)) console.log(`${rowOf(l)}${l.outcome ? `\n    outcome: ${l.outcome}` : ''}${l.note ? `\n    note: ${l.note}` : ''}${l.asks ? `\n    asks: ${l.asks}` : ''}`);
    return undefined;
  }
  if (cmd === 'compare') {
    const c = R.compare(lines.filter((l) => l.mode === 'dry'));
    if (args.includes('--json')) return console.log(JSON.stringify(c, null, 1));
    const ids = (l) => `${l.length}${l.length ? ` (${l.map((i) => `#${i}`).join(' ')})` : ''}`;
    console.log(`started by both: ${ids(c.sameStart)}, on the same machine: ${c.samePlace.length}`);
    console.log(`only the script would have started: ${ids(c.onlyScript)}`);
    console.log(`only the manager started: ${ids(c.onlyManager)}`);
    console.log(`the script was earlier to start by: ${mins(c.startLead)}`);
    console.log(`the script was earlier to close by: ${mins(c.closeLead)}`);
    console.log(`needed a decision: ${ids(c.asked)}`);
    return undefined;
  }
  throw new Error('one of: status, log, cases, compare, baseline (see the top of this file)');
}

main().catch((e) => { console.error(`bug-dispatch: ${e.message}`); process.exitCode = 1; });
