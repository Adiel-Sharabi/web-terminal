// #634 - the weekly retrospective's figures measure what their label says. Pure over the modules.
const { test, expect } = require('@playwright/test');
const wk = require('../lib/usage-week');
const { createSessionAccumulator } = require('../lib/usage-session');
const col = require('../lib/usage-collector');
const { buildReport } = require('../lib/usage-report');
const retro = require('../lib/usage-retro');

const NOW = Date.parse('2026-12-14T12:00:00Z');
const W3 = '2026-11-16';
const W2 = '2026-11-23';
const W1 = '2026-11-30';
const NOWW = '2026-12-07'; // the week reviewed

const session = (sid, day, o = {}) => {
  const units = o.units ?? 1e6;
  return {
    type: 'session', sid, origin: 'Home', key: `Home|${sid}`, at: `${day}T12:00:00Z`, start: `${day}T10:00:00Z`, project: 'p', cls: 'interactive',
    units, byDay: { [day]: units }, models: { 'opus-5-5': { calls: 1, units } }, prompts: { human: 0, auto: 0 }, ...o,
  };
};
const weekRec = (week, o = {}) => ({ type: 'week', origin: 'Home', key: `Home|week|${week}`, at: '2026-12-14T00:00:00Z', week, devices: {}, ...o });
const item = (name, o) => ({ type: 'work-item', origin: 'Home', key: `Home|item|${name}`, at: '2026-12-14T00:00:00Z', item: name, sessions: [], done: null, ...o });
const build = (records, extra = {}) => retro.buildRetro(NOWW, { records, now: NOW, gh: null, model: null, waiting: null, limit: null, ...extra });
const of = (data, id) => data.card.find((m) => m.id === id);

test.describe('counted in the week it happened', () => {
  const user = (at, text) => ({ type: 'user', timestamp: at, message: { role: 'user', content: text } });
  const asst = (at, id, ctx) => ({ type: 'assistant', timestamp: at, requestId: `r-${id}`, message: { id, model: 'claude-opus-5-5', usage: { output_tokens: 1000, cache_read_input_tokens: ctx }, content: [] } });

  test('a prompt, a correction and a context peak count in their own week, not the one the session began in', () => {
    const acc = createSessionAccumulator();
    acc.main(user('2026-12-01T10:00:00Z', 'start it'));
    acc.main(asst('2026-12-01T10:00:05Z', 'a', 50000));
    acc.main(user('2026-12-08T10:00:00Z', 'no, wrong file'));
    acc.main(asst('2026-12-08T10:00:05Z', 'b', 300000));
    const s = acc.finish();
    expect(s.weekly[W1]).toMatchObject({ human: 1, corr: 0, peakCtx: 50000 });
    expect(s.weekly[NOWW]).toMatchObject({ human: 1, corr: 1, peakCtx: 300000 });
    const rec = col.buildSessionRecord({ origin: 'Home', sid: 'x', summary: { ...s, project: 'p' }, entry: null });
    expect(rec.hw).toBe(col.HOW_REV);
    const rows = Object.fromEntries(buildReport([{ ...rec, origin: 'Home', at: '2026-12-09T00:00:00Z' }], { now: NOW, days: 14 }).howIWork.weeks.map((w) => [w.week, w]));
    expect(rows[W1]).toMatchObject({ corrections: 0, humanPrompts: 1, medianPeakCtxK: 50 });
    expect(rows[NOWW]).toMatchObject({ corrections: 1, humanPrompts: 1, medianPeakCtxK: 300 });
  });

  test('a record without per-week counts is split by where its units fell, never all on its first week', () => {
    const old = session('old', '2026-12-01', { units: 4e6, byDay: { '2026-12-01': 1e6, '2026-12-08': 3e6 }, prompts: { human: 8, auto: 0 }, quality: { humanCorrections: 4 }, peakCtx: 200000 });
    const rows = Object.fromEntries(buildReport([old], { now: NOW, days: 14 }).howIWork.weeks.map((w) => [w.week, w]));
    expect(rows[W1]).toMatchObject({ humanPrompts: 2, corrections: 1 });
    expect(rows[NOWW]).toMatchObject({ humanPrompts: 6, corrections: 3, medianPeakCtxK: 200 });
    // its one whole-life peak is not pushed into every week it touched, only into the one it mostly ran in
    expect(rows[W1].medianPeakCtxK).toBeNull();
  });

  test('waiting per session divides a week\'s waits by the sessions that began in it', () => {
    const rows = Object.fromEntries(buildReport([
      session('a', '2026-12-01', { hw: 2, prompts: { human: 1, auto: 0 }, weekly: { [W1]: { human: 1 } }, time: { waitYouMs: 10 * 36e5 } }),
      // began the week before and was only prompted in this one: its waits are booked to its first week
      session('b', '2026-11-24', { hw: 2, units: 2e6, byDay: { '2026-11-24': 1e6, '2026-12-01': 1e6 }, prompts: { human: 2, auto: 0 }, weekly: { [W2]: { human: 1 }, [W1]: { human: 1 } } }),
    ], { now: NOW, days: 14 }).howIWork.weeks.map((w) => [w.week, w]));
    expect(rows[W1]).toMatchObject({ sessionsWithHuman: 2, waitYouPerSessionH: 10 });
  });
});

