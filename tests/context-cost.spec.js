// #630 - context cost: cache reads and writes per context band, cold starts, what tool results put into the
// context, and the child sessions' own hand-off size. Pure over the modules.
const { test, expect } = require('@playwright/test');
const { createSessionAccumulator } = require('../lib/usage-session');
const col = require('../lib/usage-collector');
const { buildReport, renderText } = require('../lib/usage-report');
const retro = require('../lib/usage-retro');
const H = require('../lib/handoff');
const { contextBudget } = require('../lib/context-budget');

const T0 = Date.parse('2026-12-01T08:00:00Z');
const at = (min) => new Date(T0 + min * 60e3).toISOString();
const asst = (min, id, usage, content, extra = {}) => ({
  type: 'assistant', timestamp: at(min), requestId: `r-${id}`,
  message: { id, model: 'claude-sonnet-5-5', stop_reason: 'tool_use', content: content || [], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage } }, ...extra,
});
const use = (id, name) => ({ type: 'tool_use', id, name, input: { n: id } });
const result = (min, id, content) => ({ type: 'user', timestamp: at(min), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });

function summary() {
  const a = createSessionAccumulator();
  // the cold start: the first call writes the whole prompt (context 50k)
  a.main(asst(1, 'm1', { cache_creation_input_tokens: 50_000, cache_creation: { ephemeral_1h_input_tokens: 50_000 } }, [use('t1', 'Read')]));
  a.main(result(2, 't1', 'x'.repeat(4000)));
  // context 150k
  a.main(asst(3, 'm2', { cache_read_input_tokens: 140_000, cache_creation_input_tokens: 10_000 }, [use('t2', 'Bash')]));
  a.main(result(4, 't2', [{ type: 'text', text: 'y'.repeat(800) }, { type: 'image', source: { data: 'z'.repeat(9000) } }]));
  // context 250k
  a.main(asst(5, 'm3', { cache_read_input_tokens: 240_000, cache_creation_input_tokens: 10_000 }));
  // a subagent: its first call is a cold start of its own, its second is not
  a.sub(asst(6, 's1', { cache_creation_input_tokens: 20_000 }), 'Explore', 'agent-1');
  a.sub(asst(7, 's2', { cache_read_input_tokens: 20_000, cache_creation_input_tokens: 1_000 }), 'Explore', 'agent-1');
  return a.finish();
}

test.describe('a session\'s context cost (#630)', () => {
  test('cache reads and writes are banded by the context each call sent, main and subagent calls alike', () => {
    const s = summary();
    expect(s.ctxBands).toEqual({
      under100k: { calls: 3, cr: 20_000, cw: 71_000, cw1h: 50_000 },
      to200k: { calls: 1, cr: 140_000, cw: 10_000, cw1h: 0 },
      over200k: { calls: 1, cr: 240_000, cw: 10_000, cw1h: 0 },
    });
  });

  test('a cold start is the first call of the session and of each subagent, and costs its cache write', () => {
    expect(summary().cold).toEqual({ n: 2, units: 125_000, subN: 1, subUnits: 25_000 });
  });

  test('tool results are measured by size per tool, text only, and never kept', () => {
    const s = summary();
    expect(s.toolOut).toEqual({ Read: 4000, Bash: 800 });
    expect(JSON.stringify(s)).not.toContain('xxxx');
  });

  test('the record carries them, and a session recorded before them is read once more', () => {
    const rec = col.buildSessionRecord({ origin: 'A', sid: 's', summary: { ...summary(), project: 'p' }, entry: null });
    expect(rec.ctxBands.over200k.cr).toBe(240_000);
    expect(rec.cold.n).toBe(2);
    expect(rec.toolOut.Read).toBe(4000);
    expect(col.needsContextRead({ prev: { hash: 'h' } })).toBe(true);
    expect(col.needsContextRead({ prev: { hash: 'h', cv: col.CONTEXT_REV } })).toBe(false);
    expect(col.needsContextRead({ prev: { hash: null } })).toBe(false);
    expect(col.needsContextRead({ prev: undefined })).toBe(false);
  });
});

