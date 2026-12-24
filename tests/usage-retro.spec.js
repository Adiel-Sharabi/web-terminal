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
    expect(weeks[NEW].testRuns).toEqual({ n: 2, red: 1, ms: 6000, redMs: 5000, marked: 0, judged: 1, newRed: 0, newRedMs: 0, flaky: 0, failFiles: { 'a.spec.js': 2 } });
    expect(weeks[NEW].health).toEqual({ starts: 1, errors: 3, webCrashes: 2, coldRestarts: 1, minMemFreeGb: 4, minDiskFreeGb: 100 });
    // delivery's file appears only when something fails: with the recorder running it is zero, not unknown
    expect(weeks[NEW].delivery).toEqual({});
    // #629 - test runs and reviews likewise: a machine that ran none has no file, and counts as zero
    expect(wk.rollupLogs(allLogs({ health: logs.health })).weeks[NEW].testRuns).toEqual({ n: 0, red: 0, ms: 0, redMs: 0, marked: 0, judged: 0, newRed: 0, newRedMs: 0, flaky: 0, failFiles: {} });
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

// #675 - totals are compared at the week's level of work, and the page opens with where the week went. Fixtures
// carry made-up numbers; nothing here is read from a real ledger.
test.describe('#675 totals at the week\'s level of work', () => {
  const scaled = retro.METRICS.filter((m) => m.per);
  const blank = () => Object.fromEntries(retro.METRICS.map((m) => [m.id, null]));
  const week = (v) => ({ ...blank(), ...Object.fromEntries(scaled.map((m) => [m.id, v])) });
  const earlier = () => [1, 2, 3, 4].map(() => week(10));
  const card = (now, before, current = week(5), base = earlier()) => retro.scorecard(current, base, {}, [], { now, before });
  const row = (c, id) => c.find((m) => m.id === id);

  test('only the figures that grow with the work declare it', () => {
    expect(scaled.map((m) => m.id).sort()).toEqual(['automation_units', 'big_ctx_units', 'cold_units', 'compactions', 'items_done', 'review_units', 'routine_opus', 'units', 'wake_units']);
    // a share, ratio, median, the waiting figures and every operations or GitHub figure are not scaled
    for (const id of ['units_per_item', 'units_per_prompt', 'opus_share', 'peak_ctx', 'prompts', 'wait_you_h', 'wait_you_median', 'ci_first_try', 'red_test_h', 'server_errors']) {
      expect(retro.METRICS.find((m) => m.id === id).per, id).toBeNull();
    }
  });

  test('half the messages and half of every total read "same", where a plain average read "better"', () => {
    const c = card(50, [100, 100, 100, 100]);
    for (const m of scaled) {
      expect(row(c, m.id), m.id).toMatchObject({ per: 'message', basis: 'rate', mean: 10, expected: 5, rateWeeks: 4, trend: 'same' });
    }
    // the plain comparison still reads 'better' for the cost rows, which is what was wrong
    expect(retro.trendOf(5, 10, 'down', { kind: 'amount' })).toBe('better');
  });

  test('the same messages with half the units still read "better" (and fewer finished items "worse")', () => {
    const c = card(100, [100, 100, 100, 100]);
    for (const m of scaled) expect(row(c, m.id).trend, m.id).toBe(m.better === 'down' ? 'better' : 'worse');
    // more messages and proportionally more units is still the same week
    expect(row(card(200, [100, 100, 100, 100], week(20)), 'units')).toMatchObject({ trend: 'same', expected: 20 });
  });

  test('a week with no messages recorded falls back to the plain comparison and says it was not adjusted', () => {
    for (const now of [null, 0, undefined]) {
      for (const m of scaled) expect(row(card(now, [100, 100, 100, 100]), m.id), `${m.id} ${now}`).toMatchObject({ basis: 'raw', expected: null, rateWeeks: 0, trend: m.better === 'down' ? 'better' : 'worse', mean: 10 });
    }
    // and so does a week whose earlier weeks recorded none
    expect(row(card(50, [null, null, null, null]), 'units')).toMatchObject({ basis: 'raw', expected: null, trend: 'better' });
    expect(row(card(50, [0, 0, 0, 0]), 'units')).toMatchObject({ basis: 'raw', expected: null });
  });

  test('the rate is pooled over the earlier weeks that sent messages, never a mean of rates', () => {
    // 10 over 100 messages, and 30 over 300: the pooled rate is 0.1 a message; a mean of the two rates would be 0.1 too,
    // so give the second week another rate: 40 over 200 = 0.2. Pooled: 50 over 300.
    const base = [week(10), week(40), week(99)];
    const c = card(60, [100, 200, null], week(10), base);
    expect(row(c, 'units')).toMatchObject({ basis: 'rate', rateWeeks: 2, expected: 10, trend: 'same' });
  });

  test('a count keeps its chance spread: one more item or compaction is no verdict, and the verdict is against the number shown', () => {
    const base = [1, 2, 3, 4].map(() => ({ ...blank(), items_done: 6, compactions: 2 }));
    const at = (cur, b = base) => card(300, [300, 300, 300, 300], { ...blank(), ...cur }, b);
    expect(row(at({ items_done: 7, compactions: 3 }), 'items_done')).toMatchObject({ basis: 'rate', expected: 6, trend: 'same' });
    expect(row(at({ items_done: 7, compactions: 3 }), 'compactions')).toMatchObject({ basis: 'rate', expected: 2, trend: 'same' });
    // a far move still reads: twice the items is better, twice the compactions worse
    expect(row(at({ items_done: 12, compactions: 6 }), 'items_done').trend).toBe('better');
    expect(row(at({ items_done: 12, compactions: 6 }), 'compactions').trend).toBe('worse');
    // an earlier rate of 2.6 shows as 3; 3 against the 3 shown is "same", not "worse"
    const odd = [1, 2, 3, 4].map(() => ({ ...blank(), compactions: 2.6 }));
    expect(row(at({ compactions: 3 }, odd), 'compactions')).toMatchObject({ expected: 3, trend: 'same' });
  });

  test('a figure that does not scale is compared as before', () => {
    const base = [1, 2, 3, 4].map(() => ({ ...blank(), prompts: 100, opus_share: 50 }));
    const c = retro.scorecard({ ...blank(), prompts: 50, opus_share: 50 }, base, {}, [], { now: 50, before: [100, 100, 100, 100] });
    expect(row(c, 'prompts')).toMatchObject({ per: null, basis: 'raw', expected: null, trend: 'better' });
    expect(row(c, 'opus_share')).toMatchObject({ per: null, basis: 'raw', expected: null });
  });

  test('under 10 messages a rate has too few cases to judge', () => {
    expect(row(card(5, [100, 100, 100, 100], week(0.5)), 'units')).toMatchObject({ basis: 'rate', trend: 'few' });
  });

  test('last week\'s proposals are judged on the same basis', () => {
    const previous = { proposals: [{ id: 'wake', change: 'Close idle sessions.', metric: 'wake_units' }] };
    const at = (v, messages) => ({ values: { ...blank(), wake_units: v }, meta: {}, messages });
    // half the messages, half the re-reading: not an improvement
    expect(retro.checkProposals(previous, at(5, 50), at(10, 100))).toMatchObject([{ basis: 'rate', expected: 5, valueThen: 10, valueNow: 5, moved: 'same' }]);
    // the same messages, half the re-reading: it moved
    expect(retro.checkProposals(previous, at(5, 100), at(10, 100))).toMatchObject([{ basis: 'rate', moved: 'better' }]);
    // no messages recorded for last week: the plain comparison
    expect(retro.checkProposals(previous, at(5, 50), at(10, null))).toMatchObject([{ basis: 'raw', expected: null, moved: 'better' }]);
  });

  test('the model is given an adjusted row as its figure, the expected one and the direction', () => {
    const c = card(50, [100, 100, 100, 100]);
    const prompt = retro.buildPrompt({ week: '2026-12-07', card: c, losses: [], lastWeek: [], where: ['sessions you drive: 43%', 'units in sessions with no project: 21%'] });
    expect(prompt).toContain('- Units spent: 5 M | 5 M at this week\'s level of work | down');
    expect(prompt).toContain('- Compactions: 5 | 5 at this week\'s level of work | down');
    expect(prompt).toContain('level of work" is the earlier weeks\' figure per message');
    expect(prompt).toContain('WHERE THE WEEK\'S UNITS WENT');
    expect(prompt).toContain('- sessions you drive: 43%');
    // a row that could not be adjusted keeps its plain average
    expect(retro.buildPrompt({ week: '2026-12-07', card: card(null, [100, 100, 100, 100]), losses: [], lastWeek: [] })).toContain('- Units spent: 5 M | 10 M | down');
    const last = [{ change: 'Close idle sessions.', label: 'Re-reading', unit: 'M', valueThen: 10, valueNow: 5, basis: 'rate', expected: 5 }];
    expect(retro.buildPrompt({ week: '2026-12-07', card: c, losses: [], lastWeek: last })).toContain('10 M then, 5 M now, 5 M expected at this week\'s level of work');
  });
});

