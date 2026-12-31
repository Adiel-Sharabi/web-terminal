#!/usr/bin/env node
'use strict';
// #1046 - what `wake` WOULD have sent over the last days, from this server's own records. It posts nothing and
// writes nothing: the same rules (lib/wake.js) are stepped minute by minute over the logs.
//
//   node scripts/wake-replay.js [--root <checkout>] [--also <dir>]... [--days 7] [--group 10] [--samples 3] [--without a]
//
// --without: leave out classes of event (a result, b stuck, c question), to see what each one costs.
//
// --root: the checkout whose logs/, handoffs/ and config.json are read (default: this one). --also: a folder holding
// another machine's logs (work-items.jsonl, sessions-journal.jsonl, ui-events.jsonl), one per machine.
//
// What the records do NOT hold, so the figures leave it out: permission prompts, standing questions, a pull request
// stage, hung turns before the case rules logged them, and the account's share of its week.

const fs = require('fs');
const path = require('path');
const wake = require('../lib/wake');
const projectsLib = require('../lib/projects');
const quietHours = require('../lib/quiet-hours');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
const all = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const root = path.resolve(opt('root', path.join(__dirname, '..')));
const days = Number(opt('days', 7));
const groupMin = Number(opt('group', wake.DEFAULTS.groupMin));
const nSamples = Number(opt('samples', 3));
const now = Date.now();
const from = now - days * DAY;

function lines(file) {
  const out = [];
  for (const f of [`${file}.1`, file]) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const l of text.split('\n')) { try { if (l) out.push(JSON.parse(l)); } catch { /* a cut line */ } }
  }
  return out;
}
const at = (x) => (typeof x === 'number' ? x : Date.parse(x));

const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const known = projectsLib.validateProjects(config.projects).projects || [];
const dirs = [path.join(root, 'logs'), ...all('also')];
const read = (name) => dirs.flatMap((d) => lines(path.join(d, name)));

// --- who is who ---
const items = read('work-items.jsonl').filter((l) => l && l.sessionId && Number.isFinite(at(l.at))).sort((a, b) => at(a.at) - at(b.at));
const journal = read('sessions-journal.jsonl');
const sessions = new Map();
const sess = (id) => { if (!sessions.has(id)) sessions.set(id, { id, items: new Map(), activity: [] }); return sessions.get(id); };
for (const j of journal) {
  if (!j || !j.id) continue;
  const s = sess(j.id.toLowerCase());
  if (j.event === 'opened') Object.assign(s, { name: j.name, cwd: j.cwd, parentId: j.parentId });
  else s.name = s.name || j.name;
}
for (const l of items) {
  const s = sess(l.sessionId.toLowerCase());
  s.name = l.sessionName || s.name;
  s.server = l.machine || s.server;
  s.activity.push(at(l.at));
  if (l.key) s.items.set(l.key, l);
}
const projectOf = (s) => projectsLib.projectOfSession({ cwd: s.cwd, items: [...s.items.values()].map((i) => ({ ref: i.key })) }, known);
const eventFor = (s, cls, key, what, t, extra = {}) => {
  const last = [...s.items.values()].filter((i) => at(i.at) <= t);
  const said = last[last.length - 1] || {};
  return {
    cls, key, what, t, sid: s.id, server: s.server || 'unknown', project: projectOf(s), name: s.name || '', status: '',
    model: null, headline: said.headline || null, tldr: (said.did && (said.did.text || said.did)) || null,
    items: last.slice(-6).map((i) => ({ ref: i.key, state: i.state, note: '' })), ...extra,
  };
};

// --- (a) results ---
const events = [];
const reached = new Set();
for (const l of items) {
  const s = sess(l.sessionId.toLowerCase());
  const rank = wake.rankOf({ state: l.state });
  if (!rank || !l.key || reached.has(`${l.key}|${rank}`)) continue;
  reached.add(`${l.key}|${rank}`);
  if (s.parentId || at(l.at) < from) continue;
  events.push(eventFor(s, 'a', `a|${l.key}|${rank}`, `${l.key}${l.title ? ` "${l.title}"` : ''} ${l.state}`, at(l.at)));
}

// --- (b) stuck, from the supervisor's own log and the stuck watch ---
const supLog = lines(path.join(root, 'handoffs', 'supervisor-log.jsonl'));
const orphans = new Set(supLog.filter((l) => l.event === 'orphan' && l.state === 'orphan').map((l) => l.id));
const WHY = { R3: 'past its own check time, or not moving on', R6: 'its turn looks hung', R7: 'its agent died' };
for (const l of supLog) {
  if (!(l.at >= from) || !l.id) continue;
  const s = sess(l.id);
  s.server = s.server || l.server;
  if (l.event === 'case-open' && WHY[l.rule] && (!s.parentId || orphans.has(l.id))) {
    events.push(eventFor(s, 'b', `b|${l.id}|${l.rule}|${l.caseId}`, WHY[l.rule], l.at, { sticky: true, since: l.at }));
  } else if (l.event === 'orphan' && l.state === 'orphan') {
    events.push(eventFor(s, 'b', `b|${l.id}|lead|${l.parentId}`, 'its lead session is gone and its work is open', l.at, { sticky: true, since: l.at }));
  }
}
for (const l of lines(path.join(root, 'logs', 'stuck.jsonl'))) {
  if (l.event !== 'stuck' || !(l.at >= from) || sess(l.id).parentId) continue;
  const s = sess(l.id);
  s.server = s.server || l.server;
  events.push(eventFor(s, 'b', `b|${l.id}|quiet|${l.since}`, `quiet for ${Math.round(l.silentMs / (60 * MIN))} h with unfinished work`, l.at, { sticky: true, since: l.at }));
}

