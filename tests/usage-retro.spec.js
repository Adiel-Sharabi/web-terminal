// #612 step 2 - the weekly retrospective: the operations figures of the week records ("not recorded" is never
// zero), the scorecard, the model's answer, escaping, the due week, and the routes. Pure over the modules,
// plus the suite server's routes (its model is tests/fixtures/fake-retro-cli.js).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wk = require('../lib/usage-week');
const retro = require('../lib/usage-retro');
const { buildReport, renderText } = require('../lib/usage-report');
const { authCtx, noAuthCtx } = require('./test-helpers');

const ROOT = path.join(__dirname, '..');
const log = (lines, state = 'ok') => ({ state, lines, from: null, first: lines.length ? Date.parse(lines[0].t) : null });
const absent = () => ({ state: 'absent', lines: [], from: null, first: null });
const allLogs = (over) => Object.fromEntries(Object.keys(wk.TIME_FIELD).map((k) => [k, over[k] || absent()]));
const run = (t, status, durationMs, failing = []) => ({ t, event: 'test-run', status, durationMs, flaky: 0, failing });
const sample = (t, extra = {}) => ({ t, event: 'sample', errors: 0, workerPid: 10, memFreeGb: 20, disks: [{ root: 'C:', freeGb: 100 }], monitor: { startedAt: '2026-11-01T00:00:00Z', web: { crashes: 4 } }, ...extra });

test.describe('week records: the operations logs', () => {
  const OLD = '2026-11-23';
  const NEW = '2026-11-30';

  test('a week that ended before a log began has no figure for it; a later one is counted', () => {
    const logs = allLogs({
      // an old log that gives both weeks a record
      journal: { state: 'ok', lines: [{ at: '2026-11-24T10:00:00Z', event: 'opened' }, { at: '2026-12-01T10:00:00Z', event: 'opened' }], from: null, first: null },
      testRuns: log([
        run('2026-12-01T10:00:00Z', 'passed', 1000),
        run('2026-12-01T11:00:00Z', 'failed', 5000, ['tests/a.spec.js:3 some title', 'C:\\x\\tests\\a.spec.js:9 other']),
      ]),
      health: log([{ t: '2026-12-01T00:00:00Z', event: 'start' }, sample('2026-12-01T01:00:00Z'), sample('2026-12-02T01:00:00Z', { workerPid: 11, errors: 3, memFreeGb: 4, monitor: { startedAt: '2026-11-01T00:00:00Z', web: { crashes: 6 } } })]),
    });
    const { weeks } = wk.rollupLogs(logs);
    for (const k of ['testRuns', 'health', 'delivery', 'leases', 'reviews']) expect(weeks[OLD], k).not.toHaveProperty(k);
    expect(weeks[NEW].testRuns).toEqual({ n: 2, red: 1, ms: 6000, redMs: 5000, flaky: 0, failFiles: { 'a.spec.js': 2 } });
    expect(weeks[NEW].health).toEqual({ starts: 1, errors: 3, webCrashes: 2, coldRestarts: 1, minMemFreeGb: 4, minDiskFreeGb: 100 });
    // delivery's file appears only when something fails: with the recorder running it is zero, not unknown
    expect(weeks[NEW].delivery).toEqual({});
    // a lease log lives on the authority alone: no file is "not recorded"
    expect(weeks[NEW]).not.toHaveProperty('leases');
    // and the same rule survives the merge with what is already recorded
    const meta = wk.rollupLogs(logs).meta;
    expect(wk.mergeWeek(null, weeks[NEW], meta, NEW).delivery).toEqual({});
    expect(wk.mergeWeek(null, weeks[OLD], meta, OLD)).not.toHaveProperty('delivery');
  });

  test('crashes of a monitor that started in the week count from zero', () => {
    const { weeks } = wk.rollupLogs(allLogs({ health: log([sample('2026-12-01T01:00:00Z', { monitor: { startedAt: '2026-12-01T00:00:00Z', web: { crashes: 3 } } })]) }));
    expect(weeks[NEW].health.webCrashes).toBe(3);
  });

  test('a work item carries the state last reported, a fixed word only', () => {
    const items = wk.rollupItems([
      { at: '2026-12-01T10:00:00Z', key: '#1', state: 'blocked', sessionId: 's' },
      { at: '2026-12-01T09:00:00Z', key: '#1', state: 'planning', sessionId: 's' },
      { at: '2026-12-02T09:00:00Z', key: '#1', state: 'anything the agent wrote', sessionId: 's' },
    ]);
    expect(items[0].state).toBe('blocked');
    expect(wk.mergeItem({ item: '#1', first: 'a', done: null, lastDay: '2026-12-09', sessions: [], state: 'committed' }, items[0]).state).toBe('committed');
  });

  test('the report sums them over machines, and stays null where nothing was recorded', () => {
    const week = (origin, figures) => ({ type: 'week', origin, at: '2026-12-07T00:00:00Z', week: NEW, ...figures });
    const records = [
      week('Home', { reviews: { n: 1, must: 1, should: 2, nit: 0, fixed: 3 }, leases: { 'build:x': { n: 1, waitMs: 36e5, holdMs: 10 } } }),
      week('Office', { reviews: { n: 1, must: 0, should: 1, nit: 4, fixed: 1 } }),
    ];
    const rep = buildReport(records, { now: Date.parse('2026-12-06T12:00:00Z'), days: 14 });
    const rows = Object.fromEntries(rep.howIWork.weeks.map((w) => [w.week, w]));
    expect(rows[OLD].ops).toBeNull();
    expect(rows[NEW].ops.reviews).toEqual({ n: 2, must: 1, should: 3, nit: 4, fixed: 4 });
    expect(rows[NEW].ops.testRuns).toBeNull();
    expect(rep.howIWork.opsFrom).toEqual(['Home', 'Office']);
    expect(renderText(rep)).toContain('recorded by: Home, Office');
  });
});