test.describe('#675 where the week went', () => {
  const NOW = Date.parse('2026-12-14T12:00:00Z');
  const sess = (sid, day, units, o = {}) => ({
    type: 'session', sid, origin: 'Home', key: `Home|${sid}`, at: `${day}T12:00:00Z`, start: `${day}T10:00:00Z`, project: 'alpha', cls: 'interactive',
    units, byDay: { [day]: units }, models: { 'opus-5-5': { calls: 1, units } }, prompts: { human: 1, auto: 0 }, ...o,
  });
  const DAY = '2026-12-08';
  const mix = [
    sess('a', DAY, 40e6, { peakCtx: 250000 }),
    sess('b', DAY, 10e6, { peakCtx: 350000, replaces: ['x'], wtId: 'wb' }),
    sess('c', DAY, 10e6, { cls: 'bh-worker', project: 'beta', bh: { role: 'worker', item: 1 } }),
    sess('d', DAY, 5e6, { cls: 'bh-orchestrator', project: 'beta', bh: { role: 'orchestrator', item: null } }),
    sess('e', DAY, 10e6, { cls: 'pr-review', project: null }),
    sess('f', DAY, 5e6, { cls: 'pipeline-check' }),
    sess('g', DAY, 15e6, { cls: 'child', project: 'gamma' }),
    sess('h', DAY, 5e6, { cls: 'wt-automation', parentWt: 'p', replaces: ['y'], project: 'gamma' }),
  ];
  const where = () => buildReport(mix, { now: NOW, days: 7 }).where;
  const group = (id) => where().groups.find((g) => g.id === id);

  test('the units split into disjoint groups that add up to the window', () => {
    const w = where();
    expect(w.groups.map((g) => [g.id, g.sharePct, g.sessions])).toEqual([
      ['bug-hunter', 15, 2], ['review', 10, 1], ['automation', 5, 1], ['routine', 20, 2], ['driven', 50, 2],
    ]);
    expect(w.groups.reduce((n, g) => n + g.sharePct, 0)).toBe(100);
    expect(w.groups.reduce((n, g) => n + g.sessions, 0)).toBe(buildReport(mix, { now: NOW, days: 7 }).totals.sessions);
  });

  test('a group is the report\'s own predicate, not a second one', () => {
    const rep = buildReport(mix, { now: NOW, days: 7 });
    const by = (id) => rep.where.groups.find((g) => g.id === id);
    // routine = the report's routine figure (a child's hand-off successor included), automation = its automation figure
    expect([by('routine').unitsM, by('routine').sessions]).toEqual([rep.routine.unitsM, rep.routine.sessions]);
    expect([by('automation').unitsM, by('automation').sessions]).toEqual([rep.automation.unitsM, rep.automation.sessions]);
    expect(by('review').unitsM).toBe(rep.byClass.find((c) => c.cls === 'pr-review').unitsM);
  });

  test('each group has its biggest projects, and the part that ran as something narrower', () => {
    expect(group('driven').projects).toEqual([{ project: 'alpha', sharePct: 50 }]);
    expect(group('driven').part).toEqual({ id: 'after-hand-off', label: 'ran after a hand-off', ofGroupPct: 20 });
    expect(group('bug-hunter').part).toMatchObject({ id: 'orchestrator', ofGroupPct: 33.3 });
    expect(group('routine').projects).toEqual([{ project: 'gamma', sharePct: 20 }]);
    // units with no project are named once, not as a project of their group
    expect(group('review').projects).toEqual([]);
    expect(where().noProjectSharePct).toBe(10);
    expect(group('review').part).toBeNull();
  });

  test('the share in sessions whose peak context passed 200k and 300k', () => {
    expect(where().size).toEqual({ over200kPct: 50, over300kPct: 10 });
  });

  test('whole shares add up to 100 where the one-decimal ones do not round to it', () => {
    expect(retro.wholeShares([33.4, 33.3, 33.3])).toEqual([34, 33, 33]);
    expect(retro.wholeShares([10.4, 20.4, 69.2])).toEqual([11, 20, 69]);
    expect(retro.wholeShares([0, 0])).toEqual([0, 0]);
    expect(retro.wholeShares([49.5, 50.5])).toEqual([50, 50]);
  });

  // a made-up ledger: three earlier weeks of 100 messages, then a week of 50
  const records = (() => {
    const out = [];
    const weeks = [['2026-11-09', '2026-11-10'], ['2026-11-16', '2026-11-17'], ['2026-11-23', '2026-11-24'], ['2026-11-30', '2026-12-01'], ['2026-12-07', '2026-12-08']];
    for (const [w, day] of weeks) {
      const current = w === '2026-12-07';
      const k = current ? 0.5 : 1;
      out.push({ type: 'week', origin: 'Home', key: `Home|week|${w}`, at: '2026-12-14T00:00:00Z', week: w, devices: {}, prompts: { local: current ? 50 : 100 } });
      out.push(sess(`m-${w}`, day, 40e6 * k, { wakes: { n: 2, units: 4e6 * k }, compactions: Math.round(8 * k) }));
      out.push(sess(`r-${w}`, day, 10e6 * k, { cls: 'pr-review', project: null }));
      out.push(sess(`c-${w}`, day, 20e6 * k, { cls: 'child', project: 'gamma', peakCtx: 250000 }));
    }
    return out;
  })();
  const build = (recs = records, extra = {}) => retro.buildRetro('2026-12-07', { records: recs, now: NOW, gh: null, model: null, waiting: null, limit: null, ...extra });

  test('a short week reads "same" end to end, and the saved summary says how full it was', async () => {
    const data = await build();
    const of = (id) => data.card.find((m) => m.id === id);
    expect(of('units')).toMatchObject({ value: 35, mean: 70, expected: 35, basis: 'rate', trend: 'same' });
    expect(of('wake_units')).toMatchObject({ basis: 'rate', trend: 'same' });
    expect(of('compactions')).toMatchObject({ basis: 'rate', trend: 'same' });
    expect(data.summary.level).toEqual({ messages: 50, average: 100, pct: 50, weeks: 3 });
    // the same week with half the units reads "better"
    const lean = records.map((r) => (r.type === 'session' && r.start.startsWith('2026-12-08') ? { ...r, units: r.units / 2, byDay: { '2026-12-08': r.units / 2 } } : r));
    expect((await build(lean)).card.find((m) => m.id === 'units').trend).toBe('better');
  });

  test('a recorded change is judged at the week\'s level of work too, where it names its baseline week', async () => {
    const ops = require('../lib/usage-ops');
    const when = (s) => Date.parse(s);
    const change = (baselineWeek, base) => [
      ops.changeRecord('add', { ref: '#1', repo: 'demo', kind: 'behaviour', title: 'Fewer units', figures: [{ id: 'units', ...(base === undefined ? {} : { base }) }], baselineWeek }, when('2026-11-24T10:00:00Z')),
      ops.changeRecord('live', { ref: '#1', repo: 'demo' }, when('2026-12-01T10:00:00Z')),
    ];
    const withChange = (events) => [...records, { type: 'week', origin: 'Other', key: 'Other|week|2026-11-30', at: '2026-12-14T00:00:00Z', week: '2026-11-30', changes: events }];
    const figure = async (events) => (await build(withChange(events))).changes.live[0].figures[0].weeks[0];
    // half the messages and half the units: the baseline week's rate gives what the week sent, so no gain is credited
    expect(await figure(change('2026-11-23'))).toMatchObject({ value: 35, trend: 'same', expected: 35 });
    expect(retro.renderHtml(await build(withChange(change('2026-11-23'))))).toContain('expected 35&nbsp;M at this week\'s level of work');
    // the same messages with half the units still reads "better"
    const lean = withChange(change('2026-11-23')).map((r) => (r.type === 'session' && r.start.startsWith('2026-12-08') ? { ...r, units: r.units / 2, byDay: { '2026-12-08': r.units / 2 } } : r));
    expect((await build(lean)).changes.live[0].figures[0].weeks[0]).toMatchObject({ trend: 'better', expected: 35 });
    // no baseline week named: the written value's messages are not known, so the plain comparison stands
    const raw = await figure(change(undefined, 70));
    expect(raw).toMatchObject({ value: 35, trend: 'better' });
    expect(raw).not.toHaveProperty('expected');
  });

  test('without messages recorded the week is not adjusted, and the page says so', async () => {
    const noMessages = records.filter((r) => r.type !== 'week');
    const data = await build(noMessages);
    expect(data.card.find((m) => m.id === 'units')).toMatchObject({ basis: 'raw', expected: null, trend: 'better' });
    expect(data.summary.level).toBeNull();
    expect(retro.renderHtml(data)).toContain('not adjusted');
  });

  test('the page opens with the summary in plain sentences, ahead of every table', async () => {
    const data = await build(records, { model: async () => ({ ok: true, text: JSON.stringify({ judgement: 'Fine week.', losses: [{ id: 'wake', change: 'Close idle sessions sooner.' }] }) }) });
    const html = retro.renderHtml(data);
    expect(html.match(/Where the week went/g)).toHaveLength(1);
    expect(html.indexOf('Where the week went')).toBeLessThan(html.indexOf('Biggest losses and what to change'));
    expect(html.indexOf('Where the week went')).toBeLessThan(html.indexOf('Scorecard'));
    const text = retro.summaryText(data.summary);
    expect(text.lead).toMatch(/^Out of every 100 units: \d+ in sessions you drive/);
    const shown = [text.title, text.lead, ...text.groups, ...text.facts, text.lossesTitle, ...text.losses].join('\n');
    // no millions, no cache, no token kinds, in the section
    expect(shown).not.toMatch(/M/);
    expect(shown).not.toMatch(/cache|token/i);
    expect(text.losses[0]).toContain('Re-reading everything when an idle session was woken');
    expect(text.losses[0]).toMatch(/of every 100 units\. Change: Close idle sessions sooner\.$/);
    // the level-of-work line sits above the scorecard, in the same words
    const level = 'You sent 50 messages from your devices, 50% of the 100 the earlier weeks averaged.';
    expect(html.split(level)).toHaveLength(3); // in the summary, and again under the scorecard heading
    expect(html.lastIndexOf(level)).toBeLessThan(html.indexOf('<h3>Cost</h3>'));
    expect(html.lastIndexOf(level)).toBeGreaterThan(html.indexOf('<h2>Scorecard</h2>'));
    expect(html).toContain("expected at this week's level of work");
    // the existing tables are still there
    for (const t of ['Biggest losses and what to change', 'Scorecard']) expect(html).toContain(t);
  });

  test('a group that rounds to 0 is in the list but not in the opening sentence; a damaged group gives no summary', () => {
    const group = (id, label, share, projects = []) => ({ id, label, share, sessions: 2, projects, part: null });
    const s = { groups: [group('driven', 'sessions you drive', 99), group('review', 'pull request reviews', 1), group('routine', 'child sessions', 0)], noProject: 0, size: { over200: 0, over300: 0 }, produced: {}, level: null, losses: [] };
    const t = retro.summaryText(s);
    expect(t.lead).toBe('Out of every 100 units: 99 in sessions you drive and 1 in pull request reviews.');
    expect(t.groups).toHaveLength(3);
    expect(retro.summaryText({ ...s, groups: [{ id: 'driven', label: 'x', share: 100, sessions: 1 }] })).toBeNull();
    expect(retro.summaryText({ ...s, groups: [group('a', 'a', 0)] }).lead).toBe('Out of every 100 units: 0 in a.');
  });

  test('a saved week from before the summary renders without the section and does not throw', () => {
    const old = { week: '2026-11-30', to: '2026-12-06', generatedAt: '2026-12-07T00:00:00Z', partial: false, judgement: 'x', modelError: null, losses: [], proposals: [], lastWeek: [],
      card: [{ id: 'units', area: 'cost', label: 'Units spent', unit: 'M', value: 4, mean: 9, weeks: 2, trend: 'better', kind: 'amount', source: 'ledger', n: 3, baseN: null }],
      preview: { issues: null, waiting: null, limit: null, staleItems: { total: 0, unknown: 0, oldest: [] } }, sources: { machines: [], logsMissing: [], opsFrom: [], githubErrors: [] } };
    let html;
    expect(() => { html = retro.renderHtml(old); }).not.toThrow();
    expect(html).not.toContain('Where the week went');
    expect(html).toContain('Scorecard');
    // a damaged summary is no summary
    for (const bad of [null, {}, { groups: 'x' }, { groups: [] }]) expect(() => retro.renderHtml({ ...old, summary: bad })).not.toThrow();
    expect(retro.summaryText({ groups: [] })).toBeNull();
  });

  test('the summary text is escaped on the page', () => {
    const bad = '<script>alert(1)</script>';
    const s = { groups: [{ id: 'driven', label: 'sessions you drive', share: 100, sessions: 1, projects: [{ name: bad, share: 50 }], part: null }], noProject: 0, size: { over200: 0, over300: 0 }, produced: {}, level: null, losses: [{ id: 'wake', label: 'x', share: 1, hours: null, change: bad }] };
    const html = retro.renderHtml({ week: '2026-11-30', to: '2026-12-06', generatedAt: '2026-12-07T00:00:00Z', partial: false, card: [], losses: [], judgement: null, modelError: null, proposals: [], lastWeek: [], summary: s,
      preview: { issues: null, waiting: null, limit: null, staleItems: { total: 0, unknown: 0, oldest: [] } }, sources: { machines: [], logsMissing: [], opsFrom: [], githubErrors: [] } });
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
  });
});

