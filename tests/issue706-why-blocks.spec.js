// @ts-check
// #706 - an ask or a wait carries an optional `why` (the cost of waiting) and `blocks` (a count or refs):
// validated once (lib/session-brief.js), published on the brief, carried on the Answer-now card's `why`
// (lib/mc-needs.js). Additive: the order stays the server's own, and a report without them is as before.
// Pure, from SYNTHETIC rows.
const { test, expect } = require('@playwright/test');
const B = require('../lib/session-brief');
const M = require('../lib/mc-subjects');
const N = require('../lib/mc-needs');

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const ITEM = { items: [{ ref: 'ado:7', title: 'Seven', state: 'in-progress' }] };
const A = (question, extra = {}) => ({ question, context: `why ${question}`, options: [{ label: 'yes' }, { label: 'no' }], ...extra });
const err = (body) => B.validateReport({ headline: 'h', ...body }).error;

test.describe('#706 the report field', () => {
  test('a wait and an ask keep a why and a count or a list of refs', () => {
    const v = B.validateReport({ headline: 'h', wait: { on: 'you', what: 'merge?', why: '  the release   waits ', blocks: 2 },
      asks: [A('which schema?', { why: 'the migration is next', blocks: ['#12', 'ado:7'] })] });
    expect(v.error).toBeUndefined();
    expect(v.report.wait).toMatchObject({ why: 'the release waits', blocks: 2 });
    expect(v.report.asks[0]).toMatchObject({ why: 'the migration is next', blocks: ['#12', 'ado:7'] });
  });

  test('a report without them has neither field (additive)', () => {
    const v = B.validateReport({ headline: 'h', wait: { on: 'you', what: 'merge?' }, asks: [A('q')] });
    expect(v.report.wait).not.toHaveProperty('why');
    expect(v.report.wait).not.toHaveProperty('blocks');
    expect(v.report.asks[0]).not.toHaveProperty('why');
  });

  test('a wrong one is refused with the shape, never cut', () => {
    expect(err({ wait: { on: 'you', what: 'x', why: 'y'.repeat(B.LIMITS.why + 1) } })).toContain('"why" is longer');
    expect(err({ wait: { on: 'you', what: 'x', why: 5 } })).toContain('must be a string');
    expect(err({ wait: { on: 'you', what: 'x', why: 'a\u001b[31m' } })).toContain('control characters');
    expect(err({ wait: { on: 'you', what: 'x', blocks: 0 } })).toContain('1-99');
    expect(err({ wait: { on: 'you', what: 'x', blocks: 1.5 } })).toContain('count or a list');
    expect(err({ wait: { on: 'you', what: 'x', blocks: [] } })).toContain('1-5 refs');
    expect(err({ wait: { on: 'you', what: 'x', blocks: ['a', 'b', 'c', 'd', 'e', 'f'] } })).toContain('1-5 refs');
    expect(err({ wait: { on: 'you', what: 'x', blocks: [3] } })).toContain('plain strings');
    expect(err({ wait: { on: 'you', what: 'x', blocks: ['z'.repeat(41)] } })).toContain('1-40');
    expect(err({ asks: [A('q'), A('r', { blocks: 100 })] })).toContain('asks[1]');
    expect(err({ asks: [A('q', { why: 'z'.repeat(200) })] })).toContain('"why": "short cost of waiting"');
  });

  test('the brief publishes an ask\'s why and blocks, and the note teaches them in one line', () => {
    let e = B.applyReport(B.emptyEntry(), B.validateReport({ ...ITEM, asks: [A('q', { why: 'ships today', blocks: 3 })] }).report, NOW);
    expect(B.buildBrief(e, { reporting: true }).asks[0]).toMatchObject({ why: 'ships today', blocks: 3 });
    const t = B.instructionText(null, 'CMD');
    expect(t).toContain('"why"');
    expect(t).toContain('"blocks"');
  });

  test('whyBlocksOf re-reads a peer\'s row with the same rule: all or nothing', () => {
    expect(B.whyBlocksOf({ why: 'a', blocks: 2 })).toEqual({ why: 'a', blocks: 2 });
    expect(B.whyBlocksOf({ why: 'a', blocks: 0 })).toEqual({});
    expect(B.whyBlocksOf(null)).toEqual({});
  });
});