const NOW = Date.parse('2026-12-03T12:00:00Z');
const record = (sid, extra = {}) => ({
  type: 'session', origin: 'A', key: `A|${sid}`, sid, at: at(10), start: at(0), end: at(9), project: 'p', cls: 'interactive',
  tok: { in: 0, out: 0, cr: 400_000, cw: 91_000, cw1h: 50_000 }, units: 1_000_000, byDay: { '2026-12-01': 1_000_000 }, models: {}, ...extra,
});
const measured = () => { const s = summary(); return { ctxBands: s.ctxBands, cold: s.cold, toolOut: s.toolOut }; };

test.describe('the report (#630)', () => {
  test('reads, writes and cost per band, cold starts, and the tools that filled the context', () => {
    const r = buildReport([record('s1', measured())], { now: NOW, days: 7 });
    expect(r.context.measuredPct).toBe(100);
    expect(r.context.bands.map((b) => [b.band, b.readTokM, b.writeTokM])).toEqual([['under 100k', 0, 0.1], ['100-200k', 0.1, 0], ['over 200k', 0.2, 0]]);
    // cache cost: reads x0.1, 5 min writes x1.25, 1 h writes x2 - under 100k is the biggest here
    expect(r.context.bands.map((b) => b.sharePct)).toEqual([67.1, 13.9, 19.1]);
    expect(r.context.cold).toMatchObject({ n: 2, subN: 1, unitsM: 0.1, sharePct: 12.5 });
    expect(r.context.toolOut).toEqual([{ tool: 'Read', kTok: 1 }, { tool: 'Bash', kTok: 0 }]);
    const text = renderText(r);
    expect(text).toContain('Cache by context size');
    expect(text).toContain('over 200k');
    expect(text).toContain('Cold starts 2 (1 of them subagents)');
  });

  test('a record without the figures lowers the share measured; none at all prints no table', () => {
    const half = buildReport([record('s1', measured()), record('s2')], { now: NOW, days: 7 });
    expect(half.context.measuredPct).toBe(50);
    const none = buildReport([record('s2')], { now: NOW, days: 7 });
    expect(none.context).toBeNull();
    expect(renderText(none)).not.toContain('Cache by context size');
  });
});

test.describe('the weekly retro (#630)', () => {
  const week = '2026-11-30';
  const values = (records) => retro.weekValues(records, week, { now: NOW, gh: null }).values;

  test('the cost over 200k, its share and the cold starts are figures and loss candidates', () => {
    const v = values([record('s1', measured())]);
    expect(v.big_ctx_share).toBe(19.1);
    expect(v.cold_units).toBe(0.1);
    expect(v.big_ctx_units).toBe(0);
    const losses = retro.lossCandidates({ ...v, big_ctx_units: 3 });
    expect(losses.map((l) => l.id)).toEqual(expect.arrayContaining(['big_context', 'cold_starts']));
  });

  test('measured on too little of the week is "not recorded", never a small number', () => {
    const v = values([record('s1', measured()), record('s2')]);
    expect(v.big_ctx_units).toBeNull();
    expect(v.big_ctx_share).toBeNull();
    expect(v.cold_units).toBeNull();
  });

  // A total on part of a week is short by what is missing, which next week reads as an improvement.
  test('a week short of a few records keeps the share and drops the totals', () => {
    const rest = record('s2', { units: 80_000, byDay: { '2026-12-01': 80_000 } });
    const v = values([record('s1', measured()), rest]); // 92.6% of the units carry the figures
    expect(v.big_ctx_share).toBe(19.1);
    expect(v.big_ctx_units).toBeNull();
    expect(v.cold_units).toBeNull();
  });

  test('a gap too small to move a trend keeps the totals', () => {
    const rest = record('s2', { units: 5_000, byDay: { '2026-12-01': 5_000 } });
    const v = values([record('s1', measured()), rest]); // 99.5%
    expect(v.big_ctx_units).toBe(0);
    expect(v.cold_units).toBe(0.1);
  });

  test("the page escapes a tool's name", async () => {
    const odd = { ...measured(), toolOut: { '<img src=x>': 8000, constructor: 4000 } };
    const d = await retro.buildRetro(week, { records: [record('s1', odd)], now: NOW, gh: null, model: null, previous: null, waiting: null, limit: null });
    expect(d.context.toolOut).toEqual([{ tool: '<img src=x>', kTok: 2 }, { tool: 'constructor', kTok: 1 }]);
    const html = retro.renderHtml(d);
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).not.toContain('<img src=x>');
  });

  test('the page shows the bands, and a week saved before them still renders', async () => {
    const d = await retro.buildRetro(week, { records: [record('s1', measured())], now: NOW, gh: null, model: null, previous: null, waiting: null, limit: null });
    const html = retro.renderHtml(d);
    expect(html).toContain('Cache by context size');
    expect(html).toContain('Tool results put into the context');
    const old = { ...d };
    delete old.context;
    expect(retro.renderHtml(old)).not.toContain('Cache by context size');
  });
});

