// @ts-check
// #997 - what a cloud session cost, in the usage ledger: counted from each read's transcript, one record per cloud
// session whichever server or however often it was read, and nothing of the conversation kept.
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const C = require('../lib/cloud-usage');
const cloudSessions = require('../lib/cloud-sessions');
const { listSessions } = require('../lib/usage-collector');
const { createUsageStore } = require('../lib/usage-store');
const { createUsageService } = require('../lib/usage-service');
const { buildReport, renderText } = require('../lib/usage-report');
const retro = require('../lib/usage-retro');
const { unitsOf } = require('../lib/usage-weights');
const { localDay } = require('../lib/usage-session');
const { claudeProjectDirName } = require('../lib/transcript');

const T0 = Date.parse('2026-12-09T08:00:00Z');
const DAY = 24 * 60 * 60e3;
const iso = (min) => new Date(T0 + min * 60e3).toISOString();
const ID = 'session_TESTone';
const SECRET = 'words of the conversation';
const user = (min, content, extra = {}) => ({ type: 'user', uuid: `u${min}`, timestamp: iso(min), message: { role: 'user', content }, ...extra });
const call = (min, id, out = 1000, { model = 'claude-sonnet-5-6', content = [{ type: 'text', text: SECRET }], effort = 'medium' } = {}) => ({
  type: 'assistant', uuid: `a-${id}`, requestId: `r-${id}`, timestamp: iso(min), effort,
  message: { id, model, content, stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: out, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10 } } },
});
const compacted = (min) => ({ type: 'system', subtype: 'compact_boundary', uuid: `c${min}`, timestamp: iso(min), content: 'Conversation compacted' });
const u = (out) => unitsOf({ in: 5, out, cr: 100, cw: 10, cw1h: 10 });
/** What a teleport leaves on disk: the conversation, then the lines the teleport itself adds. */
const text = (lines) => [...lines,
  user(9000, 'This session is being continued from another machine. Application state may have changed.', { isMeta: true }),
  call(9001, 'tele', 777777)].map((o) => JSON.stringify(o)).join('\n');

const dirs = [];
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-cloud-usage-'))); dirs.push(d); return d; };
test.afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/** A ledger service of one machine, over its own folder. */
function machine(origin = 'Alpha', dir = tmp()) {
  const store = createUsageStore({ dir, origin });
  const logs = [];
  const cloudDir = path.join(dir, 'cloud');
  const make = () => createUsageService({ store, agentSessions: { bySid: () => null, all: () => [] }, statePath: path.join(dir, '_s.json'), cloudDir, log: (m) => logs.push(m) });
  const svc = make();
  const read = (lines, over = {}) => svc.cloudRead({ sessionId: ID, repo: 'Some-Owner/Demo', title: 'A title', raw: text(lines), ...over });
  return { store, svc, make, dir, cloudDir, logs, read, rec: () => store.get(`${origin}|cloud:${ID}`), all: () => store.records('session') };
}
const units = (r) => Object.values(r.byDay).reduce((a, x) => a + x, 0);
const report = (records) => buildReport(records, { now: T0 + 2 * DAY, days: 7 });

test('one read: the class, the repository as project, the models, levels and the day each message was written; the teleport\'s own lines are not in it', () => {
  const m = machine();
  m.read([user(0, SECRET), call(1, 'a'), call(24 * 60, 'b', 3000, { model: 'claude-opus-5-6', effort: 'high' })]);
  expect(m.rec()).toMatchObject({ cls: 'cloud', sid: `cloud:${ID}`, project: 'demo', name: 'A title', units: u(1000) + u(3000), cloud: { partial: false, agents: 0 },
    byDay: { [localDay(T0 + 60e3)]: u(1000), [localDay(T0 + DAY)]: u(3000) },
    efforts: { 'sonnet-5-6': { medium: { calls: 1 } }, 'opus-5-6': { high: { calls: 1 } } } });
  expect(units(m.rec())).toBe(m.rec().units);
});

test('a second read of the same writes nothing, and one with more replaces the totals', () => {
  const m = machine();
  m.read([user(0, 'x'), call(1, 'a')]);
  const head = m.store.head('Alpha');
  m.read([user(0, 'x'), call(1, 'a')]);
  expect(m.store.head('Alpha')).toBe(head);
  m.read([user(0, 'x'), call(1, 'a'), call(2, 'b', 2000)]);
  expect(m.all()).toHaveLength(1);
  expect(m.rec().units).toBe(u(1000) + u(2000));
});

test('a message written in several lines counts once, with its last line\'s usage', () => {
  const m = machine();
  m.read([user(0, 'x'), call(1, 'a', 10), call(1, 'a', 1000)]);
  expect(m.rec().units).toBe(u(1000));
});

