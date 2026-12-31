// @ts-check
// #1021 - a stuck session nobody saw (lib/stuck-watch.js), its week figure (lib/usage-week.js) and the scan's
// wiring. Pure over made-up session rows, plus one isolated server.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const watch = require('../lib/stuck-watch');
const sup = require('../lib/supervisor');
const workItemLog = require('../lib/work-item-log');
const wk = require('../lib/usage-week');
const { buildReport } = require('../lib/usage-report');
const retro = require('../lib/usage-retro');
const { startServer, until } = require('./supervisor-rig');

const MIN = 60e3;
const HOUR = 60 * MIN;
const T = Date.parse('2026-12-07T06:00:00Z');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LEAD = id(1);

/** A session that last did something at T, idle, with an item still open. */
const row = (extra = {}, brief = {}) => ({
  id: LEAD, status: 'idle', ...extra,
  brief: { items: [{ ref: '#1', state: 'in-progress' }], turnAt: T - MIN, stoppedAt: T, ...brief },
});
const servers = (rows, more = []) => [{ name: 'alpha', ok: true, sessions: rows }, ...more];
/** Scans every 4 minutes from [from] to [to]; the lines written, and the state after. */
function run(list, { from = T, to = T + 4 * HOUR, state = watch.seedState([]), every = 4 * MIN, ...input } = {}) {
  const lines = [];
  let s = state;
  for (let now = from; now <= to; now += every) {
    const out = watch.stuckScan(s, { graph: sup.buildGraph(list, now), now, ...input });
    s = out.state;
    lines.push(...out.lines);
  }
  return { state: s, lines, stuck: lines.filter((l) => l.event === 'stuck'), watching: lines.filter((l) => l.event === 'watching') };
}
const stuckOf = (rows, o) => run(servers(rows), o).stuck;

test.describe('#1021 which session is stuck', () => {
  test('unfinished, nothing under it, silent 3 h: one line, at 3 h and not before', () => {
    expect(stuckOf([row()], { to: T + 3 * HOUR - 4 * MIN })).toEqual([]);
    const out = run(servers([row()]), { to: T + 8 * HOUR });
    expect(out.stuck).toEqual([{ event: 'stuck', at: T + 3 * HOUR, key: `${LEAD}|${T}`, id: LEAD, server: 'alpha', since: T, silentMs: 3 * HOUR }]);
    expect(stuckOf([row({ status: 'working' })])).toHaveLength(1);
  });

  test('silence is counted from the latest thing it did, this server\'s last hook included', () => {
    for (const later of [{ turnAt: T + 2 * HOUR }, { stoppedAt: T + 2 * HOUR }, { reportAt: T + 2 * HOUR }, { now: { text: 'x', at: T + 2 * HOUR } }]) {
      expect(stuckOf([row({}, later)]), Object.keys(later)[0]).toEqual([]);
    }
    expect(stuckOf([row()], { hooks: new Map([[LEAD, T + 2 * HOUR]]) })).toEqual([]);
  });

  test('a time ahead of this clock (a peer\'s) is silent only once it has passed', () => {
    expect(stuckOf([row({}, { stoppedAt: T + 2 * HOUR })], { to: T + 4 * HOUR })).toEqual([]);
    expect(stuckOf([row({}, { stoppedAt: T + 2 * HOUR })], { to: T + 6 * HOUR })).toHaveLength(1);
  });

  test('a session with no time on record is not judged', () => {
    expect(stuckOf([row({}, { turnAt: undefined, stoppedAt: undefined })])).toEqual([]);
  });

  test('delivered, dropped from the tracker, done or waiting on you: not unfinished', () => {
    for (const state of ['committed', 'ready-for-test', 'done']) expect(stuckOf([row({}, { items: [{ ref: '#1', state }] })]), state).toEqual([]);
    expect(stuckOf([row({}, { items: [] })])).toEqual([]);
    expect(stuckOf([row({}, { items: [{ ref: '#0', state: 'in-progress' }] })])).toEqual([]);
    for (const on of ['done', 'you']) expect(stuckOf([row({}, { wait: { on, what: 'x', at: T } })]), on).toEqual([]);
    expect(stuckOf([row({}, { wait: { on: 'self', what: 'x', at: T } })])).toHaveLength(1);
  });

  test('anything that explains the silence, or a session that is not one to judge', () => {
    const cases = {
      'status waiting': [row({ status: 'waiting' })],
      'live work': [row({ backgroundTasks: [{ kind: 'command' }] })],
      'a live child': [row(), { id: id(2), status: 'idle', spawn: { parentId: LEAD }, brief: {} }],
      capped: [row({ capBlocked: true })],
      compacting: [row({ compacting: true })],
      'handed off': [row({}, { handoff: { state: 'kept', successorId: id(9), at: T } })],
      'a watched target': [row({}, { wait: { on: 'external', what: 'x', at: T, target: { kind: 'session', id: id(9) } } })],
      supervisor: [row({ role: 'supervisor' })],
      service: [row({ service: 'duet-bridge' })],
    };
    for (const [what, rows] of Object.entries(cases)) {
      const node = sup.buildGraph(servers(rows), T).nodes[0];
      if (what === 'handed off') expect(Boolean(node.handedOff || node.handoffBlock), 'the fixture is a hand-off').toBe(true);
      if (what === 'a watched target') expect(sup.wakeable(node), 'the fixture has a target').toBe(true);
      if (what === 'service') expect(node.service, 'the fixture is a service').toBeTruthy();
      expect(stuckOf(rows), what).toEqual([]);
    }
  });

  test('a question it holds for the owner is waiting on the owner, not stuck', () => {
    const asks = [{ question: 'which one?', options: [{ label: 'a' }, { label: 'b' }] }];
    expect(stuckOf([row({}, { asks })]), 'a reported ask').toEqual([]);
    expect(stuckOf([row({}, { possibleAsk: { text: 'Shall I?', at: T } })]), 'one only in its reply').toEqual([]);
  });

  test('a quiet spell something explained starts the count over', () => {
    const busy = run(servers([row({ backgroundTasks: [{ kind: 'command' }] })]), { to: T + 5 * HOUR });
    const after = (to) => run(servers([row()]), { state: busy.state, from: T + 5 * HOUR + 4 * MIN, to }).stuck;
    expect(after(T + 7 * HOUR)).toEqual([]);
    expect(after(T + 9 * HOUR)).toHaveLength(1);
  });

  test('a supervisor case opened since it last did anything means somebody saw it', () => {
    expect(stuckOf([row()], { cases: [{ sessionId: LEAD, openedAt: T + HOUR }] })).toEqual([]);
    expect(stuckOf([row()], { cases: [{ sessionId: LEAD, openedAt: T - HOUR }] })).toHaveLength(1);
    expect(stuckOf([row()], { cases: [{ sessionId: id(9), openedAt: T + HOUR }] })).toHaveLength(1);
  });
});

