// @ts-check
// #998 - the effort level each model call ran at: read from the transcript line, never from the settings; per session,
// in the report, for landed fixes and the bug hunter, and in the weekly page. Pure over the modules.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../lib/usage-effort');
const { createSessionAccumulator, localDay } = require('../lib/usage-session');
const { unitsOf } = require('../lib/usage-weights');
const col = require('../lib/usage-collector');
const settings = require('../lib/usage-settings');
const { buildReport, renderText } = require('../lib/usage-report');
const retro = require('../lib/usage-retro');
const { createUsageStore } = require('../lib/usage-store');
const { createUsageService } = require('../lib/usage-service');
const { createInlineWorker } = require('../lib/usage-thread');

const T0 = Date.parse('2026-12-09T08:00:00Z');
const iso = (min) => new Date(T0 + min * 60e3).toISOString();
const prompt = { type: 'user', timestamp: iso(0), message: { role: 'user', content: 'do it' } };
const call = (min, id, effort, out = 1000, model = 'claude-opus-5-6') => ({
  type: 'assistant', timestamp: iso(min), requestId: `r-${id}`, ...(effort === undefined ? {} : { effort }),
  message: { id, model, content: [], usage: { input_tokens: 0, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
});
const u = (out) => unitsOf({ in: 0, out, cr: 0, cw: 0, cw1h: 0 });
const run = (main, sub = []) => {
  const a = createSessionAccumulator();
  a.main(prompt);
  for (const l of main) a.main(l);
  for (const l of sub) a.sub(l, 'general-purpose', 'agent-1');
  return a.finish();
};
const day = localDay(T0);
let n = 0;
/** A ledger session record that ran at the given levels: `{level: units}` on one model. */
const session = (levels, over = {}) => {
  n += 1;
  const units = Object.values(levels).reduce((a, b) => a + b, 0);
  return {
    type: 'session', key: `Alpha|s${n}`, sid: `s${n}`, origin: 'Alpha', seq: n, at: iso(60), start: iso(0), end: iso(30), project: 'demo', wtId: `w${n}`, cls: 'interactive',
    tok: { in: 0, out: 0, cr: 0, cw: 0, cw1h: 0 }, units, models: { 'opus-5-6': { calls: 4, units } }, byDay: { [day]: units },
    efforts: { 'opus-5-6': Object.fromEntries(Object.entries(levels).map(([k, x]) => [k, { calls: 2, units: x, main: x }])) }, ...over,
  };
};

test.describe('one session', () => {
  test('units and calls by model and level; a level changed in the middle splits it; a subagent has its own', () => {
    const s = run([call(1, 'a', 'medium'), call(2, 'b', 'high', 3000), call(3, 'c', 'high')], [call(4, 'd', 'low', 500), call(5, 'e', 'high', 700, 'claude-sonnet-5-6')]);
    expect(s.efforts).toEqual({
      'opus-5-6': { medium: { calls: 1, units: u(1000), main: u(1000) }, high: { calls: 2, units: u(4000), main: u(4000) }, low: { calls: 1, units: u(500), main: 0 } },
      'sonnet-5-6': { high: { calls: 1, units: u(700), main: 0 } },
    });
    const all = Object.values(s.efforts).flatMap((x) => Object.values(x)).reduce((a, x) => a + x.units, 0);
    expect(all).toBe(s.units);
  });

  test('a call that names no level, or something that is no level, is unknown: never one of the levels', () => {
    const s = run([call(1, 'a', undefined), call(2, 'b', null), call(3, 'c', 'High Effort!'), call(4, 'd', 7), call(5, 'e', 'max')]);
    expect(Object.fromEntries(Object.entries(s.efforts['opus-5-6']).map(([k, x]) => [k, x.calls]))).toEqual({ unknown: 4, max: 1 });
  });

  test('its level is that of its OWN work; under 80% it is mixed; without a record it is unknown', () => {
    expect(E.mainEffortOf(run([call(1, 'a', 'medium')], [call(2, 'b', 'high', 90000)]))).toBe('medium');
    expect(E.mainEffortOf(session({ high: 80, low: 20 }))).toBe('high');
    expect(E.mainEffortOf(session({ high: 79, low: 21 }))).toBe('mixed');
    expect(E.mainEffortOf(session({ high: 80 }, { efforts: undefined }))).toBe('unknown');
  });
});

test.describe('the ledger', () => {
  test('a session recorded before the level was kept is read once more, and then not again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-effort-'));
    const claudeDir = path.join(dir, 'claude');
    const pdir = path.join(claudeDir, 'projects', 'C--x-demo');
    fs.mkdirSync(pdir, { recursive: true });
    const sid = '11111111-2222-4333-8444-555555555555';
    fs.writeFileSync(path.join(pdir, `${sid}.jsonl`), [prompt, call(1, 'a', 'medium')].map((o) => JSON.stringify({ ...o, cwd: dir, sessionId: sid })).join('\n') + '\n');
    const statePath = path.join(dir, '_state.json');
    const make = () => {
      const store = createUsageStore({ dir: path.join(dir, 'ledger'), origin: 'Alpha' });
      return { store, svc: createUsageService({ store, worker: createInlineWorker(), agentSessions: { bySid: () => null, all: () => [] }, claudeDir, statePath, defaultRoots: () => [dir], readConfig: () => ({}), getPeers: () => [] }) };
    };
    const one = make();
    await one.svc.collectOnce();
    expect(one.store.records('session')[0].efforts['opus-5-6'].medium.calls).toBe(1);
    // as an older server left it: the record without the level, the state without its mark
    const { origin, seq, at, efforts, ...old } = one.store.records('session')[0]; // eslint-disable-line no-unused-vars
    one.store.append([old]);
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const strip = (o) => { if (o && typeof o === 'object') { if (o.xv) { delete o.xv; o.hash = 'of-the-old-record'; } Object.values(o).forEach(strip); } };
    strip(st);
    fs.writeFileSync(statePath, JSON.stringify(st));
    const two = make();
    expect(two.store.records('session')[0].efforts).toBeUndefined();
    await two.svc.collectOnce();
    expect(two.store.records('session')[0].efforts['opus-5-6'].medium.calls).toBe(1);
    const head = two.store.head('Alpha');
    await two.svc.collectOnce();
    expect(two.store.head('Alpha')).toBe(head);
    expect(col.needsEffortRead({ prev: { hash: 'h', xv: col.EFFORT_REV } })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the settings record keeps the level set per model, which wins over the general one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-effort-set-'));
    const write = (x) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(x));
    write({ effortLevel: 'xhigh', modelSettings: { 'claude-sonnet-5-6': { effortLevel: 'high' }, 'claude-opus-5-6': { effortLevel: 'medium' }, 'claude-x': { other: 1 } } });
    const a = settings.readSettings({ claudeDir: dir });
    expect(a).toMatchObject({ effort: 'xhigh', effortByModel: { 'opus-5-6': 'medium', 'sonnet-5-6': 'high' } });
    expect(settings.regimeLabel(a)).toContain('xhigh, opus-5-6 medium, sonnet-5-6 high');
    write({ effortLevel: 'xhigh', modelSettings: { 'claude-opus-5-6': { effortLevel: 'high' }, 'claude-sonnet-5-6': { effortLevel: 'high' } } });
    expect(settings.sameSettings(a, settings.readSettings({ claudeDir: dir }))).toBe(false);
    write({ effortLevel: 'xhigh' });
    expect(settings.readSettings({ claudeDir: dir }).effortByModel).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test.describe('the report', () => {
  const now = T0 + 3 * 60 * 60e3;

  test('units, share, calls and sessions by level and by model and level; unknown is its own row', () => {
    const rep = buildReport([session({ high: 6e6, medium: 2e6 }), session({ high: 1e6 }), session({ high: 1e6 }, { efforts: undefined })], { now, days: 7 });
    expect(rep.effort.levels).toEqual([
      { effort: 'medium', unitsM: 2, sharePct: 20, calls: 2, sessions: 0 }, { effort: 'high', unitsM: 7, sharePct: 70, calls: 4, sessions: 1 },
      { effort: 'mixed', unitsM: 0, sharePct: 0, calls: 0, sessions: 1 }, { effort: 'unknown', unitsM: 1, sharePct: 10, calls: 4, sessions: 1 }]);
    expect(rep.effort.rows.map((x) => [x.model, x.effort, x.unitsM, x.sessions])).toEqual([['opus-5-6', 'high', 7, 2], ['opus-5-6', 'medium', 2, 1], ['opus-5-6', 'unknown', 1, 1]]);
    expect(renderText(rep)).toMatch(/opus-5-6 high\s+7M\s+70%/);
  });

  test('a session partly before the window counts only its share inside it', () => {
    const rep = buildReport([session({ high: 4e6 }, { byDay: { [day]: 1e6, '2026-11-01': 3e6 } })], { now, days: 7 });
    expect(rep.effort.levels).toMatchObject([{ effort: 'high', unitsM: 1, sharePct: 100 }]);
    expect(rep.effort.rows).toMatchObject([{ effort: 'high', unitsM: 1, sharePct: 100 }]);
  });

  test('bug hunter: first pass by the level its workers ran at, with n and too few', () => {
    const item = (id, attempts) => ({ type: 'bh-item', key: `Alpha|bh|${id}`, origin: 'Alpha', seq: 1, at: iso(60), item: id, outcome: 'fixed', attempts, startedAt: iso(0), finishedAt: iso(40), reviews: {}, workers: [`hw${id}`] });
    const worker = (id, level) => session({ [level]: 1e6 }, { cls: 'bh-worker', wtId: `hw${id}`, bh: { role: 'worker', item: id } });
    const records = [];
    for (let i = 1; i <= 5; i++) records.push(item(i, i === 1 ? 2 : 1), worker(i, 'high'));
    records.push(item(6, 1), worker(6, 'medium'), item(7, 1));
    const rep = buildReport(records, { now, days: 7 });
    expect(rep.effort.bugHunter).toEqual([
      { effort: 'medium', fixed: 1, firstPass: 1, firstPassYieldPct: 100, tooFew: true },
      { effort: 'high', fixed: 5, firstPass: 4, firstPassYieldPct: 80, tooFew: false },
      { effort: 'unknown', fixed: 1, firstPass: 1, firstPassYieldPct: 100, tooFew: true }]);
  });

  test('a landed fix by the level of the sessions that wrote it, too few under the same limits', () => {
    const records = [];
    for (let i = 1; i <= 3; i++) {
      const s = session({ [i < 3 ? 'high' : 'low']: i * 1e6 }, { made: { commits: 1, prs: [] } });
      records.push(s, { type: 'work-item', key: `Alpha|item|o/r#${i}`, origin: 'Alpha', seq: i, at: iso(60), item: `o/r#${i}`, first: iso(1), done: iso(50), lastDay: day, sessions: [s.wtId], state: 'done' });
    }
    const rep = buildReport(records, { now, days: 7 });
    const by = Object.fromEntries((rep.landed.efforts || []).map((x) => [x.effort, x]));
    const models = rep.landed.models.reduce((a, r) => a + r.fixes, 0);
    expect(models, 'the fixture landed its items').toBe(3);
    expect([by.high.fixes, by.low.fixes]).toEqual([2, 1]);
    expect(by.low).toMatchObject({ tooFew: true, medianUnitsM: 3 });
    const text = renderText(rep);
    expect(text).toContain('Units per finished item by effort level');
    expect(text).toMatch(/low\s+3M\s+all-in 3M per landed fix\s+\(n=1, too few\)/);
  });
});

test('the weekly page: the levels of the week, every string escaped; a week saved before has no section', async () => {
  const data = await retro.buildRetro('2026-12-07', { records: [session({ high: 6e6 }, { efforts: { '<b>x': { high: { calls: 1, units: 6e6, main: 6e6 } } } })], now: Date.parse('2026-12-15T12:00:00Z'), gh: null, model: null, previous: null, waiting: null, limit: null });
  expect(data.effort.rows).toMatchObject([{ effort: 'high', unitsM: 6 }]);
  const html = retro.renderHtml(data);
  expect(html).toContain('By effort level');
  expect(html).toContain('&lt;b&gt;x');
  expect(html).not.toContain('<b>x');
  expect(retro.renderHtml({ ...data, effort: undefined })).not.toContain('By effort level');
});
