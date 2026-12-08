// #612 step 2 - the weekly retrospective: the operations figures of the week records ("not recorded" is never
// zero), the scorecard, the model's answer, escaping, the due week, and the routes. Pure over the modules,
// plus the suite server's routes (its model is tests/fixtures/fake-retro-cli.js).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wk = require('../lib/usage-week');
const retro = require('../lib/usage-retro');
const freeze = require('../lib/usage-freeze');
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
    // #629 - test runs and reviews likewise: a machine that ran none has no file, and counts as zero
    expect(wk.rollupLogs(allLogs({ health: logs.health })).weeks[NEW].testRuns).toEqual({ n: 0, red: 0, ms: 0, redMs: 0, flaky: 0, failFiles: {} });
    expect(weeks[NEW].reviews).toEqual({ n: 0, must: 0, should: 0, nit: 0, fixed: 0 });
    // a lease log lives on the authority alone: no file is "not recorded"
    expect(weeks[NEW]).not.toHaveProperty('leases');
    // and the same rule survives the merge with what is already recorded
    const meta = wk.rollupLogs(logs).meta;
    expect(wk.mergeWeek(null, weeks[NEW], meta, NEW).delivery).toEqual({});
    expect(wk.mergeWeek(null, weeks[OLD], meta, OLD)).not.toHaveProperty('delivery');
  });

  test('a week in which recording began more than a day late says so', () => {
    const logs = allLogs({ health: log([{ t: '2026-12-03T00:00:00Z', event: 'start' }]) });
    const { weeks, meta } = wk.rollupLogs(logs);
    expect(wk.mergeWeek(null, weeks[NEW], meta, NEW).opsLate).toEqual(['testRuns', 'delivery', 'health', 'reviews']);
    expect(wk.mergeWeek(null, { health: weeks[NEW].health }, meta, '2026-12-07')).not.toHaveProperty('opsLate');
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

test.describe('#631 review runs by work item', () => {
  const NEW = '2026-11-30';
  const line = (t, ref, units, must = 0) => ({ t, event: 'review-run', ref, units, must });

  test('they roll up apart from recorded reviews, and a week with none has no figure', () => {
    const health = log([{ t: '2026-11-30T00:00:00Z', event: 'start' }]);
    expect(wk.rollupLogs(allLogs({ health })).weeks[NEW]).not.toHaveProperty('reviewRuns');
    const reviews = log([line('2026-12-01T10:00:00Z', 'ado:5', 2e6, 1), line('2026-12-01T11:00:00Z', 'ado:5', null), line('2026-12-01T12:00:00Z', null, 1e6), line('2026-12-01T13:00:00Z', 'C:\\a path', 5)]);
    const { weeks } = wk.rollupLogs(allLogs({ health, reviews }));
    expect(weeks[NEW].reviews.n).toBe(0);
    expect(weeks[NEW].reviewRuns).toEqual({ n: 4, units: 3000005, unknown: 1, must: 1, byRef: {
      'ado:5': { n: 2, units: 2e6, unknown: 1, must: 1 }, '(none)': { n: 2, units: 1000005, unknown: 0, must: 0 },
    } });
  });

  test('past the cap the DEAREST items keep their names, whenever they ran', () => {
    const cheap = Array.from({ length: 70 }, (_, i) => line('2026-12-01T10:00:00Z', `ado:${i + 1}`, 10));
    const { weeks } = wk.rollupLogs(allLogs({ reviews: log([...cheap, line('2026-12-02T10:00:00Z', 'ado:999', 5e6)]) }));
    const { byRef } = weeks[NEW].reviewRuns;
    expect(byRef['ado:999'].units).toBe(5e6);
    expect(byRef['(other)']).toMatchObject({ n: 11, units: 110 });
    expect(Object.keys(byRef)).toHaveLength(61);
  });

  test('machines are summed per item and the page lists them, only when there are any', async () => {
    const runs = (units) => ({ n: 1, units, unknown: 0, must: 1, byRef: { 'ado:5': { n: 1, units, unknown: 0, must: 1 } } });
    const week = (origin, figures) => ({ type: 'week', origin, at: '2026-12-07T00:00:00Z', week: NEW, ...figures });
    const records = [week('Home', { reviewRuns: runs(2e6) }), week('Office', { reviewRuns: runs(3e6) })];
    const now = Date.parse('2026-12-07T12:00:00Z');
    const io = { records, now, gh: null, model: null, previous: null, waiting: null, limit: null };
    const data = await retro.buildRetro(NEW, io);
    expect(data.reviewCost).toMatchObject({ runs: 2, unitsM: 5, blocking: 2, items: [{ ref: 'ado:5', runs: 2, unitsM: 5 }] });
    expect(retro.renderHtml(data)).toContain('Review cost by item');
    expect(retro.renderHtml(await retro.buildRetro(NEW, { ...io, records: [] }))).not.toContain('Review cost by item');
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

  test('an operations figure is compared only with whole weeks the same machines recorded', async () => {
    const health = { starts: 2, errors: 0, webCrashes: 0, coldRestarts: 0, minMemFreeGb: 1, minDiskFreeGb: 1 };
    const week = (w, origin, extra = {}) => ({ type: 'week', origin, at: '2026-12-21T00:00:00Z', week: w, health, ...extra });
    const records = [
      week('2026-11-23', 'Home'), week('2026-11-23', 'Office'),
      week('2026-11-30', 'Home'),
      week('2026-12-07', 'Home', { opsLate: ['health'] }), week('2026-12-07', 'Office'),
      week('2026-12-14', 'Home'), week('2026-12-14', 'Office'),
    ];
    const data = await retro.buildRetro('2026-12-14', { records, now: Date.parse('2026-12-21T12:00:00Z'), gh: null, model: null, waiting: null, limit: null });
    // of the three earlier weeks only 11-23 was recorded whole by both
    expect(data.card.find((m) => m.id === 'server_starts')).toMatchObject({ value: 4, mean: 4, weeks: 1 });
  });

  test('a saved week is built again when it was partial or failed, a few times and not at once', () => {
    const now = Date.parse('2026-12-07T12:00:00Z');
    const saved = (extra) => ({ partial: false, modelError: null, attempts: 1, generatedAt: new Date(now - 2 * 36e5).toISOString(), sources: { githubErrors: [] }, ...extra });
    expect(retro.needsBuild(null, now)).toBe(true);
    expect(retro.needsBuild(saved(), now)).toBe(false);
    expect(retro.needsBuild(saved({ modelError: 'not asked' }), now)).toBe(false);
    expect(retro.needsBuild(saved({ partial: true }), now)).toBe(true);
    expect(retro.needsBuild(saved({ modelError: 'timeout' }), now)).toBe(true);
    expect(retro.needsBuild(saved({ sources: { githubErrors: ['x'] } }), now)).toBe(true);
    expect(retro.needsBuild(saved({ modelError: 'timeout', attempts: 3 }), now)).toBe(false);
    expect(retro.needsBuild(saved({ modelError: 'timeout', generatedAt: new Date(now - 60e3).toISOString() }), now)).toBe(false);
    // #620 - nothing is built on a frozen machine, and a week the freeze held is owed its judgement
    // even when a rebuild by hand found every try used
    for (const d of [null, saved({ partial: true }), saved({ modelError: 'timeout' })]) expect(retro.needsBuild(d, now, { frozen: true })).toBe(false);
    expect(retro.needsBuild(saved({ modelError: 'usage-freeze', attempts: 3 }), now)).toBe(true);
  });

  test('a week that has not ended is judged with one reading of the clock', () => {
    const real = Date.now;
    let t = real();
    Date.now = () => t++; // every reading is a millisecond later
    try {
      expect(retro.weekRunning('2099-01-05')).toBe(true);
      expect(retro.weekRunning('2020-01-06')).toBe(false);
    } finally { Date.now = real; }
    // the run route asks that owner: its own two readings accepted a week that had not ended
    expect(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8')).not.toContain('weekEndAt(');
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

  // #629 - the dashboard can call an item open long after its tracker closed it: the tracker decides
  test('stuck items are checked against their tracker: closed or delivered ones leave the list, titles join it', async () => {
    const it = (item, days) => ({ item, state: 'in-progress', days, lastDay: '2026-12-05' });
    const stale = { total: 5, unknown: 0, oldest: [it('#1', 30), it('ado:2', 20), it('ado:3', 15), it('#4', 10), it('#5', 9)] };
    const metas = {
      '#1': { title: 'Still open', state: 'open', closed: false, url: 'https://github.com/o/r/issues/1' },
      'ado:2': { title: 'Merged one', state: 'Merged', closed: false },
      'ado:3': { title: 'Done one', state: 'Done', closed: true },
      '#4': { title: null, state: null, closed: null, error: 'not found' },
      '#5': { title: 'Waiting <b>owner</b>', state: 'Blocked', closed: false },
    };
    let asked = null;
    const out = await retro.checkStale(stale, async (keys) => { asked = keys; return keys.map((k) => metas[k]); });
    expect(asked).toEqual(['#1', 'ado:2', 'ado:3', '#4', '#5']);
    expect(out).toMatchObject({ total: 3, closedInTracker: 2, unresolved: 1, checked: true });
    expect(out.oldest.map((i) => [i.item, i.title, i.trackerState])).toEqual([['#1', 'Still open', 'open'], ['#4', null, null], ['#5', 'Waiting <b>owner</b>', 'Blocked']]);
    // a tracker that fails, or none at all, leaves the list as it was
    expect(await retro.checkStale(stale, async () => { throw new Error('down'); })).toEqual({ ...stale, checked: false });
    expect(await retro.checkStale(stale, null)).toEqual({ ...stale, checked: false });
    // the page escapes the title and says how many were closed in their tracker
    const page = retro.renderHtml({ week: '2026-11-30', to: '2026-12-06', generatedAt: '2026-12-07T00:00:00Z', partial: false, card: [], losses: [], judgement: null, modelError: 'not asked', proposals: [], lastWeek: [],
      preview: { issues: null, waiting: null, limit: null, staleItems: out }, sources: { machines: [], logsMissing: [], opsFrom: [], githubErrors: [] } });
    expect(page).toContain('Waiting &lt;b&gt;owner&lt;/b&gt;');
    expect(page).not.toContain('<b>owner</b>');
    expect(page).toContain('2 more are closed or delivered in their tracker');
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

  test('a build the usage freeze held is saved without a judgement and uses up no retry (#620)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-'));
    const week = '2026-11-30';
    const held = io({ model: async () => ({ ok: false, reason: 'usage-freeze' }) });
    const later = (data) => Date.parse(data.generatedAt) + 2 * 36e5;
    try {
      let data;
      for (let i = 0; i < 5; i++) {
        data = await retro.runRetro(week, dir, held);
        expect(data).toMatchObject({ judgement: null, modelError: 'usage-freeze', attempts: 0 });
        expect(retro.needsBuild(data, later(data)), `held build ${i + 1}`).toBe(true);
      }
      // after the resume it still has every try
      const timeout = io({ model: async () => ({ ok: false, reason: 'timeout' }) });
      expect((await retro.runRetro(week, dir, timeout)).attempts).toBe(1);
      expect((await retro.runRetro(week, dir, timeout)).attempts).toBe(2);
      data = await retro.runRetro(week, dir, timeout);
      expect(data.attempts).toBe(3);
      expect(retro.needsBuild(data, later(data))).toBe(false);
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
      return '[]';
    };
    const out = await retro.collectGithub(gh, ['2026-11-23', '2026-11-30'], Date.parse('2026-12-07T00:00:00Z'));
    expect(out.byWeek['2026-11-30']).toEqual({ ciMedianMin: { v: 60, n: 2 }, ciFirstTryPct: { v: 50, n: 2, num: 100, den: 2 }, ciFailedH: { v: 1, n: 1 } });
    expect(out.byWeek['2026-11-23']).toEqual({});
    expect(out.errors).toEqual(['pull requests: boom']);
  });
});

test.describe.serial('the routes', () => {
  const WEEK = retro.dueWeek(Date.now());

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
      const running = retro.addDays(retro.dueWeek(Date.now()), 14); // a week that is not over
      for (const bad of ['2026-12-01', '..%2Fx', '2099-01-05', running]) expect((await ctx.post(`/api/usage/retro/run?week=${bad}`)).status(), bad).toBe(400);
      // #620 - under a usage freeze the figures are built and the model is not asked
      freeze.writeFreeze(freeze.freezeRecord({ reason: 'spec', by: 'spec' }));
      try {
        const held = await ctx.post(`/api/usage/retro/run?week=${WEEK}`);
        expect(await held.json()).toMatchObject({ ok: true, week: WEEK, modelError: 'usage-freeze', judgement: false });
      } finally { freeze.removeFreeze(); }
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

// #633 - the ledger and the retro read an item's state with the same rule as the server, so rows written
// before it read right too.
test.describe('#633 work-item state in the ledger and the retro', () => {
  const l = (at, state, key = 'o/r#1', extra = {}) => ({ at, key, state, event: 'reported', sessionId: 's', ...extra });

  test('the rollup holds a delivered item against a later open line, and drops a #0 placeholder', () => {
    const items = wk.rollupItems([l('2026-12-01T09:00:00Z', 'committed'), l('2026-12-03T09:00:00Z', 'in-progress'), l('2026-12-03T09:00:00Z', 'in-progress', 'o/r#0')]);
    expect(items.map((i) => [i.item, i.state, i.lastDay])).toEqual([['o/r#1', 'committed', '2026-12-03']]);
    const reopened = wk.rollupItems([l('2026-12-01T09:00:00Z', 'committed'), l('2026-12-03T09:00:00Z', 'in-progress', 'o/r#1', { reopen: true })]);
    expect(reopened[0].state).toBe('in-progress');
  });

  test('merging with what was recorded: delivered stands unless the newer side reopened it', () => {
    const rec = (state, lastDay, extra = {}) => ({ item: 'o/r#1', first: '2026-11-01T00:00:00Z', done: null, lastDay, sessions: [], state, ...extra });
    expect(wk.mergeItem(rec('committed', '2026-12-01'), rec('in-progress', '2026-12-05')).state).toBe('committed');
    expect(wk.mergeItem(rec('in-progress', '2026-12-05'), rec('committed', '2026-12-05', { stateAt: '2026-12-01T09:00:00Z' })).state).toBe('committed');
    expect(wk.mergeItem(rec('committed', '2026-12-01'), rec('in-progress', '2026-12-05', { reopened: '2026-12-05T09:00:00Z' })).state).toBe('in-progress');
  });

  test('stuck items: delivered on one machine is not stuck because another later called it open', () => {
    const rec = (origin, item, state, lastDay, extra = {}) => ({ type: 'work-item', origin, item, state, first: '2026-11-01T00:00:00Z', lastDay, done: null, ...extra });
    const out = retro.staleItems([
      rec('A', 'o/r#1', 'committed', '2026-12-02'), rec('B', 'o/r#1', 'in-progress', '2026-12-05'),
      rec('A', 'o/r#2', 'committed', '2026-12-02'), rec('B', 'o/r#2', 'in-progress', '2026-12-05', { reopened: '2026-12-05T08:00:00Z' }),
      rec('A', 'o/r#0', 'in-progress', '2026-12-05'),
    ], Date.parse('2026-12-08T00:00:00Z'));
    expect(out.oldest.map((i) => i.item)).toEqual(['o/r#2']);
  });
});