function row(name, { wait = null, asks = [], status = 'idle' } = {}) {
  return {
    id: `${name}-0000-4000-8000-000000000001`, name, status, reason: wait ? { kind: 'you', text: wait.what, since: wait.at, source: 'reported' } : null,
    waitingFor: null, cwd: 'C:\\dev\\widgets', server: 'alpha', serverUrl: null, lastActivity: NOW - 10 * MIN,
    brief: { items: [], headline: null, reportAt: NOW - 30 * MIN, wait, asks, possibleAsk: null, turnAt: NOW - 40 * MIN },
    spawn: { parentId: null, replaces: [], createdAt: NOW - 120 * MIN },
  };
}
function cards(rows) {
  const nodes = M.sessionNodes({ rows, closed: [], now: NOW });
  const view = M.buildView({ nodes, metaByKey: {}, projects: [], now: NOW, platform: 'win32' });
  return N.pendingCards({ nodes, view, now: NOW });
}

test.describe('#706 the card carries what the agent said', () => {
  test('a wait card and an ask card carry `why.said` and `why.saidBlocks`; a card without them has neither', () => {
    const w = row('waits', { wait: { on: 'you', what: 'merge it?', at: NOW - 20 * MIN, since: NOW - 20 * MIN, why: 'the release waits', blocks: ['#703'] } });
    const a = row('asks', { asks: [{ question: 'which schema?', context: 'c', options: [{ label: 'A' }, { label: 'B' }], at: NOW - 20 * MIN, why: 'the migration is next', blocks: 2 }] });
    const plain = row('plain', { wait: { on: 'you', what: 'ok?', at: NOW - 5 * MIN, since: NOW - 5 * MIN } });
    const all = cards([w, a, plain]);
    const of = (s) => all.find((c) => c.sessionName === s);
    expect(of('waits').why).toMatchObject({ said: 'the release waits', saidBlocks: ['#703'], blocks: 1 });
    expect(of('asks').why).toMatchObject({ said: 'the migration is next', saidBlocks: 2, blocks: 0 });
    expect(of('plain').why).not.toHaveProperty('said');
    expect(of('plain').why).not.toHaveProperty('saidBlocks');
    expect(of('waits')).not.toHaveProperty('said');
  });

  test('a peer\'s malformed why/blocks is dropped, and says nothing of the ranking', () => {
    const bad = row('bad', { wait: { on: 'you', what: 'x?', at: NOW - 5 * MIN, since: NOW - 5 * MIN, why: 'z'.repeat(500), blocks: 9 } });
    const c = cards([bad])[0];
    expect(c.why).not.toHaveProperty('said');
    expect(c.why).not.toHaveProperty('saidBlocks');
  });

  test('the order is unchanged by what an agent says', () => {
    const mk = (said) => [row('one', { wait: { on: 'you', what: 'a?', at: NOW - 30 * MIN, since: NOW - 30 * MIN } }),
      row('two', { wait: { on: 'you', what: 'b?', at: NOW - 10 * MIN, since: NOW - 10 * MIN, ...said } })];
    const order = (rows) => { const nodes = M.sessionNodes({ rows, closed: [], now: NOW }); const view = M.buildView({ nodes, metaByKey: {}, projects: [], now: NOW, platform: 'win32' });
      return N.buildNow({ nodes, view, todos: [], later: {}, now: NOW }).answerNow.map((c) => c.sessionName); };
    expect(order(mk({ why: 'urgent', blocks: 50 }))).toEqual(order(mk({})));
  });
});