test.describe('finished work items', () => {
  test('the roll-up keeps the first time an item was delivered: committed or ready for test counts', () => {
    const [it] = wk.rollupItems([
      { at: '2026-12-01T10:00:00Z', key: '#1', state: 'in-progress', sessionId: 's' },
      { at: '2026-12-02T10:00:00Z', key: '#1', state: 'committed', sessionId: 's' },
      { at: '2026-12-05T10:00:00Z', key: '#1', state: 'done', sessionId: 's' },
    ]);
    expect(it).toMatchObject({ delivered: '2026-12-02T10:00:00.000Z', done: '2026-12-05T10:00:00.000Z' });
    expect(wk.mergeItem({ ...it, delivered: '2026-12-01T00:00:00.000Z' }, it).delivered).toBe('2026-12-01T00:00:00.000Z');
    expect(wk.rollupItems([{ at: '2026-12-01T10:00:00Z', key: '#2', state: 'blocked', sessionId: 's' }])[0]).not.toHaveProperty('delivered');
  });

  test('an item delivered just after local Monday midnight counts in that week, though its UTC day is the Sunday', async () => {
    // lastDay is a UTC date and the week window is local days
    const data = await build([
      session('a', '2026-12-08'),
      item('#1', { first: '2026-12-06T10:00:00.000Z', lastDay: '2026-12-06', delivered: new Date(2026, 11, 7, 0, 30).toISOString() }),
    ]);
    expect(of(data, 'items_done').value).toBe(1);
  });

  test('only items delivered inside the week count, and units per item is the week\'s units over them', async () => {
    const records = [
      session('a', '2026-12-08', { units: 10e6 }),
      item('#1', { first: '2026-12-08T00:00:00.000Z', lastDay: '2026-12-09', delivered: '2026-12-09T00:00:00.000Z', state: 'committed' }),
      item('#2', { first: '2026-12-08T00:00:00.000Z', lastDay: '2026-12-10', delivered: '2026-12-10T00:00:00.000Z', done: '2026-12-10T00:00:00.000Z' }),
      // finished the week before, only touched this week
      item('#3', { first: '2026-12-01T00:00:00.000Z', lastDay: '2026-12-08', delivered: '2026-12-02T00:00:00.000Z', done: '2026-12-02T00:00:00.000Z' }),
      item('#4', { first: '2026-12-08T00:00:00.000Z', lastDay: '2026-12-08', state: 'in-progress' }),
      // done long ago; only a later 'committed' line survives in its log: `done` still dates it
      item('#5', { first: '2026-11-01T00:00:00.000Z', lastDay: '2026-12-08', done: '2026-11-02T00:00:00.000Z', delivered: '2026-12-08T00:00:00.000Z' }),
    ];
    const data = await build(records);
    expect(of(data, 'items_done').value).toBe(2);
    expect(of(data, 'units_per_item')).toMatchObject({ value: 5, n: 2 });
    expect(of(data, 'hours_to_done')).toMatchObject({ value: 48, n: 2 });
  });
});