test.describe('the scorecard and the due week', () => {
  test('the week to review is the one before the last local Monday 07:00', () => {
    const at = (y, m, d, h, min = 0) => new Date(y, m - 1, d, h, min).getTime();
    expect(retro.dueWeek(at(2026, 12, 7, 6, 59))).toBe('2026-11-23');
    expect(retro.dueWeek(at(2026, 12, 7, 7))).toBe('2026-11-30');
    expect(retro.dueWeek(at(2026, 12, 13, 23))).toBe('2026-11-30');
    expect(retro.isWeek('2026-11-30')).toBe(true);
    for (const bad of ['2026-12-01', '../x', '2026-11-30.json', '', null]) expect(retro.isWeek(bad), String(bad)).toBe(false);
  });

  test('a missing week is left out of the average, never counted as zero', () => {
    const blank = Object.fromEntries(retro.METRICS.map((m) => [m.id, null]));
    const card = retro.scorecard({ ...blank, units: 50, min_disk: 10 }, [{ ...blank, units: 100 }, blank, { ...blank, units: 200 }]);
    const of = (id) => card.find((m) => m.id === id);
    expect(of('units')).toMatchObject({ value: 50, mean: 150, weeks: 2, trend: 'better' });
    expect(of('min_disk')).toMatchObject({ value: 10, mean: null, trend: null });
    expect(of('flaky')).toMatchObject({ value: null, mean: null, trend: null });
    expect(retro.trendOf(10, 20, 'up')).toBe('worse');
    expect(retro.trendOf(101, 100, 'down')).toBe('same');
  });

  test('every metric and loss is in docs/WEEKLY-RETRO.md', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'WEEKLY-RETRO.md'), 'utf8');
    for (const m of retro.METRICS) expect(doc, m.id).toContain(`\`${m.id}\``);
    for (const c of retro.CANDIDATES) {
      expect(doc, c.id).toContain(`\`${c.id}\``);
      expect(retro.METRICS.some((m) => m.id === c.metric), c.metric).toBe(true);
    }
  });

  test('stuck items are the open ones old enough and still touched', () => {
    const item = (name, state, first, lastDay, done = null) => ({ type: 'work-item', item: name, state, first, lastDay, done });
    const now = Date.parse('2026-12-07T12:00:00Z');
    const out = retro.staleItems([
      item('#1', 'blocked', '2026-11-20T00:00:00Z', '2026-12-05'),
      item('#2', 'ready-for-test', '2026-11-20T00:00:00Z', '2026-12-05'),
      item('#3', 'in-progress', '2026-12-05T00:00:00Z', '2026-12-05'),
      item('#4', 'in-progress', '2026-10-01T00:00:00Z', '2026-10-02'),
      item('#5', 'planning', '2026-11-20T00:00:00Z', '2026-12-05', '2026-12-01T00:00:00Z'),
      item('#6', undefined, '2026-11-20T00:00:00Z', '2026-12-05'),
    ], now);
    expect(out.oldest.map((i) => i.item)).toEqual(['#1']);
    expect(out).toMatchObject({ total: 1, unknown: 1 });
  });

  test('the weekly limit is projected from the newest reading that names its reset', () => {
    const DAY = 86400e3;
    const now = Date.parse('2026-12-07T12:00:00Z');
    const resetAt = now + 5 * DAY;
    const reading = retro.freshestLimit([
      { sevenD: 90, sevenDResetAt: null, ts: now }, { sevenD: 40, sevenDResetAt: resetAt, ts: now }, { sevenD: 10, sevenDResetAt: resetAt, ts: now - DAY },
    ]);
    const p = retro.projectLimit(reading, now);
    expect(p).toMatchObject({ usedPct: 40, atResetPct: 140 });
    expect(p.runsOutAt).toBe(now - 2 * DAY + 5 * DAY);
    expect(retro.projectLimit({ sevenD: 40, resetAt: now - 1, at: now }, now)).toBeNull();
    expect(retro.projectLimit(null, now)).toBeNull();
  });
});