test('a read after a compaction holds less: what was counted stays, and what is new is added', () => {
  const m = machine();
  m.read([user(0, 'x'), call(1, 'a'), call(2, 'b')]);
  m.read([call(2, 'b'), compacted(3), call(4, 'c', 5000)]);
  expect(m.rec().units).toBe(2 * u(1000) + u(5000));
  expect(m.rec()).toMatchObject({ compactions: 1, cloud: { partial: false } });
});

test('incomplete is said: a first read already compacted, or a compaction with no call known before it', () => {
  const first = machine();
  first.read([call(2, 'b'), compacted(3), call(4, 'c')]);
  expect(first.rec().cloud.partial).toBe(true);
  const later = machine();
  later.read([user(0, 'x'), call(1, 'a')]);
  later.read([call(8, 'h'), compacted(9), call(10, 'i')]);
  expect(later.rec().cloud.partial).toBe(true);
  later.read([call(8, 'h'), compacted(9), call(10, 'i')]);
  expect(later.rec().cloud.partial, 'it stays so').toBe(true);
});

test('two servers that both read it are one session, and the fuller record counts, also when the other is newer', async () => {
  const a = machine('Alpha');
  const b = machine('Beta');
  a.read([user(0, 'x'), call(1, 'a'), call(2, 'b')]);
  await new Promise((r) => setTimeout(r, 5));
  b.read([call(2, 'b'), compacted(3)]);
  expect(b.rec().at > a.rec().at).toBe(true);
  for (const records of [[a.rec(), b.rec()], [b.rec(), a.rec()]]) {
    const rep = report(records);
    expect([rep.totals.sessions, rep.byMachine.map((x) => x.machine)]).toEqual([1, ['Alpha']]);
  }
});

test('nothing of the conversation is on disk', () => {
  const m = machine();
  m.read([user(0, SECRET), call(1, 'a', 1000, { content: [{ type: 'text', text: SECRET }, { type: 'tool_use', id: 't1', name: 'Agent', input: { prompt: SECRET } }] })]);
  const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]));
  const all = files(m.dir);
  expect(all.some((f) => f.endsWith(`${ID}.json`))).toBe(true);
  for (const f of all) expect(fs.readFileSync(f, 'utf8'), f).not.toContain(SECRET);
  expect(m.rec().cloud.agents).toBe(1);
});

test('a copy that was once counted as a script\'s session is written over with nothing; no other session is', () => {
  const m = machine();
  const copy = (sid, over = {}) => ({ type: 'session', key: `Alpha|${sid}`, sid, start: iso(0), end: iso(5), project: 'demo', wtId: null, name: null, cls: 'headless', tok: { in: 0, out: 9, cr: 0, cw: 0, cw1h: 0 }, units: 5e6, models: { 'sonnet-5-6': { calls: 1, units: 5e6 } }, byDay: { [localDay(T0)]: 5e6 }, ...over });
  m.store.append([copy('c1'), copy('c2'), copy('later', { start: iso(1) }), copy('mine', { wtId: 'w1' }), copy('other', { project: 'else' }), copy('typed', { cls: 'interactive' })]);
  m.read([user(0, 'x'), call(1, 'a')]);
  const left = m.all().filter((r) => r.units === 5e6).map((r) => r.sid).sort();
  expect(left).toEqual(['later', 'mine', 'other', 'typed']);
  expect(report(m.all()).totals.sessions).toBe(5);
  const head = m.store.head('Alpha');
  m.svc.cloudRead({ sessionId: ID, repo: 'Some-Owner/Demo', title: 'A title', raw: text([user(0, 'x'), call(1, 'a')]) });
  expect(m.store.head('Alpha'), 'once').toBe(head);
});

test('what is kept but not yet recorded is recorded after a restart', async () => {
  const m = machine();
  C.createCloudUsageStore(m.cloudDir).add({ sessionId: ID, repo: 'o/demo', title: 'T', raw: text([user(0, 'x'), call(1, 'a')]) });
  m.make().cloudRead({ sessionId: 'session_TESTtwo', repo: 'o/demo', title: 'T', raw: text([user(0, 'y'), call(3, 'z')]) });
  expect(m.rec().units).toBe(u(1000));
});

test('a lost or damaged file never lowers a record, and a damaged one is put aside', () => {
  const m = machine();
  m.read([user(0, 'x'), call(1, 'a'), call(2, 'b')]);
  const file = path.join(m.cloudDir, `${ID}.json`);
  fs.writeFileSync(file, '{"v":1,');
  m.read([call(2, 'b'), compacted(3)]);
  expect(m.rec().units).toBe(2 * u(1000));
  expect(fs.readdirSync(m.cloudDir).some((f) => f.includes('.corrupt-'))).toBe(true);
  expect(m.logs.join('\n')).toContain('left as it is');
});

