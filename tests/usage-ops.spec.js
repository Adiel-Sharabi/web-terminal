// @ts-check
// #612 - the operations recorders: test runs, lease waits, undelivered input, machine health,
// review findings. Pure line shapes first (lib/usage-ops.js), then each writer end to end:
// the lease broker's commit, the Playwright reporter, the review CLI, and the suite's own
// server (its start line, and a refused oversize frame). Counts, names and times only.
const { test, expect } = require('@playwright/test');
const WebSocket = require('ws');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { BASE, AUTH, authCtx, emptyCwd } = require('./test-helpers');
const ops = require('../lib/usage-ops');
const L = require('../lib/leases');
const { createLeaseBroker } = require('../lib/lease-broker');
const RunLogReporter = require('../scripts/playwright-run-log');

const ROOT = path.join(__dirname, '..');
const linesOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wt612-'));
const rmTmp = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* left for the OS */ } };
const T0 = Date.parse('2026-12-07T08:00:00Z');

test.describe('#612 operations recorders - line shapes', () => {
  test('a test run: counts by outcome, failing specs capped, files ranked by time', () => {
    const tests = [];
    for (let i = 0; i < 25; i++) tests.push({ file: 'tests/a.spec.js', line: i + 1, title: `fails ${i}`, outcome: 'unexpected', ms: 10 });
    tests.push({ file: 'tests/b.spec.js', line: 3, title: 'slow', outcome: 'expected', ms: 5000 });
    tests.push({ file: 'tests/c.spec.js', line: 4, title: 'flaky', outcome: 'flaky', ms: 100 });
    tests.push({ file: 'tests/c.spec.js', line: 9, title: 'skipped', outcome: 'skipped', ms: 0 });
    const r = ops.testRunRecord({ machine: 'Home', branch: 'feat/x', commit: 'abc1234', ci: false, status: 'failed', startedAt: T0, durationMs: 61234.4, tests }, T0 + 61234);
    expect(r).toMatchObject({ event: 'test-run', status: 'failed', tests: 28, files: 3, passed: 1, failed: 25, flaky: 1, skipped: 1, durationMs: 61234 });
    expect(r.failing).toHaveLength(ops.FAILING_KEEP);
    expect(r.failing[0]).toBe('tests/a.spec.js:1 fails 0');
    expect(r.slowest.map((s) => s.file)).toEqual(['tests/b.spec.js', 'tests/a.spec.js', 'tests/c.spec.js']);
    expect(r.slowest[1].ms).toBe(250);
  });

  test('a lease that ended: wait from asked to granted, hold from granted to the end; an unserved waiter has no hold', () => {
    let s = L.emptyState('t1');
    const req = (sid) => ({ resource: 'build:suite', ttlSec: 3600, heartbeatSec: 0, sessionId: sid, role: 'suite', meta: null, node: 'self', server: 'Home' });
    let n = 0;
    const id = () => `00000000-0000-4000-8000-00000000000${++n}`;
    s = L.request(s, req('aaaaaaaa-0000-4000-8000-000000000001'), T0, id).state;          // held at once
    s = L.request(s, req('aaaaaaaa-0000-4000-8000-000000000002'), T0 + 60e3, id).state;   // waits
    s = L.request(s, req('aaaaaaaa-0000-4000-8000-000000000003'), T0 + 90e3, id).state;   // waits behind it
    const before = s;
    const r1 = L.release(s, '00000000-0000-4000-8000-000000000001', 'released', T0 + 600e3); // the second is granted
    s = r1.state;
    const r2 = L.release(s, '00000000-0000-4000-8000-000000000003', 'released', T0 + 700e3); // the third gives up
    const recs = ops.leaseEndRecords(before, r2.state);
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({ event: 'lease-ended', resource: 'build:suite', server: 'Home', role: 'suite', why: 'released', granted: true, waitMs: 0, holdMs: 600e3 });
    expect(recs[1]).toMatchObject({ granted: false, waitMs: 610e3, holdMs: null });
    // Already-ended leases are never logged twice.
    expect(ops.leaseEndRecords(r2.state, r2.state)).toEqual([]);
    // No session id, holder node or meta leaves the authority.
    expect(Object.keys(recs[0]).sort()).toEqual(['event', 'granted', 'holdMs', 'resource', 'role', 'server', 't', 'waitMs', 'why']);
  });

  test('delivery lines: three known events only, no text field', () => {
    expect(ops.deliveryRecord('typed-text', { id: 'x' }, T0)).toBeNull();
    const r = ops.deliveryRecord('input-dropped', { id: 's1', reason: 'over-cap', bytes: 300000, text: 'secret words' }, T0);
    expect(r).toEqual({ t: new Date(T0).toISOString(), event: 'input-dropped', id: 's1', reason: 'over-cap', bytes: 300000 });
    // The cluster proxy's id comes from a URL: anything but a session id is not kept.
    expect(ops.deliveryRecord('input-dropped', { id: 'hello there, words', reason: 'buffer-full' }, T0).id).toBeNull();
  });

  test('health: the sample carries numbers only - the monitor crash text never comes along', () => {
    const monitor = ops.monitorNumbers({
      monitorStartedAt: '2026-12-05T02:20:49.984Z',
      worker: { pid: 14996, startedAt: '2026-12-05T02:20:49.988Z', restarts: 0, totalCrashes: 0, lastCrash: null },
      web: { pid: 17360, startedAt: '2026-12-07T08:27:29.677Z', restarts: 1, totalCrashes: 1, lastCrash: { error: 'at C:\\Users\\x\\secret.js' } },
    });
    expect(JSON.stringify(monitor)).not.toContain('secret');
    expect(monitor.web).toEqual({ pid: 17360, startedAt: '2026-12-07T08:27:29.677Z', restarts: 1, crashes: 1 });
    const GB = 1024 ** 3;
    const r = ops.healthSampleRecord({
      machine: 'Home', version: '1.149.0', uptimeSec: 3600.4, proc: { rss: 300 * 1024 * 1024, heapUsed: 120 * 1024 * 1024 }, errors: 4, monitor, workerPid: 14996,
      profile: { cpu: { pct: 12 }, memory: { availBytes: 8.25 * GB, totalBytes: 32 * GB }, commit: { availBytes: 20 * GB, totalBytes: 40 * GB },
        disks: [{ root: 'C:', freeBytes: 225 * GB, totalBytes: 930 * GB, level: 'ok' }], sessions: { count: 7 }, uptimeSec: 99999 },
    }, T0);
    expect(r).toMatchObject({ event: 'sample', uptimeSec: 3600, hostUptimeSec: 99999, rssMb: 300, heapMb: 120, memFreeGb: 8.3, memTotalGb: 32, commitFreeGb: 20, cpuPct: 12, sessions: 7, errors: 4, workerPid: 14996 });
    expect(r.disks).toEqual([{ root: 'C:', freeGb: 225, totalGb: 930 }]);
    // An unreadable profile is a sample with gaps, never a throw.
    expect(ops.healthSampleRecord({ machine: 'Home' }, T0)).toMatchObject({ memFreeGb: null, disks: null, sessions: null });
  });

  test('error lines are counted once each, and the original console.error still prints', () => {
    const printed = [];
    const con = { error: (...a) => printed.push(a.join(' ')) };
    const c = ops.errorCounter(con);
    con.error('a'); con.error('b');
    expect(c.take()).toBe(2);
    expect(c.take()).toBe(0);
    expect(printed).toEqual(['a', 'b']);
  });

  test('a review: counts validated, verdict derived, nothing free-form', () => {
    expect(ops.reviewRecord({ ref: 'fix stuff', reviewer: 'opus' }, T0).error).toMatch(/--ref/);
    expect(ops.reviewRecord({ ref: '#612', reviewer: 'two words' }, T0).error).toMatch(/--reviewer/);
    expect(ops.reviewRecord({ ref: '#612', reviewer: 'opus', must: '-1' }, T0).error).toMatch(/--must/);
    expect(ops.reviewRecord({ ref: '#612', reviewer: 'opus', nit: '1', fixed: '2' }, T0).error).toMatch(/--fixed/);
    expect(ops.reviewRecord({ ref: '#612', reviewer: 'opus', nit: '2', fixed: '1' }, T0)).toMatchObject({ findings: 2, fixed: 1, verdict: 'clean', pr: null });
    expect(ops.reviewRecord({ ref: 'ado:25778', reviewer: 'pre-pr', must: '1', should: '2', pr: '613' }, T0)).toMatchObject({ findings: 3, verdict: 'issues', pr: 613 });
  });
});