test.describe('#1021 episodes and watched time', () => {
  test('one line per episode across restarts, seeded from both generations of the log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-stuck-'));
    const file = path.join(dir, 'stuck.jsonl');
    try {
      const first = run(servers([row()]), { hooks: new Map([[LEAD, T + MIN]]), to: T + 4 * HOUR });
      expect(first.stuck).toHaveLength(1);
      // the line now lies in the rotated generation
      workItemLog.appendLines(`${file}.1`, first.lines);
      workItemLog.appendLines(file, [{ event: 'watching', at: T + 4 * HOUR }]);
      const seeded = () => watch.seedState(workItemLog.readLines(file));
      // a restart forgets the hook: the activity reads earlier, and it is the same episode
      expect(run(servers([row()]), { state: seeded(), from: T + 5 * HOUR, to: T + 12 * HOUR }).stuck).toEqual([]);
      // it did something and stopped again: a new one
      const again = run(servers([row({}, { stoppedAt: T + 5 * HOUR })]), { state: seeded(), from: T + 5 * HOUR, to: T + 12 * HOUR });
      expect(again.stuck.map((l) => l.key)).toEqual([`${LEAD}|${T + 5 * HOUR}`]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('time nobody scanned does not count: a restart or a sleeping laptop starts no session at hours silent', () => {
    const late = T + 10 * HOUR;
    expect(run(servers([row()]), { from: late, to: late + 2 * HOUR }).stuck).toEqual([]);
    const before = run(servers([row()]), { to: T + 2 * HOUR });
    expect(run(servers([row()]), { state: before.state, from: late, to: late + 56 * MIN }).stuck).toEqual([]);
    expect(run(servers([row()]), { state: before.state, from: late, to: late + 2 * HOUR }).stuck).toHaveLength(1);
  });

  test('a usage freeze: nothing judged, nothing watched, no time counted', () => {
    const before = run(servers([row()]), { to: T + 2 * HOUR });
    const frozen = run(servers([row()]), { state: before.state, from: T + 2 * HOUR + 4 * MIN, to: T + 8 * HOUR, frozen: true });
    expect(frozen.lines).toEqual([]);
    expect(run(servers([row()]), { state: frozen.state, from: T + 8 * HOUR + 4 * MIN, to: T + 8 * HOUR + 56 * MIN }).stuck).toEqual([]);
  });

  test('a watching line at most once an hour, the first one at the first scan', () => {
    const out = run(servers([]), { to: T + 3 * HOUR - 4 * MIN });
    expect(out.watching.map((l) => l.at)).toEqual([T, T + HOUR, T + 2 * HOUR]);
    expect(run(servers([]), { state: watch.seedState(out.lines), from: T + 2 * HOUR + 8 * MIN, to: T + 2 * HOUR + 30 * MIN }).lines).toEqual([]);
  });

  test('a server never heard from could hold anybody\'s child: nothing is judged and the hour is not watched', () => {
    const out = run(servers([row()], [{ name: 'beta', ok: false, reason: 'off' }]), { to: T + 6 * HOUR });
    expect(out.lines).toEqual([]);
  });

  test('a server that stops answering: the lead of a child it held is not judged, another session is', () => {
    const rows = [row(), row({ id: id(3) })];
    const child = { id: id(2), status: 'working', spawn: { parentId: LEAD }, brief: {} };
    const heard = run(servers(rows, [{ name: 'beta', ok: true, sessions: [child] }]), { to: T + HOUR });
    const out = run(servers(rows, [{ name: 'beta', ok: false, reason: 'off' }]), { state: heard.state, from: T + HOUR + 4 * MIN, to: T + 8 * HOUR });
    expect(out.stuck.map((l) => l.id)).toEqual([id(3)]);
    expect(out.watching.length).toBeGreaterThan(0);
  });
});

test.describe('#1021 the week figure', () => {
  const WEEK = '2026-12-07';
  const absent = () => ({ state: 'absent', lines: [], from: null, first: null });
  const roll = (lines) => {
    const logs = Object.fromEntries(Object.keys(wk.TIME_FIELD).map((k) => [k, k === 'stuck' ? { state: 'ok', lines, from: null, first: lines[0].at } : absent()]));
    const out = wk.rollupLogs(logs);
    return wk.mergeWeek(null, out.weeks[WEEK], out.meta, WEEK);
  };
  const beats = (n) => Array.from({ length: n }, (_, i) => ({ event: 'watching', at: Date.parse(`${WEEK}T00:00:00Z`) + i * HOUR }));
  const found = { event: 'stuck', at: Date.parse(`${WEEK}T09:00:00Z`), key: 'x|1' };

  test('a week watched under half of it has no figure; a watched one with none reads 0', () => {
    expect(roll([...beats(83), found])).not.toHaveProperty('stuck');
    expect(roll([...beats(84), found]).stuck).toEqual({ n: 1 });
    expect(roll(beats(84)).stuck).toEqual({ n: 0 });
    // two lines of one hour are one watched hour
    expect(roll([...beats(83), ...beats(83)])).not.toHaveProperty('stuck');
  });

  test('no log is "not recorded", and the report sums the machines that sent one', () => {
    const logs = Object.fromEntries(Object.keys(wk.TIME_FIELD).map((k) => [k, absent()]));
    expect(wk.rollupLogs(logs).weeks).toEqual({});
    const week = (origin, figures) => ({ type: 'week', origin, at: '2026-12-14T00:00:00Z', week: WEEK, ...figures });
    const now = new Date(2026, 11, 13, 12).getTime();
    const ops = (records) => buildReport(records, { now, days: 7 }).howIWork.weeks.find((w) => w.week === WEEK).ops;
    expect(ops([week('Alpha', { stuck: { n: 0 } })]).stuck).toEqual({ n: 0 });
    expect(ops([week('Alpha', { stuck: { n: 2 } }), week('Beta', { stuck: { n: 1 } })]).stuck).toEqual({ n: 3 });
    const m = retro.METRICS.find((x) => x.id === 'stuck_unseen');
    expect(m).toMatchObject({ area: 'reliability', kind: 'count', better: 'down', source: 'ops', opsKey: 'stuck' });
    expect(m.get({ ops: { stuck: { n: 0 } } })).toBe(0);
    expect(m.get({ ops: { stuck: null } })).toBeNull();
  });
});

test.describe.serial('#1021 the supervisor scan writes the log', () => {
  test.setTimeout(90000);
  let dir; let server;
  test.beforeAll(async () => {
    const port = 18460 + Math.floor(Math.random() * 30);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-stuck-srv-'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'alpha', leases: { authority: 'self' } }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [crypto.randomBytes(32).toString('hex')]: { expires: Date.now() + HOUR, label: 'spec' } }));
    server = await startServer(dir, port, 'stuck');
  });
  test.afterAll(async () => {
    if (server) await server.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('after a scan the log says recording began', async () => {
    const lines = () => workItemLog.readLines(path.join(dir, 'stuck.jsonl'));
    await until(async () => lines().length > 0, `a watching line\n${server.log().slice(-1500)}`);
    expect(lines()[0]).toMatchObject({ event: 'watching' });
  });
});