test('an id that is not a cloud session\'s names no file', () => {
  const m = machine();
  expect(() => m.read([call(1, 'a')], { sessionId: '../../x' })).toThrow('not a cloud session id');
  expect(m.all()).toHaveLength(0);
});

test('the collector passes over the project folders of the cloud clones, and only those', () => {
  const claudeDir = tmp();
  const root = path.join(tmp(), 'cloud-clones');
  const put = (name) => { const d = path.join(claudeDir, 'projects', name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${crypto.randomUUID()}.jsonl`), '{}\n'); };
  const skip = claudeProjectDirName(root);
  for (const name of [skip, `${skip}--read-o--demo`, `${skip}2`, 'C--x-demo']) put(name);
  expect(listSessions(claudeDir).size).toBe(4);
  const left = listSessions(claudeDir, fs, [skip]);
  expect(left.size).toBe(2);
});

test('the report and the weekly page show it, inside the week\'s total, and say what is missing', async () => {
  const m = machine();
  m.read([user(0, 'x'), call(1, 'a', 2e6, { content: [{ type: 'tool_use', id: 't1', name: 'Task', input: {} }] })]);
  const rep = report(m.all());
  const big = Math.round(u(2e6) / 1e5) / 10;
  expect(rep.totals.unitsM).toBe(big);
  expect(rep.cloud).toMatchObject({ unitsM: big, sessions: 1, incomplete: 0, subagentCalls: 1, projects: [{ project: 'demo', unitsM: big }] });
  expect(rep.byClass).toMatchObject([{ cls: 'cloud', unitsM: big }]);
  expect(rep.where.groups.find((g) => g.id === 'cloud').sharePct).toBe(100);
  expect(renderText(rep)).toMatch(/Cloud sessions: .* 1 subagent\(s\) started and not counted/);
  expect(renderText(report([]))).toContain('Cloud sessions: none in this window');
  const data = await retro.buildRetro('2026-12-07', { records: m.all(), now: T0 + 6 * DAY, gh: null, model: null, previous: null, waiting: null, limit: null });
  expect(data.cloud.unitsM).toBe(big);
  expect(retro.renderHtml(data)).toContain('<h2>Cloud sessions</h2>');
  expect(retro.renderHtml(data)).toContain('started on claude.ai');
});

test('the read itself hands the transcript over, before it is deleted; a ledger that fails does not fail the read', async () => {
  const dir = tmp();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(path.join(projects, 'p'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'cloud-clones'));
  const seen = [];
  let fail = false;
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
    child.stdin = { on() {}, end() { setImmediate(() => {
      const id = crypto.randomUUID();
      fs.writeFileSync(path.join(projects, 'p', `${id}.jsonl`), text([user(0, 'hello'), call(1, 'a')]));
      child.stdout.emit('data', `${JSON.stringify({ session_id: id, total_cost_usd: 0 })}\n`);
      child.emit('close', 0);
    }); } };
    return child;
  };
  let t = T0;
  const file = path.join(dir, 'cloud-sessions.json');
  const service = cloudSessions.createCloudSessions({
    file, config: () => ({ enabled: true, environments: { Default: 'env_TEST' }, projects: [{ name: 'one', repo: 'acme/one', environment: 'Default' }] }),
    command: () => ['claude'], projectsRoots: () => [projects], spawn, now: () => t, log: () => {}, env: {}, background: false, isFrozen: () => false,
    ptySpawn: () => { const term = { onData(f) { this.d = f; }, onExit(f) { this.x = f; }, write() {}, kill() {} };
      setImmediate(() => { term.d(`Created cloud session: T\r\nView: https://claude.ai/code/${ID}?from=cli&m=0\r\nResume with: claude --teleport ${ID}\r\n`); term.x({ exitCode: 0 }); }); return term; },
    clones: { ensure: async () => dir, reader: async () => dir, restore: async () => dir },
    onRead: (r) => { seen.push(r); if (fail) throw new Error('disk full'); },
  });
  const started = service.start({ project: 'one', prompt: 'go', requestId: 'req-aaaaaaaa' });
  expect(started.status).toBe(202);
  await expect.poll(() => JSON.parse(fs.readFileSync(file, 'utf8')).sessions[0].sessionId).toBe(ID);
  t += 60e3;
  const id = started.body.session.id;
  const one = await service.transcript(id, true);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ sessionId: ID, repo: 'acme/one' });
  expect(Object.keys(C.readUsage(seen[0].raw).calls)).toEqual(['a|r-a']);
  expect(fs.readdirSync(path.join(projects, 'p'))).toEqual([]);
  expect(fs.readFileSync(file, 'utf8')).not.toContain('"raw"');
  fail = true;
  t += 60e3;
  const two = await service.transcript(id, true);
  expect(seen).toHaveLength(2);
  expect(two.body.messages.length).toBe(one.body.messages.length);
  if (service.shutdown) await service.shutdown();
});