// --- (c) questions: the reported "you" waits, from start to answered or ended ---
const open = new Map();
for (const l of read('ui-events.jsonl').filter((x) => x && x.event === 'wait').sort((a, b) => at(a.t) - at(b.t))) {
  const id = String(l.id).toLowerCase();
  if (l.phase === 'start') {
    if (at(l.t) < from || (open.get(id) && open.get(id).t === at(l.t))) continue;
    const s = sess(id);
    s.server = s.server || l.server;
    const e = eventFor(s, 'c', `c|${id}|wait|${at(l.t)}`, 'waits on the owner (the question itself is not in the records)', at(l.t), { at: at(l.t), until: Infinity });
    open.set(id, e);
    events.push(e);
  } else if (open.get(id)) {
    open.get(id).until = at(l.t);
    open.delete(id);
  }
}
events.sort((a, b) => a.t - b.t);
const without = opt('without', '');
events.splice(0, events.length, ...events.filter((e) => !without.includes(e.cls)));

// --- the replay ---
const projects = [...new Set(events.map((e) => e.project))];
const cfg = { ...wake.wakeConfig({ enabled: true, groupMin, projects: Object.fromEntries(projects.map((p) => [p, {}])) }) };
let state = wake.emptyState();
for (const e of events) state.baselined[`s:${e.server}`] = 1;
for (const p of projects) state.baselined[`p:${p}`] = 1;
const answered = new Set(events.map((e) => e.server));
const sends = [];
let next = 0;
let standing = [];
for (let t = from; t <= now; t += MIN) {
  const fresh = [];
  while (next < events.length && events[next].t <= t) fresh.push(events[next++]);
  standing = [...standing, ...fresh.filter((e) => e.cls === 'c')].filter((e) => e.until > t);
  const scan = { events: [...fresh.filter((e) => e.cls !== 'c'), ...standing], answered, activity: new Map() };
  for (const p of [...Object.values(state.pending), ...fresh]) {
    if (p.cls === 'b') scan.activity.set(p.sid, sess(p.sid).activity.filter((x) => x <= t).pop() || 0);
  }
  const quiet = wake.quietForWake(t) || quietHours.quietAt(t, quietHours.quietConfig(config.supervisor && config.supervisor.quietHours)).quiet;
  const r = wake.step(state, { scan, cfg, now: t, quiet });
  state = r.state;
  for (const send of r.sends) { sends.push(send); state = wake.settle(state, send, 'sent', t); }
}

// --- the figures ---
const dayOf = (t) => { const p = quietHours.zonedParts(t, 'Asia/Jerusalem'); return `${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
const dayList = [...new Set(Array.from({ length: days + 1 }, (_, i) => dayOf(from + i * DAY)))];
console.log(`Replay of ${days} days up to ${new Date(now).toISOString()}: ${sends.length} fires, group ${groupMin} min. Records: ${dirs.length} machine(s).`);
console.log(`\nproject | fires | per day ${dayList.join(' ')} | events a/b/c | fires holding a/b/c | only c`);
for (const p of projects.sort()) {
  const mine = sends.filter((s) => s.project === p);
  const ev = (c) => mine.reduce((n, s) => n + s.events.filter((e) => e.cls === c).length, 0);
  const holding = (c) => mine.filter((s) => s.events.some((e) => e.cls === c)).length;
  console.log(`${p} | ${mine.length} | ${dayList.map((d) => mine.filter((s) => dayOf(s.at) === d).length).join(' ')} | ${ev('a')}/${ev('b')}/${ev('c')} | ${holding('a')}/${holding('b')}/${holding('c')} | ${mine.filter((s) => s.events.every((e) => e.cls === 'c')).length}`);
}
const only = (cls) => sends.filter((s) => cls.split('').every((c) => s.events.some((e) => e.cls === c))).length;
console.log(`\nfires holding: a ${only('a')}, b ${only('b')}, c ${only('c')}; without a question ${sends.length - only('c')}`);
console.log(`events never sent (still held at the end): ${Object.keys(state.pending).length}`);
console.log(`text length: avg ${Math.round(sends.reduce((n, s) => n + s.text.length, 0) / (sends.length || 1))}, max ${Math.max(0, ...sends.map((s) => s.text.length))}`);
const picked = [];
for (const c of 'cbaabc') {
  const hit = [...sends].reverse().find((s) => !picked.includes(s) && s.events.some((e) => e.cls === c));
  if (hit && picked.length < nSamples) picked.push(hit);
}
picked.forEach((s, i) => console.log(`\n--- sample ${i + 1}, ${new Date(s.at).toISOString()} ---\n${s.text}`));