test.describe('the model\'s answer', () => {
  const ids = ['wake', 'waiting', 'automation', 'failed_ci'];
  const wrap = (o) => JSON.stringify({ is_error: false, result: typeof o === 'string' ? o : JSON.stringify(o) });

  test('a good answer, fenced or not, is read', () => {
    const o = { judgement: 'Fine week.', losses: [{ id: 'wake', change: 'Close idle sessions.' }] };
    expect(retro.parseJudgement(wrap(o), ids)).toEqual(o);
    expect(retro.parseJudgement(wrap(`\`\`\`json\n${JSON.stringify(o)}\n\`\`\``), ids)).toEqual(o);
  });

  test('unknown, repeated and surplus losses are dropped, long text is cut', () => {
    const got = retro.parseJudgement(wrap({
      judgement: 'x'.repeat(2000),
      losses: [{ id: 'nope', change: 'a' }, { id: 'wake', change: 'y'.repeat(500) }, { id: 'wake', change: 'b' }, { id: 'waiting' },
        { id: 'waiting', change: 'c' }, { id: 'automation', change: 'd' }, { id: 'failed_ci', change: 'e' }],
    }), ids);
    expect(got.losses.map((l) => l.id)).toEqual(['wake', 'waiting', 'automation']);
    expect(got.judgement.length).toBe(1200);
    expect(got.losses[0].change.length).toBe(300);
  });

  test('no judgement or no list is no answer, never a guess', () => {
    for (const bad of ['not json', wrap({ losses: [] }), wrap({ judgement: '  ', losses: [] }), wrap({ judgement: 'x' }),
      JSON.stringify({ is_error: true, result: '{"judgement":"x","losses":[]}' })]) {
      expect(retro.parseJudgement(bad, ids), bad).toBeNull();
    }
  });
});