test.describe('a child session\'s own hand-off size (#630)', () => {
  const NOWMS = 1_700_000_000_000;
  const MIN = 60 * 1000;
  const BUDGET = contextBudget({ ctxWindow: 1_000_000, autoCompactWindow: 400_000 });
  const row = (tokens, parentId) => ({
    agent: 'claude', status: 'idle', waitingFor: null, compacting: false, agentReady: true, usageLimit: null, backgroundTasks: [],
    reason: { kind: 'external', text: 'PR review' }, metrics: { ctx: tokens / 10_000, ctxWindow: 1_000_000, budget: BUDGET },
    spawn: parentId === undefined ? null : { parentId, replaces: [] },
    brief: { hidden: false, turnAt: NOWMS - 40 * MIN, stoppedAt: NOWMS - 30 * MIN, wait: { on: 'external', at: NOWMS - 30 * MIN }, items: [], handoff: null },
  });
  const why = (r, config, terms) => H.handoffCandidate(r, { now: NOWMS, cfg: H.handoffConfig(config), supported: true, terms }).why;

  test('a child is offered a hand-off at 200k; a session with no parent keeps the general size', () => {
    expect(why(row(210_000, 'lead'), null)).toBeNull();
    expect(why(row(190_000, 'lead'), null)).toBe('small');
    expect(why(row(210_000), null)).toBe('small');          // the budget's 300k
    expect(why(row(210_000, null), null)).toBe('small');    // a spawn record with no parent
  });

  test('a general size raised on one machine does not raise the children\'s', () => {
    expect(why(row(210_000, 'lead'), { ctxThreshold: 500_000 })).toBeNull();
    expect(why(row(210_000), { ctxThreshold: 500_000 })).toBe('small');
  });

  test('a general size lower than the child size applies to children too', () => {
    expect(why(row(160_000, 'lead'), { ctxThreshold: 150_000 })).toBeNull();
  });

  test('the child size is configurable, and a bad value falls back', () => {
    expect(why(row(210_000, 'lead'), { childCtxThreshold: 250_000 })).toBe('small');
    expect(H.handoffConfig({ childCtxThreshold: 250_000 }).childCtxThreshold).toBe(250_000);
    expect(H.handoffConfig({ childCtxThreshold: -1 }).childCtxThreshold).toBe(200_000);
    expect(H.handoffConfig(null).childCtxThreshold).toBe(200_000);
  });

  test('the size changes nothing else: a child mid-task is still not handed off', () => {
    const r = row(350_000, 'lead');
    r.brief.wait = null;
    r.reason = null;
    expect(why(r, null)).toBe('no-boundary');
  });
});
