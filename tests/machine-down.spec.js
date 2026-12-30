// @ts-check
// #1021 part 3 - one alert when a machine of the cluster goes down (lib/machine-down.js): the rules, then a real server that
// watches three peers (healthy, dead, asleep) and a deputy that watches it.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const http = require('http');
const path = require('path');
const m = require('../lib/machine-down');
const { bootRig } = require('./mc-request-rig');
const { sleep, until } = require('./supervisor-rig');

const T0 = 1_800_000_000_000;
const MIN = 60e3;
const cfg = m.downConfig({ sleeps: ['Laptop'] });
/** Runs minutes [from, to) with one answer; -> {state, due: [[minute, name, reading]]} */
function run(state, name, answer, from, to, c = cfg) {
  const due = [];
  for (let i = from; i < to; i++) {
    const now = T0 + i * MIN;
    const r = m.step(state, [{ name, ...answer }], c, now);
    state = r.due.length ? m.told(r.state, r.due.map((d) => d.name), now) : r.state;
    for (const d of r.due) due.push([i, d.name, d.reading]);
  }
  return { state, due };
}
const DOWN = { ok: false, reason: 'Timeout' };
const UP = { ok: true };

test.describe('#1021 when a machine counts as down', () => {
  test('once after ten minutes, never again while it stays down, and again only after half an hour up', () => {
    const a = run(new Map(), 'Box', DOWN, 0, 3000);
    expect(a.due).toEqual([[10, 'Box', 'silent']]);
    const b = run(a.state, 'Box', UP, 3000, 3020); // up for 20 minutes only
    const c = run(b.state, 'Box', DOWN, 3020, 3100);
    expect(c.due).toEqual([]);
    const d = run(c.state, 'Box', UP, 3100, 3131);
    expect(run(d.state, 'Box', DOWN, 3131, 3200).due).toEqual([[3141, 'Box', 'silent']]);
  });

  test('short breaks never add up, and a hot restart is none', () => {
    let state = new Map();
    for (let i = 0; i < 200; i += 10) {
      const a = run(state, 'Box', DOWN, i, i + 9); const b = run(a.state, 'Box', UP, i + 9, i + 10);
      expect(a.due).toEqual([]); state = b.state;
    }
  });

  test('a machine that sleeps is never told of for its silence; web-terminal broken on it while awake is', () => {
    expect(run(new Map(), 'Laptop', DOWN, 0, 3000).due).toEqual([]);
    const slept = run(new Map(), 'Laptop', DOWN, 0, 300);
    expect(run(slept.state, 'Laptop', { ok: false, reason: 'HTTP 502' }, 300, 400).due).toEqual([[310, 'Laptop', 'broken']]);
  });

  test('a refused login or a missing token is not an outage', () => {
    expect(m.readingOf({ ok: false, reason: 'no stored token' })).toBeNull();
    for (const reason of ['HTTP 401', 'HTTP 404', 'not a session list']) expect(m.readingOf({ ok: false, reason }), reason).toBe('up');
    for (const reason of ['HTTP 502', 'connect ECONNREFUSED 100.1.1.1:443']) expect(m.readingOf({ ok: false, reason }), reason).toBe('broken');
    for (const reason of ['Timeout', 'unreachable', undefined]) expect(m.readingOf({ ok: false, reason })).toBe('silent');
    // Its web server answers a request that needs no worker: a stuck worker (Timeout) and a dead one (HTTP 500) alike.
    for (const reason of ['Timeout', 'HTTP 500']) expect(m.readingOf({ ok: false, reason, web: true }), reason).toBe('stuck');
    expect(run(new Map(), 'Box', { ok: false, reason: 'HTTP 401' }, 0, 60).due).toEqual([]);
  });

  test('a restart of the watcher keeps what was told; a long gap in its own scans starts the count over', () => {
    const a = run(new Map(), 'Box', DOWN, 0, 30);
    const read = m.readState(JSON.parse(JSON.stringify([...a.state])));
    expect(run(read, 'Box', DOWN, 200, 260).due).toEqual([]);
    const early = run(new Map(), 'Box', DOWN, 0, 5);
    expect(run(early.state, 'Box', DOWN, 60, 80).due).toEqual([[70, 'Box', 'silent']]);
    expect(m.readState({ x: 1 }).size).toBe(0);
    expect(m.readState([['Box', { seenAt: 'x' }], 4, ['Y', null]]).size).toBe(0);
  });

  test('a sleeping machine whose worker is stuck while it is awake is told of', () => {
    expect(run(new Map(), 'Laptop', { ok: false, reason: 'Timeout', web: true }, 0, 30).due).toEqual([[10, 'Laptop', 'stuck']]);
  });

  test('nothing answers at all: one word about the watcher\'s own network, none per machine', () => {
    const scan = (state, a, i, c = cfg) => m.step(state, a, c, T0 + i * MIN);
    const all = (A, B, L) => [{ name: 'A', ...A }, { name: 'B', ...B }, { name: 'Laptop', ...L }];
    let state = new Map(); const due = [];
    const go = (from, to, list) => { for (let i = from; i < to; i++) { const r = scan(state, list, i); state = m.told(r.state, r.due.map((d) => d.name), T0 + i * MIN); due.push(...r.due.map((d) => [i, d.name, d.names || null])); } };
    go(0, 60, all(DOWN, DOWN, DOWN));
    expect(due).toEqual([[10, m.ALONE, ['A', 'B']]]);
    due.length = 0;
    go(60, 70, all(UP, DOWN, DOWN)); // the network is back; B counts from here
    expect(due).toEqual([]);
    go(70, 80, all(UP, DOWN, DOWN));
    expect(due).toEqual([[70, 'B', null]]);
    // A sleeping machine that answers proves the network: then each one is told of itself.
    state = new Map(); due.length = 0;
    go(0, 12, all(DOWN, DOWN, UP));
    expect(due).toEqual([[10, 'A', null], [10, 'B', null]]);
    const a = m.alertOf({ name: m.ALONE, since: T0, reading: 'silent', names: ['A', 'B'] }, { from: 'Hub', now: T0 + 10 * MIN });
    expect([a.title, a.message]).toEqual(['Hub reaches no other machine', 'No answer from A, B for 10 minutes. The network of Hub may be down, or all of them are. You are told once.']);
  });

  test('the deputy: another machine that answers is the proof, and is never told of itself', () => {
    const scan = (w, i, state) => m.step(state, [{ name: 'Hub', ...DOWN }, { name: 'W', watch: false, ...w }], cfg, T0 + i * MIN);
    const names = (w) => { let state = new Map(); const out = []; for (let i = 0; i < 12; i++) { const r = scan(w, i, state); state = r.state; out.push(...r.due.map((d) => d.name)); } expect(state.has('W')).toBe(false); return [...new Set(out)]; };
    expect(names(UP)).toEqual(['Hub']);
    expect(names({ ok: false, reason: 'HTTP 502' })).toEqual(['Hub']);
    expect(names(DOWN)).toEqual([m.ALONE]);
  });

  test('a word the owner never saw is not a told one: the next outage is told', () => {
    const a = run(new Map(), 'Box', DOWN, 0, 20);
    const up = m.step(a.state, [{ name: 'Box', ...UP }], cfg, T0 + 20 * MIN);
    expect(up.back).toEqual(['Box']);
    expect(run(m.untold(up.state, up.back), 'Box', DOWN, 21, 40).due).toEqual([[31, 'Box', 'silent']]);
    expect(run(up.state, 'Box', DOWN, 21, 40).due).toEqual([]);
    expect(m.step(up.state, [{ name: 'Box', ...UP }], cfg, T0 + 21 * MIN).back).toEqual([]);
  });

  test('a slow scan is no gap, and a failed send waits longer each time', () => {
    const slow = { ...cfg, gapMs: 3 * 6 * MIN }; let state = new Map(); const due = [];
    for (let i = 0; i < 30; i += 6) { const r = m.step(state, [{ name: 'Box', ...DOWN }], slow, T0 + i * MIN); state = r.state; due.push(...r.due.map(() => i)); }
    expect(due).toEqual([12, 18, 24]);
    const next = (n) => [1, 5, 15, 60].find((min) => m.mayRetry({ n, at: T0 }, T0 + min * MIN));
    expect([m.mayRetry(undefined, T0), next(1), next(2), next(3), next(9)]).toEqual([true, 1, 5, 15, 15]);
  });

  test('config: on by default, off with false; nonsense keeps the defaults', () => {
    expect(m.downConfig(null)).toEqual({ enabled: true, deputy: false, afterMin: 10, rearmMin: 30, sleeps: [] });
    expect(m.downConfig(false).enabled).toBe(false);
    expect(m.downConfig({ enabled: false }).enabled).toBe(false);
    expect(m.downConfig({ afterMin: '5', rearmMin: -1, sleeps: 'x', deputy: 'yes' })).toEqual(m.downConfig(null));
  });
});