test.describe('#612 operations recorders - writers', () => {
  let dir;
  test.beforeEach(() => { dir = tmp(); });
  test.afterEach(() => rmTmp(dir));

  test('the lease authority logs each lease that ends, once, from its save', async () => {
    let clock = T0;
    const ended = [];
    const b = createLeaseBroker({
      stateFile: path.join(dir, 'leases.json'), recordsFile: path.join(dir, 'records.json'), checkoutDir: ROOT,
      leasesConfig: () => ({ authority: 'self' }), cluster: () => [], publicUrl: () => null, serverName: () => 'solo',
      clusterToken: () => null, fetch: async () => { throw new Error('unused'); }, listLocalSessionIds: async () => [], readMachine: async () => null,
      protectedPids: () => [], log: () => {}, error: () => {}, now: () => clock,
      recordEnded: (prev, next) => ended.push(...ops.leaseEndRecords(prev, next)),
    });
    const res = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (x) => { r.body = x; return r; }; return r; };
    const call = async (fn, req) => { const r = res(); await fn({ params: {}, body: {}, query: {}, headers: {}, ...req }, r); return r; };
    const A = 'aaaaaaaa-0000-4000-8000-000000000001';
    const created = await call(b.routes.create, { body: { resource: 'build:merge', holderSessionId: A } });
    expect(created.code).toBe(200);
    clock += 5 * 60e3;
    expect((await call(b.routes.release, { params: { id: created.body.lease.id }, body: { holderSessionId: A } })).code).toBe(200);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ resource: 'build:merge', granted: true, waitMs: 0, holdMs: 5 * 60e3, why: 'released' });
    // A later save that ends nothing logs nothing.
    await call(b.routes.create, { body: { resource: 'build:other', holderSessionId: A } });
    expect(ended).toHaveLength(1);
    // A recorder that throws never fails the change it records.
    const c2 = createLeaseBroker({
      stateFile: path.join(dir, 'leases2.json'), recordsFile: path.join(dir, 'records2.json'), checkoutDir: ROOT,
      leasesConfig: () => ({ authority: 'self' }), cluster: () => [], publicUrl: () => null, serverName: () => 'solo',
      clusterToken: () => null, fetch: async () => { throw new Error('unused'); }, listLocalSessionIds: async () => [], readMachine: async () => null,
      protectedPids: () => [], log: () => {}, error: () => {}, recordEnded: () => { throw new Error('disk full'); },
    });
    const l2 = await call(c2.routes.create, { body: { resource: 'build:merge', holderSessionId: A } });
    expect((await call(c2.routes.release, { params: { id: l2.body.lease.id }, body: { holderSessionId: A } })).code).toBe(200);
  });

  test('the Playwright reporter appends one line per run, and a broken suite object costs only the line', () => {
    const file = path.join(dir, 'test-runs.jsonl');
    const prev = process.env.WT_TEST_RUNS_FILE;
    process.env.WT_TEST_RUNS_FILE = file;
    try {
      const mk = (f, line, title, outcome, durations) => ({ location: { file: path.join(ROOT, f), line }, title, outcome: () => outcome, results: durations.map((d) => ({ duration: d })) });
      const r = new RunLogReporter();
      r.onBegin({ configFile: path.join(ROOT, 'playwright.config.js') }, { allTests: () => [mk('tests/x.spec.js', 7, 'works', 'expected', [120]), mk('tests/y.spec.js', 9, 'breaks', 'unexpected', [30, 40])] });
      r.onEnd({ status: 'failed', startTime: new Date(T0), duration: 2000 });
      const lines = linesOf(file);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ event: 'test-run', status: 'failed', tests: 2, passed: 1, failed: 1, failing: ['tests/y.spec.js:9 breaks'], durationMs: 2000 });
      expect(lines[0].slowest).toEqual([{ file: 'tests/x.spec.js', ms: 120 }, { file: 'tests/y.spec.js', ms: 70 }]);
      // `playwright test --list` builds the reporters too and ends "passed" with nothing run.
      const listing = new RunLogReporter();
      listing.onBegin({ configFile: path.join(ROOT, 'playwright.config.js') }, { allTests: () => [mk('tests/x.spec.js', 7, 'works', 'skipped', [])] });
      listing.onEnd({ status: 'passed', startTime: new Date(T0), duration: 5 });
      expect(linesOf(file)).toHaveLength(1);
      const broken = new RunLogReporter();
      broken.onBegin({ configFile: path.join(ROOT, 'playwright.config.js') }, { allTests: () => { throw new Error('boom'); } });
      expect(() => broken.onEnd({ status: 'passed' })).not.toThrow();
      expect(linesOf(file)).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.WT_TEST_RUNS_FILE; else process.env.WT_TEST_RUNS_FILE = prev;
    }
  });

  test('a worktree run logs into the MAIN checkout, which outlives the worktree', () => {
    const git = (args, cwd) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
      if (r.status !== 0) throw new Error(`setup failed: git ${args.join(' ')}: ${r.stderr}`); // a probe aborts on setup failure
      return r.stdout.trim();
    };
    const main = path.join(dir, 'main');
    fs.mkdirSync(main);
    git(['init', '-q'], main);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], main);
    git(['worktree', 'add', '-q', path.join(dir, 'wt'), '-b', 'side'], main);
    const real = (p) => fs.realpathSync.native(p).toLowerCase();
    expect(real(path.dirname(ops.mainLogsDir(path.join(dir, 'wt'))))).toBe(real(main));
    expect(real(path.dirname(ops.mainLogsDir(main)))).toBe(real(main));
    expect(path.basename(ops.mainLogsDir(path.join(dir, 'wt')))).toBe('logs');
  });

  test('the review CLI records counts and refuses a bad argument without writing', () => {
    const file = path.join(dir, 'reviews.jsonl');
    const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'review-log.js'), ...args], { env: { ...process.env, WT_REVIEWS_FILE: file }, encoding: 'utf8', cwd: ROOT, windowsHide: true });
    const ok = run(['--ref', '#612', '--reviewer', 'opus', '--must', '1', '--should', '2', '--nit', '3', '--fixed', '5', '--pr', '700']);
    expect(ok.status).toBe(0);
    const bad = run(['--ref', '#612', '--reviewer', 'opus', '--text', 'the finding']);
    expect(bad.status).toBe(2);
    const lines = linesOf(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'review', ref: '#612', pr: 700, reviewer: 'opus', must: 1, should: 2, nit: 3, findings: 6, fixed: 5, verdict: 'issues' });
    expect(typeof lines[0].repo).toBe('string'); // the checkout's repo name, never a path
    expect(lines[0].repo).not.toMatch(/[\\/:]/);
  });

  test('#631: a review RUN is its own line, in units, and never counted as a recorded review', () => {
    const file = path.join(dir, 'review-runs.jsonl');
    const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'review-log.js'), ...args], { env: { ...process.env, WT_REVIEWS_FILE: file }, encoding: 'utf8', cwd: ROOT, windowsHide: true });
    const base = ['--reviewer', 'pre-pr', '--outcome', 'FIX', '--repo', 'demo'];
    // 100 input + 10 output*5 + 1000 read*0.1 + (400-100) five-minute writes*1.25 + 100 one-hour writes*2
    expect(run([...base, '--ref', 'ado:5', '--diff', 'abc123def', '--must', '2', '--nit', '1', '--passes', '3', '--chunks', '1', '--tokens', '100,10,1000,400,100']).status).toBe(0);
    expect(run([...base, '--ref', 'none']).status).toBe(0);
    for (const bad of [['--tokens', '1,2,3'], ['--diff', 'C:/x'], ['--passes', 'many'], ['--fixed', '1']]) expect(run([...base, ...bad]).status, bad.join(' ')).toBe(2);
    expect(run(['--ref', '#1', '--reviewer', 'opus', '--passes', '3']).status).toBe(2);
    const lines = linesOf(file);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ event: 'review-run', ref: 'ado:5', reviewer: 'pre-pr', outcome: 'FIX', diff: 'abc123def', must: 2, nit: 1, passes: 3, chunks: 1, units: 825, repo: 'demo' });
    expect(lines[1]).toMatchObject({ event: 'review-run', ref: null, units: null, passes: null });
  });
});