test.describe('what a figure counts', () => {
  test('messages you sent are what your devices submitted, not every prompt that is not automation', async () => {
    const data = await build([
      session('c', '2026-12-08', { cls: 'child', units: 10e6, prompts: { human: 50, auto: 0 } }),
      weekRec(NOWW, { prompts: { local: 3, '203.0.113.1': 2 } }),
    ]);
    expect(of(data, 'prompts').value).toBe(5);
    expect(of(data, 'units_per_prompt')).toMatchObject({ value: 2, n: 5 });
  });

  test('routine Opus, automated checks and review sessions do not overlap, and a hand-off successor is work', async () => {
    const records = [
      session('1', '2026-12-08', { cls: 'child', units: 4e6 }),
      session('2', '2026-12-08', { cls: 'headless', units: 1e6 }),
      session('3', '2026-12-08', { cls: 'pr-review', units: 7e6 }),
      session('4', '2026-12-08', { cls: 'pipeline-check', units: 2e6 }),
      session('5', '2026-12-08', { cls: 'wt-automation', units: 3e6 }),
      session('6', '2026-12-08', { cls: 'wt-automation', units: 5e6, replaces: ['wt-0'] }),
      session('7', '2026-12-08', { cls: 'handoff', units: 6e6, replaces: ['wt-1'] }),
      // a child's hand-off successor is still the child's work, on a model somebody chose
      session('8', '2026-12-08', { cls: 'handoff', units: 2e6, parentWt: 'wt-lead', replaces: ['wt-2'] }),
      // the same when web-terminal started the successor: its first prompt classes it wt-automation
      session('9', '2026-12-08', { cls: 'wt-automation', units: 1e6, parentWt: 'wt-lead', replaces: ['wt-3'] }),
    ];
    const data = await build(records);
    expect(of(data, 'routine_opus')).toMatchObject({ value: 8, n: 4 });
    expect(buildReport(records, { now: NOW, days: 7 }).howIWork.weeks.find((w) => w.week === NOWW).routineUnitsM).toBe(8);
    expect(of(data, 'automation_units')).toMatchObject({ value: 5, n: 2 });
    expect(of(data, 'review_units')).toMatchObject({ value: 7, n: 1 });
    expect(data.losses.map((l) => l.id)).toEqual(expect.arrayContaining(['routine_opus', 'automation', 'reviews']));
  });

  test('routine Opus is the main model only: the Opus reviewer a Sonnet child spawns is not in it', () => {
    const call = (id, model) => ({ type: 'assistant', timestamp: '2026-12-08T10:00:00Z', requestId: `r-${id}`, message: { id, model, usage: { output_tokens: 1e6 }, content: [] } });
    const routine = (mainModel) => {
      const acc = createSessionAccumulator();
      acc.main(call('m', mainModel));
      acc.sub(call('s', 'claude-opus-5-5'), 'review-high', 'a1');
      const rec = col.buildSessionRecord({ origin: 'Home', sid: 'x', summary: { ...acc.finish(), project: 'p' }, entry: null });
      return buildReport([{ ...rec, cls: 'child', origin: 'Home', at: '2026-12-09T00:00:00Z' }], { now: NOW, days: 7 }).routine;
    };
    expect(routine('claude-sonnet-5-5').opusUnitsM).toBe(0);
    const opus = routine('claude-opus-5-5');
    expect(opus.opusSharePct).toBe(50);
  });

  test('reverts and reopens are gone, and every GitHub figure says it is this repository only', () => {
    expect(retro.METRICS.map((m) => m.id)).not.toEqual(expect.arrayContaining(['reverts']));
    expect(retro.METRICS.map((m) => m.id)).not.toContain('reopened');
    for (const m of retro.METRICS.filter((x) => x.source === 'github')) expect(m.label, m.id).toContain('this repository');
  });
});