test.describe.serial('#1021 on real servers', () => {
  test.setTimeout(120000);
  const ntfy = { claudeAccountAutoSwitch: { ntfy: { topic: 'spec' } } };
  const env = { WT_NTFY_TEST: '1' };
  /** @type {any} */ let A; /** @type {any} */ let D; /** @type {any} */ let good;
  let healthy = true; let hang = false; let port = 0;
  const items = async (s) => (await (await s.c.owner.get('/api/push/ntfy-test-sink')).json()).items.filter((i) => / is down$/.test(i.title));
  const sockets = new Set();
  const open = () => new Promise((r) => {
    good = http.createServer((q, res) => { if (hang && q.url.startsWith('/api/sessions')) return; res.statusCode = healthy ? 200 : 502; res.end('[]'); }).listen(port, '127.0.0.1', () => { port = good.address().port; r(null); });
    good.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  });

  test.beforeAll(async () => {
    await open();
    const url = `http://127.0.0.1:${port}`;
    A = await bootRig('md', 18830, { env: { ...env }, peerUrl: url, config: { ...ntfy, machineDown: { afterMin: 10, rearmMin: 1 } } });
  });
  test.afterAll(async () => { if (D) await D.stop(); if (A) await A.stop(); for (const s of sockets) s.destroy(); if (good) good.close(); });

  test('a healthy peer gives no alert; one that breaks gives one, with what still answers; it stays one', async () => {
    await sleep(5000); // longer than ten shortened minutes
    expect(await items(A)).toEqual([]);
    healthy = false;
    const got = await until(async () => { const l = await items(A); return l.length ? l : null; }, 'the alert');
    expect(got[0].title).toBe('beta is down');
    expect(got[0].message).toContain('its web-terminal does not');
    await sleep(6000);
    expect((await items(A)).length + got.length - 1).toBeLessThanOrEqual(1);
    const log = fs.readFileSync(path.join(A.dir, 'handoffs', 'supervisor-log.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"event":"machine-down"'));
    expect(log.length).toBe(1);
  });

  test('a machine whose sessions hang while its web server answers is told of as stuck', async () => {
    healthy = true;
    await until(() => fs.readFileSync(path.join(A.dir, 'handoffs', 'machine-down.json'), 'utf8').includes('"told":null'), 'it was up long enough to be told of again');
    hang = true;
    const got = await until(async () => { const l = (await items(A)).filter((i) => i.message.includes('is stuck')); return l.length ? l : null; }, 'the word about the stuck machine', 60000);
    expect(got[0].title).toBe('beta is down');
    hang = false;
  });

  test('quiet hours hold the word; a machine back before they end takes it along, and its next outage is told', async () => {
    const quiet = async (on) => expect((await A.c.owner.post('/api/test/quiet', { data: { quiet: on } })).ok()).toBe(true);
    const file = (n) => { try { return fs.readFileSync(path.join(A.dir, n), 'utf8'); } catch { return ''; } };
    await until(() => file('handoffs/machine-down.json').includes('"told":null'), 'it was up long enough to be told of again');
    await items(A);
    const cf = path.join(A.dir, 'config.json'); const c0 = JSON.parse(file('config.json'));
    fs.writeFileSync(cf, JSON.stringify({ ...c0, machineDown: { afterMin: 10, rearmMin: 1000 } })); // so only the dropped word can clear "told"
    await quiet(true);
    healthy = false;
    await until(() => file('quiet-notices.json').includes('machine-down|beta'), 'the held word');
    healthy = true;
    await until(() => !file('quiet-notices.json').includes('machine-down|beta'), 'the held word dropped');
    expect(file('handoffs/machine-down.json')).toContain('"told":null');
    healthy = false;
    await quiet(false);
    const got = await until(async () => { const l = await items(A); return l.length ? l : null; }, 'the word about the second outage');
    expect(got.map((i) => i.title)).toEqual(['beta is down']);
    healthy = true;
  });

  test('the deputy tells when the authority itself is gone, once', async () => {
    const f = A.S.base;
    // The authority's own worker stuck: its web server still answers, so only a request that needs the worker shows it.
    hang = true; healthy = true;
    const url = `http://127.0.0.1:${port}`;
    const X = await bootRig('mdx', 18930, { env, peerUrl: url, config: { ...ntfy, serverName: 'gamma', leases: { authority: 'beta' }, machineDown: { deputy: true } } });
    try {
      const l = await until(async () => { const i = await items(X); return i.length ? i : null; }, 'the word about the stuck authority', 90000);
      expect(l.map((i) => i.title)).toEqual(['beta is down']);
      expect(l[0].message).toContain('is stuck');
    } finally { await X.stop(); hang = false; }
    D = await bootRig('mdd', 18880, { env, config: { ...ntfy, serverName: 'beta', leases: { authority: 'alpha' }, cluster: [{ name: 'alpha', url: f }], machineDown: { deputy: true } } });
    await sleep(5000);
    expect(await items(D)).toEqual([]);
    await A.stop(); A = null;
    const got = await until(async () => { const l = await items(D); return l.length ? l : null; }, 'the word about the authority');
    expect(got.map((i) => i.title)).toEqual(['alpha is down']);
    await sleep(5000);
    const log = fs.readFileSync(path.join(D.dir, 'handoffs', 'supervisor-log.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"event":"machine-down"'));
    expect(log.length).toBe(1);
  });
});