test.describe('#612 operations recorders - the server', () => {
  test('the server under test wrote a start line naming its version and commit', async () => {
    const file = process.env.WT_HEALTH_LOG_FILE;
    expect(file, 'playwright.config.js redirects the health log').toBeTruthy();
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const version = /const SERVER_VERSION = '([^']+)'/.exec(src)[1];
    const starts = linesOf(/** @type {string} */ (file)).filter((l) => l.event === 'start');
    expect(starts.length).toBeGreaterThan(0);
    expect(starts[starts.length - 1]).toMatchObject({ version, node: process.version });
    expect(starts[starts.length - 1].commit).toMatch(/^[0-9a-f]{4,12}$|^unknown$/);
  });

  test('an over-cap WS frame is logged as dropped input: id, reason and size, never the text', async () => {
    test.setTimeout(60000);
    const file = /** @type {string} */ (process.env.WT_DELIVERY_LOG_FILE);
    const ctx = await authCtx();
    const login = await fetch(`${BASE}/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ user: AUTH.user, password: AUTH.password }), redirect: 'manual',
    });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const id = (await (await ctx.post('/api/sessions', { data: { name: 'ops-612-drop', cwd: emptyCwd('ops-612-drop') } })).json()).id;
    const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws/${id}`, { headers: { Cookie: cookie } });
    try {
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws.on('error', () => {});
      ws.send(JSON.stringify({ mode: 'active', browserId: 'ops-612' }));
      await sleep(400);
      const marker = 'q612'.repeat(70000); // 280,000 units: over the 256 KB cap
      ws.send(marker);
      let hit = null;
      for (let i = 0; i < 50 && !hit; i++) {
        hit = linesOf(file).find((l) => l.event === 'input-dropped' && l.id === id) || null;
        if (!hit) await sleep(200);
      }
      expect(hit).toMatchObject({ event: 'input-dropped', id, reason: 'over-cap', bytes: 280000 });
      expect(fs.readFileSync(file, 'utf8')).not.toContain('q612q612');
    } finally {
      try { ws.close(); } catch { /* gone */ }
      await ctx.delete(`/api/sessions/${id}`).catch(() => {});
    }
  });
});