test.describe('comparing with earlier weeks', () => {
  const link = { parentWt: 'wt-lead' };

  test('a base week from before child sessions were recorded is not averaged', async () => {
    const data = await build([
      session('old', '2026-11-17', { units: 9e6 }), // before any link was recorded
      session('first', '2026-11-24', { cls: 'child', units: 8e6, ...link }), // the week recording began
      session('base', '2026-12-01', { cls: 'child', units: 2e6, ...link }),
      session('now', '2026-12-08', { cls: 'child', units: 4e6, ...link }),
    ]);
    expect(of(data, 'routine_opus')).toMatchObject({ value: 4, mean: 2, weeks: 1 });
    // a figure that does not rest on the links still uses every week
    expect(of(data, 'units').weeks).toBe(3);
  });

  test('items and device figures drop the weeks up to the one their recorder began in', async () => {
    const data = await build([
      session('a', '2026-11-24'), session('b', '2026-12-01'), session('c', '2026-12-08'),
      item('#1', { first: '2026-12-01T00:00:00.000Z', lastDay: '2026-12-02', delivered: '2026-12-02T00:00:00.000Z' }),
      item('#2', { first: '2026-12-08T00:00:00.000Z', lastDay: '2026-12-09', delivered: '2026-12-09T00:00:00.000Z' }),
      weekRec(W1, { prompts: { local: 40 } }), weekRec(NOWW, { prompts: { local: 5 } }),
    ]);
    expect(of(data, 'items_done')).toMatchObject({ value: 1, mean: null, weeks: 0, trend: null });
    expect(of(data, 'prompts')).toMatchObject({ value: 5, mean: null, trend: null });
  });

  test('a ratio\'s average pools the cases of the base weeks, it is not the mean of weekly percentages', async () => {
    const runs = (n, red) => ({ n, red, ms: 0, redMs: 0, flaky: 0, failFiles: {} });
    const data = await build([
      session('a', '2026-11-17'), session('b', '2026-11-24'), session('c', '2026-12-01'), session('d', '2026-12-08'),
      weekRec(W3, { testRuns: runs(2, 1) }), // 50%
      weekRec(W2, { testRuns: runs(18, 1) }), // 6%
      weekRec(NOWW, { testRuns: runs(20, 2) }),
    ]);
    expect(of(data, 'red_runs_pct')).toMatchObject({ value: 10, n: 20, mean: 10, baseN: 20, trend: 'same' });
  });

  test('the cases behind a median\'s average are a week\'s worth, not all the base weeks added up', () => {
    const m = retro.scorecard({ peak_ctx: 100 }, [{ peak_ctx: 200 }, { peak_ctx: 200 }], { peak_ctx: { n: 20 } }, [{ peak_ctx: { n: 4 } }, { peak_ctx: { n: 4 } }])
      .find((x) => x.id === 'peak_ctx');
    expect(m).toMatchObject({ mean: 200, baseN: 4, trend: 'few' });
  });

  test('no verdict on few cases, and a difference inside the noise is "same"', () => {
    expect(retro.trendOf(0, 33, 'down', { kind: 'share', n: 3, baseN: 40 })).toBe('few');
    expect(retro.trendOf(5, 9, 'down', { kind: 'median', n: 6, baseN: 30 })).toBe('few');
    expect(retro.trendOf(8, 6, 'down', { kind: 'count' })).toBe('same');
    expect(retro.trendOf(20, 6, 'down', { kind: 'count' })).toBe('worse');
    expect(retro.trendOf(50, 60, 'up', { kind: 'share', n: 20, baseN: 80 })).toBe('same');
    expect(retro.trendOf(50, 100, 'down', { kind: 'amount', n: 1 })).toBe('better');
  });

  test('last week is read again with today\'s definitions, never against the number saved then', async () => {
    const data = await build([
      session('a', '2026-11-24', { cls: 'child', units: 1e6, ...link }),
      session('b', '2026-12-01', { cls: 'child', units: 2e6, ...link }),
      session('c', '2026-12-08', { cls: 'child', units: 4e6, ...link }),
    ], { previous: { proposals: [{ id: 'routine_opus', change: 'Name the model.', metric: 'routine_opus', valueThen: 999 }] } });
    expect(data.lastWeek).toMatchObject([{ metric: 'routine_opus', valueThen: 2, valueNow: 4, moved: 'worse' }]);
  });
});

test.describe('what is shown and what the model is told', () => {
  test('n stands beside the figures on the page and in the prompt, and the prompt names no price', async () => {
    let seen = '';
    const data = await build([
      session('a', '2026-12-08', { units: 10e6 }),
      item('#1', { first: '2026-12-08T00:00:00.000Z', lastDay: '2026-12-09', delivered: '2026-12-09T00:00:00.000Z' }),
    ], { model: async (p) => { seen = p; return { ok: false, reason: 'error' }; } });
    expect(seen).toContain('Units spent per work item finished: 10 M (n=1)');
    expect(seen).not.toMatch(/costs? (far )?more/i);
    expect(retro.renderHtml(data)).toContain('n=1');
  });
});

// #638's change log reads the same metric table
test.describe('the figures a recorded change names', () => {
  const live = { t: '2026-11-30T00:00:00.000Z', ref: '#9', repo: 'web-terminal' };
  const change = (id, base) => weekRec(W1, { changes: [
    { ...live, event: 'change', kind: 'behaviour', title: 'x', figures: [{ id, base }] },
    { ...live, event: 'change-live', at: live.t },
  ] });
  const weekOfChange = async (recordedIn) => {
    const data = await build([
      session('a', '2026-12-08', { units: 10e6, prompts: { human: 50, auto: 0 } }),
      change('units_per_prompt', 1),
      weekRec(recordedIn, { prompts: { local: 40 } }),
      weekRec(NOWW, { prompts: { local: 5 } }),
    ]);
    return data.changes.live[0].figures[0].weeks.find((w) => w.week === NOWW);
  };

  test('every figure has one definition and says how it is compared', () => {
    const all = [...retro.METRICS, ...retro.WATCHED];
    expect(new Set(all.map((m) => m.id)).size).toBe(all.length);
    for (const m of all) expect(['count', 'amount', 'share', 'ratio', 'median', 'low'], m.id).toContain(m.kind);
  });

  test('it rests on the same cases as the scorecard, and gets no verdict on a handful', async () => {
    expect(await weekOfChange(W3)).toMatchObject({ value: 2, n: 5, of: 'messages', trend: 'few', note: null });
  });

  test('a value from before its recorder began is not compared', async () => {
    expect(await weekOfChange(NOWW)).toMatchObject({ trend: null, note: 'recorded differently' });
  });
});