test.describe('building a week', () => {
  const session = (day, units, extra = {}) => ({
    type: 'session', sid: `s-${day}-${units}`, origin: 'Home', at: `${day}T12:00:00Z`, start: `${day}T10:00:00Z`, project: 'p', cls: 'interactive',
    units, byDay: { [day]: units }, models: { 'claude-opus-5-5': { units, calls: 1 } }, wakes: { n: 1, units: units / 10 }, ...extra,
  });
  const records = [session('2026-11-17', 10e6), session('2026-11-24', 8e6), session('2026-12-01', 4e6)];
  const model = (answer) => async () => ({ ok: true, text: JSON.stringify(answer) });
  const io = (extra) => ({ records, now: Date.parse('2026-12-07T12:00:00Z'), gh: null, model: null, waiting: null, limit: null, ...extra });

  test('the proposals are kept with their number, and the next week says whether it moved', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-'));
    try {
      const first = await retro.runRetro('2026-11-23', dir, io({ model: model({ judgement: 'ok', losses: [{ id: 'wake', change: 'Close idle sessions.' }] }) }));
      expect(first.proposals).toEqual([{ id: 'wake', change: 'Close idle sessions.', metric: 'wake_units', valueThen: 0.8 }]);
      expect(first.partial).toBe(false);
      const second = await retro.runRetro('2026-11-30', dir, io({ model: async () => ({ ok: false, reason: 'timeout' }) }));
      expect(second.lastWeek).toMatchObject([{ metric: 'wake_units', valueThen: 0.8, valueNow: 0.4, moved: 'better' }]);
      expect(second).toMatchObject({ judgement: null, modelError: 'timeout', proposals: [] });
      expect(second.card.find((m) => m.id === 'units')).toMatchObject({ value: 4, mean: 9, weeks: 2 });
      expect(retro.listWeeks(dir)).toEqual(['2026-11-30', '2026-11-23']);
      expect(retro.readRetro(dir, '../2026-11-30')).toBeNull();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('the prompt holds labels and numbers, and no title or name', async () => {
    let seen = '';
    await retro.buildRetro('2026-11-30', io({
      model: async (p) => { seen = p; return { ok: false, reason: 'error' }; },
      waiting: async () => [{ server: 'Home', name: 'SECRET-SESSION', refs: ['#1'] }],
      records: [...records, { type: 'work-item', item: 'ado:424242', state: 'blocked', first: '2026-11-01T00:00:00Z', lastDay: '2026-12-01', done: null, sessions: [] }],
    }));
    expect(seen).toContain('Units spent: 4 M');
    expect(seen).toContain('- id wake:');
    expect(seen).not.toContain('SECRET-SESSION');
    expect(seen).not.toContain('424242');
  });

  test('every string on the page is escaped', async () => {
    const bad = '<script>alert(1)</script>';
    const data = await retro.buildRetro('2026-11-30', io({
      model: model({ judgement: bad, losses: [{ id: 'wake', change: bad }] }),
      waiting: async () => [{ server: bad, name: bad, refs: [bad] }],
      gh: async (args) => (args[0] === 'issue' ? JSON.stringify([{ number: 1, title: bad, createdAt: '2026-11-01T00:00:00Z' }]) : '[]'),
    }));
    data.lastWeek = [{ change: bad, label: bad, unit: bad, valueThen: 1, valueNow: 2, moved: 'worse' }];
    data.sources = { machines: [bad], logsMissing: [bad], opsFrom: [bad], githubErrors: [bad] };
    const html = retro.renderHtml(data, ['2026-11-30', '2026-11-23']);
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
  });

  test('GitHub: figures per week, and a failing call is named and leaves no zero', async () => {
    const runRow = (sha, conclusion, minutes, event = 'pull_request', branch = 'b1') => ({
      status: 'completed', conclusion, event, headBranch: branch, headSha: sha,
      createdAt: '2026-12-01T10:00:00Z', startedAt: '2026-12-01T10:00:00Z', updatedAt: new Date(Date.parse('2026-12-01T10:00:00Z') + minutes * 60e3).toISOString(),
    });
    const gh = async (args) => {
      if (args[0] === 'run') return JSON.stringify([runRow('a', 'success', 40), runRow('a', 'success', 5), runRow('c', 'failure', 60, 'pull_request', 'b2')]);
      if (args[0] === 'pr') throw new Error('boom');
      if (args[0] === 'issue') return '[]';
      return args[1].includes('events') ? JSON.stringify([{ event: 'reopened', created_at: '2026-12-02T00:00:00Z' }]) : JSON.stringify([{ commit: { message: 'Revert "x"', committer: { date: '2026-12-02T00:00:00Z' } } }]);
    };
    const out = await retro.collectGithub(gh, ['2026-11-23', '2026-11-30'], Date.parse('2026-12-07T00:00:00Z'));
    expect(out.byWeek['2026-11-30']).toEqual({ ciMedianMin: 60, ciFirstTryPct: 50, ciFailedH: 1, reopened: 1, reverts: 1 });
    expect(out.byWeek['2026-11-23']).toEqual({ reopened: 0, reverts: 0 });
    expect(out.errors).toEqual(['pull requests: boom']);
  });
});

test.describe.serial('the routes', () => {
  const WEEK = retro.addDays(retro.dueWeek(Date.now()), 0);

  test('the page and the run sit behind auth', async () => {
    const anon = await noAuthCtx();
    for (const p of ['/usage/retro', `/usage/retro/${WEEK}`]) {
      const r = await anon.get(p, { maxRedirects: 0 });
      expect([302, 401], p).toContain(r.status());
      expect(await r.text()).not.toContain('Scorecard');
    }
    expect((await anon.post('/api/usage/retro/run')).status()).toBe(401);
    await anon.dispose();
  });

  test('a week is built, saved and shown; a bad week is refused', async () => {
    const ctx = await authCtx();
    try {
      for (const bad of ['2026-12-01', '..%2Fx', '2099-01-05']) expect((await ctx.post(`/api/usage/retro/run?week=${bad}`)).status(), bad).toBe(400);
      const r = await ctx.post(`/api/usage/retro/run?week=${WEEK}`);
      expect(r.status()).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, week: WEEK, modelError: null, judgement: true });
      for (const p of ['/usage/retro', `/usage/retro/${WEEK}`]) {
        const page = await ctx.get(p);
        expect(page.status(), p).toBe(200);
        const html = await page.text();
        expect(html).toContain(`Week of ${WEEK}`);
        expect(html).toContain('A fake judgement.');
        expect(html).toContain('Scorecard');
      }
      expect((await ctx.get('/usage/retro/2020-01-06')).status()).toBe(404);
    } finally { await ctx.dispose(); }
  });
});