test.describe('#680 automatic wake-ups in the retro', () => {
  const NOW = Date.parse('2026-12-14T12:00:00Z');
  const DAY = '2026-12-08';
  const by = (n, units, nothing, idle) => ({ n, units, nothing, tools: n * 4, idle });
  // 100 units in the week; 10 wake-ups of 10: two typed, eight automatic (five check-ins of which three changed nothing, three finished tasks)
  const woken = (extra = {}) => ({
    type: 'session', sid: 'w1', origin: 'Home', key: 'Home|w1', at: `${DAY}T12:00:00Z`, start: `${DAY}T10:00:00Z`, project: 'alpha', cls: 'interactive',
    units: 100e6, byDay: { [DAY]: 100e6 }, models: { 'opus-5-5': { calls: 1, units: 100e6 } }, prompts: { human: 1, auto: 0 },
    wakes: {
      n: 10, units: 10e6, auto: { n: 8, units: 8e6 },
      by: { human: by(2, 2e6, 0, [0, 0, 2, 0]), 'check-in': by(5, 5e6, 3, [4, 1, 0, 0]), 'task-notification': by(3, 3e6, 0, [2, 1, 0, 0]) },
    },
    ...extra,
  });
  const build = (records) => retro.buildRetro('2026-12-07', { records, now: NOW, gh: null, model: null, waiting: null, limit: null });
  const factOf = (data) => retro.summaryText(data.summary).facts.find((f) => f.startsWith('Automation woke'));

  test('the summary says how many, their share of the week, how many changed nothing, and by cause', async () => {
    const data = await build([woken()]);
    expect(data.summary.wake).toEqual({
      n: 8, share: 8, nothing: { n: 3, of: 8 },
      causes: [{ id: 'check-in', plain: 'check-ins', share: 63 }, { id: 'task-notification', plain: 'finished background tasks', share: 37 }],
      idle: [{ label: '1-1.5 h', n: 6 }, { label: '1.5-3 h', n: 2 }],
    });
    expect(factOf(data)).toBe('Automation woke an idle session 8 times after a pause of over an hour, so each read its whole context in again; together they took 8 of every 100 units. '
      + 'Of the 8 whose cause was recorded, 3 changed nothing: the session only looked and reported. By cause, out of every 100 of those units: check-ins 63 and finished background tasks 37.');
  });

  test('in plain words: no millions, no cache or token, whole shares that add up to 100', async () => {
    const t = retro.summaryText((await build([woken()])).summary);
    const line = t.facts.find((f) => f.startsWith('Automation woke'));
    expect(line).not.toMatch(/M\b|cache|token/i);
    expect(retro.wakeOf({ autoN: 3, autoUnitsM: 3, byCause: [
      { cause: 'a', plain: 'a', auto: true, unitsM: 1 }, { cause: 'b', plain: 'b', auto: true, unitsM: 1 }, { cause: 'c', plain: 'c', auto: true, unitsM: 1 }], automatic: {} }, 100).causes.map((c) => c.share)).toEqual([34, 33, 33]);
  });

  test('a record from before the cause map shows its automatic wake-ups as "cause not recorded" and claims nothing about them', async () => {
    const old = woken({ wakes: { n: 10, units: 10e6, auto: { n: 8, units: 8e6 } } });
    const data = await build([old]);
    expect(data.summary.wake).toMatchObject({ n: 8, share: 8, nothing: null, causes: [{ id: 'not-recorded', share: 100 }] });
    const line = factOf(data);
    expect(line).toContain('wake-ups from records that do not say why 100');
    expect(line).not.toContain('changed nothing');
  });

  test('a week where automation woke nothing has no line, and an older saved week renders without one', async () => {
    const quiet = woken({ wakes: { n: 2, units: 2e6, auto: { n: 0, units: 0 }, by: { human: by(2, 2e6, 0, [0, 0, 2, 0]) } } });
    const data = await build([quiet]);
    expect(data.summary.wake).toBeNull();
    expect(retro.summaryText(data.summary).facts.some((f) => f.startsWith('Automation woke'))).toBe(false);
    const saved = { ...data.summary };
    delete saved.wake;
    expect(retro.summaryText(saved).facts.some((f) => f.startsWith('Automation woke'))).toBe(false);
    // a damaged block is skipped, not thrown on
    expect(() => retro.summaryText({ ...saved, wake: { n: 1, causes: 'x' } })).not.toThrow();
    expect(retro.wakeOf(null, 100)).toBeNull();
    expect(retro.wakeOf({ autoN: 0 }, 100)).toBeNull();
  });

  test('under one share of the week reads "under 1", and an unknown share is left out', () => {
    const w = { n: 1, share: 0.4, nothing: null, causes: [], idle: [] };
    const text = (x) => retro.summaryText({ groups: [{ id: 'd', label: 'x', share: 100, sessions: 1, projects: [], part: null }], produced: {}, wake: x }).facts.find((f) => f.startsWith('Automation woke'));
    expect(text(w)).toBe('Automation woke an idle session 1 time after a pause of over an hour, so each read its whole context in again; together they took under 1 of every 100 units.');
    expect(text({ ...w, share: null })).toBe('Automation woke an idle session 1 time after a pause of over an hour, so each read its whole context in again.');
  });

  test('the model is told the counts and shares, never a title or a session', async () => {
    const data = await build([woken()]);
    const lines = retro.wakeLines(data.summary.wake);
    expect(lines).toEqual([
      'automatic wake-ups: 8, 8% of all units',
      '3 of the 8 with a recorded cause changed nothing (the woken session only looked and reported)',
      'by cause, share of those units: check-ins 63%, finished background tasks 37%',
      'pause before the wake-up: 1-1.5 h 6, 1.5-3 h 2',
    ]);
    const prompt = retro.buildPrompt({ week: '2026-12-07', card: [], losses: [], lastWeek: [], wake: lines });
    expect(prompt).toContain('AUTOMATIC WAKE-UPS (an idle session woken by automation after more than an hour):\n- automatic wake-ups: 8, 8% of all units');
    expect(retro.buildPrompt({ week: '2026-12-07', card: [], losses: [], lastWeek: [] })).not.toContain('AUTOMATIC WAKE-UPS');
    expect(retro.buildPrompt({ week: '2026-12-07', card: [], losses: [], lastWeek: [], wake: [] })).not.toContain('AUTOMATIC WAKE-UPS');
    // the note the model reads says what "changed nothing" means
    expect(prompt).toContain('"changed nothing" only looked and reported');
  });

  test('a saved week with a damaged wake-up summary prints without the line and does not throw', async () => {
    const data = await build([woken()]);
    const damaged = { ...data.summary, wake: { n: 1, causes: [null] } };
    expect(() => retro.summaryText(damaged)).not.toThrow();
    expect(JSON.stringify(retro.summaryText(damaged))).not.toContain('Automation woke');
  });

  test('the retro page carries the line (the summary is the one place it is written; the owner\'s page reads the same summaryText)', async () => {
    const data = await build([woken()]);
    expect(retro.renderHtml(data)).toContain('Automation woke an idle session 8 times');
  });
});
