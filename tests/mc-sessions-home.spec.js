// @ts-check
// #603 - lib/mc-sessions-home.js: the session list as the home. Pure, from SYNTHETIC fixtures in the shape
// mc-home.spec.js uses, through the whole pipeline the route runs (view -> Now's cards -> efforts -> home).
// The route is pinned in mc-sessions-home-routes.spec.js; the attachment store in the last describe.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const M = require('../lib/mc-subjects');
const needs = require('../lib/mc-needs');
const E = require('../lib/mc-efforts');
const S = require('../lib/mc-sessions-home');
const { createMcState } = require('../lib/mc-state');

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
let n = 0;
const uid = (tag) => `${tag}-0000-4000-8000-${String(++n).padStart(12, '0')}`;

/** A live row as the cluster view serves it (only the fields MC reads). */
function row({ id = uid('live'), name = 'session', status = 'idle', items = [], wait = null, parentId = null, headline = null } = {}) {
  return {
    id, name, status, reason: wait && wait.on === 'you' ? { kind: 'you', text: wait.what, since: wait.at, source: 'reported' } : null,
    cwd: 'C:\\dev\\widgets', server: 'alpha', serverUrl: null, lastActivity: NOW - MIN,
    brief: { items: items.map((it) => ({ title: '', state: 'in-progress', note: '', stage: null, source: 'agent', url: null, key: it.ref, ...it })),
      headline, reportAt: NOW - 5 * MIN, wait },
    spawn: { parentId, replaces: [], createdAt: NOW - 60 * MIN },
  };
}
const YOU = (what, extra = {}) => ({ on: 'you', what, at: NOW - 20 * MIN, ...extra });

/** The pipeline the route runs. `metaByKey` stands in for the tracker. */
function home(rows, { metaByKey = {}, attached = {} } = {}) {
  const nodes = M.sessionNodes({ rows, closed: [], now: NOW });
  const v = M.buildView({ nodes, metaByKey, projects: [], now: NOW, platform: 'win32' });
  const now = needs.buildNow({ nodes, view: v, now: NOW });
  const efforts = E.buildEfforts({ nodes, subjects: v.subjects, cards: now.answerNow, actions: now.actions,
    servers: [{ name: 'alpha', ok: true }], now: NOW });
  return S.buildSessionsHome({ efforts, subjects: v.subjects, metaByKey, attached, nodes, now: NOW });
}

test.describe('#603 rows: every session the person started, its live children inside', () => {
  test('a lead with a child and a grandchild is ONE row; a lone session is a single row', () => {
    const lead = row({ name: 'Widgets module', headline: 'Fixing the last checks' });
    const kid = row({ name: 'parser fixes', parentId: lead.id });
    const grand = row({ name: 'parser timeout', parentId: kid.id, status: 'working' });
    const lone = row({ name: 'Docs clarity' });
    const out = home([lead, kid, grand, lone]);
    expect(out.rows.map((r) => r.name).sort()).toEqual(['Docs clarity', 'Widgets module']);
    const m = out.rows.find((r) => r.id === lead.id);
    expect(m.single).toBe(false);
    expect(m.doing).toBe('Fixing the last checks');
    expect(m.kids.map((k) => [k.name, k.depth])).toEqual([['parser fixes', 1], ['parser timeout', 2]]);
    expect(out.rows.find((r) => r.id === lone.id).single).toBe(true);
  });

  test('a closed child is counted, not listed', () => {
    const lead = row({ name: 'lead' });
    const kid = row({ name: 'kid', parentId: lead.id });
    const nodes = M.sessionNodes({ rows: [lead, kid], closed: [], now: NOW });
    nodes.push({ ...nodes[1], id: uid('closed'), name: 'gone kid', closed: true, closedAt: NOW - MIN, parentId: lead.id });
    const v = M.buildView({ nodes, projects: [], now: NOW, platform: 'win32' });
    const efforts = E.buildEfforts({ nodes, subjects: v.subjects, servers: [{ name: 'alpha', ok: true }], now: NOW });
    const out = S.buildSessionsHome({ efforts, subjects: v.subjects, now: NOW });
    const r = out.rows.find((x) => x.id === lead.id);
    expect(r.kids.map((k) => k.name)).toEqual(['kid']);
    expect(r.closedCount).toBe(1);
  });
});

test.describe('#603 open work counted by stage; finished work one number', () => {
  test('merged and tested items are finished; the rest count under their stage, no stage = to-start', () => {
    const lead = row({ name: 'plate', items: [{ ref: 'ado:1', stage: 'in-review' }, { ref: 'ado:2', stage: 'fixing' }] });
    const kid = row({ name: 'k', parentId: lead.id, items: [{ ref: 'ado:3', stage: 'merged' }, { ref: 'ado:4', stage: 'tested' }, { ref: 'ado:5' },
      { ref: 'ado:6', stage: 'in-review' }] });
    const r = home([lead, kid]).rows.find((x) => x.id === lead.id);
    expect(r.open).toEqual([{ stage: 'in-review', count: 2 }, { stage: 'fixing', count: 1 }, { stage: 'to-start', count: 1 }]);
    expect(r.openTotal).toBe(4);
    expect(r.finished).toEqual({ total: 2, merged: 1, tested: 1, done: 0 });
  });

  test('a tracker-closed item is finished (done) whatever stage a session last reported', () => {
    const lead = row({ name: 'x', items: [{ ref: 'ado:7', stage: 'fixing' }] });
    const r = home([lead], { metaByKey: { 'ado:7': { key: 'ado:7', ref: 'ado:7', title: 'Closed one', closed: true } } }).rows[0];
    expect(r.open).toEqual([]);
    expect(r.finished.done).toBe(1);
  });

  test('itemCountOf: a station of Merged is finished; no subject is to-start', () => {
    expect(S.itemCountOf({ stage: { current: 'in-review', station: 'Merged' } })).toEqual({ finished: 'merged' });
    expect(S.itemCountOf(null)).toEqual({ open: 'to-start' });
  });
});

test.describe('#603 what waits: each card with its chain and its item', () => {
  test('a grandchild\'s question names mission > child > grandchild, and the row says a grandchild asks', () => {
    const lead = row({ name: 'Widgets module' });
    const kid = row({ name: 'parser fixes', parentId: lead.id });
    const grand = row({ name: 'parser timeout', parentId: kid.id, items: [{ ref: 'ado:9001' }], wait: YOU('Raise the timeout?', { ref: 'ado:9001' }) });
    const meta = {
      'ado:9001': { key: 'ado:9001', ref: 'ado:9001', title: 'Parser read times out', type: 'Product Backlog Item', parent: { key: 'ado:9000', ref: 'ado:9000' } },
      'ado:9000': { key: 'ado:9000', ref: 'ado:9000', title: 'Widget checks', type: 'Feature' },
    };
    const out = home([lead, kid, grand], { metaByKey: meta });
    expect(out.waitingCount).toBe(1);
    const w = out.waiting[0];
    expect(w.mission).toMatchObject({ id: lead.id, name: 'Widgets module' });
    expect(w.chain.map((c) => [c.name, c.depth])).toEqual([['parser fixes', 1], ['parser timeout', 2]]);
    expect(w.item).toMatchObject({ key: 'ado:9001', title: 'Parser read times out', type: 'Product Backlog Item' });
    expect(w.item.under).toMatchObject({ key: 'ado:9000', title: 'Widget checks', type: 'Feature', count: 1 });
    const r = out.rows.find((x) => x.id === lead.id);
    expect(r.waitsYou).toMatchObject({ count: 1, depth: 2, sessionId: grand.id });
    expect(r.state).toBe('needs-you');
  });

  test('the lead\'s own wait has an empty chain and depth 0', () => {
    const lead = row({ name: 'AI epic', wait: YOU('Limits in the answer?') });
    const out = home([lead]);
    expect(out.waiting[0].chain).toEqual([]);
    expect(out.rows[0].waitsYou.depth).toBe(0);
  });

  test('chainOf never loops on a parent cycle', () => {
    const e = { id: 'L', sessions: [{ id: 'L' }, { id: 'a', parentId: 'b', depth: 1 }, { id: 'b', parentId: 'a', depth: 1 }] };
    expect(S.chainOf(e, 'a').map((c) => c.id)).toEqual(['b', 'a']);
  });

  test('a card that may already be answered is listed after the real debts, and not counted', () => {
    const effort = { id: 'L', name: 'lead', sessions: [{ id: 'L', depth: 0 }], state: 'needs-you',
      needsYou: [{ id: 'guess', kind: 'wait', sessionId: 'L', askedAt: NOW - 50 * MIN, maybeAnswered: true },
        { id: 'real', kind: 'wait', sessionId: 'L', askedAt: NOW - 5 * MIN }] };
    const out = S.buildSessionsHome({ efforts: { efforts: [effort] }, now: NOW });
    expect(out.waiting.map((w) => [w.id, w.owed])).toEqual([['real', true], ['guess', false]]);
    expect(out.waitingCount).toBe(1);
    expect(out.rows[0].waitsYou).toMatchObject({ count: 1, sessionId: 'L' });
  });
});

test.describe('#603 the tracker item: attached, else offered', () => {
  test('a mission with no attachment offers the item its lead reported; attached, it names that one', () => {
    const lead = row({ name: 'clarity', items: [{ ref: 'ado:42' }] });
    const meta = { 'ado:42': { key: 'ado:42', ref: 'ado:42', title: 'Setup guide', type: 'Product Backlog Item' } };
    const before = home([lead], { metaByKey: meta }).rows[0];
    expect(before.item).toBeNull();
    expect(before.suggest).toMatchObject({ key: 'ado:42', title: 'Setup guide' });
    const after = home([lead], { metaByKey: { ...meta, 'ado:40': { key: 'ado:40', title: 'Docs', type: 'Feature' } },
      attached: { [lead.id]: { key: 'ado:40', ref: 'ado:40', at: NOW } } }).rows[0];
    expect(after.item).toMatchObject({ key: 'ado:40', title: 'Docs', type: 'Feature' });
    expect(after.suggest).toBeNull();
  });

  test('#917 an attachment follows the lead through hand-offs; its own wins over an older one', () => {
    const lead = row({ id: 'third', name: 'clarity' });
    lead.spawn.replaces = ['second', 'first'];
    const at = (key) => ({ key, ref: key, at: NOW });
    expect(home([lead], { attached: { first: at('ado:40') } }).rows[0].item).toMatchObject({ key: 'ado:40' });
    expect(home([lead], { attached: { first: at('ado:40'), second: at('ado:41') } }).rows[0].item).toMatchObject({ key: 'ado:41' });
    expect(home([lead], { attached: { first: at('ado:40'), third: at('ado:42') } }).rows[0].item).toMatchObject({ key: 'ado:42' });
    expect(S.leadIds('third', M.sessionNodes({ rows: [lead], closed: [], now: NOW }))).toEqual(['third', 'second', 'first']);
  });

  test('#917 a detach after a hand-off really detaches: the older sessions\' attachment goes too', () => {
    const lead = row({ id: 'heir', name: 'clarity' });
    lead.spawn.replaces = ['elder'];
    const nodes = M.sessionNodes({ rows: [lead], closed: [], now: NOW });
    const kept = { elder: { key: 'ado:40', ref: 'ado:40', at: NOW }, other: { key: 'ado:43', ref: 'ado:43', at: NOW } };
    const store = { setAttached: (id, item) => { if (item) kept[id] = item; else delete kept[id]; return true; } };
    expect(S.attach(store, 'heir', { key: 'ado:41', ref: 'ado:41' }, nodes)).toBe(true);
    expect(Object.keys(kept).sort()).toEqual(['elder', 'heir', 'other']);
    expect(S.attach(store, 'heir', null, nodes)).toBe(true);
    expect(home([lead], { attached: kept }).rows[0].item).toBeNull();
    expect(Object.keys(kept)).toEqual(['other']);
  });

  test('a session that reported nothing has no item and no offer', () => {
    const r = home([row({ name: 'drone' })]).rows[0];
    expect(r.item).toBeNull();
    expect(r.suggest).toBeNull();
  });

  test('the store keeps an attachment across a restart, refuses a bad one, and detaches with null', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc603-'));
    const file = path.join(dir, 'mc-state.json');
    try {
      const a = createMcState({ file, now: () => NOW });
      expect(a.setAttached('lead-1', { key: 'ado:40', ref: 'ado:40' })).toBe(true);
      expect(a.setAttached('lead-2', { ref: 'no key' })).toBe(false);
      expect(a.setAttached('', { key: 'ado:1' })).toBe(false);
      expect(a.flush()).toBe(true);
      const b = createMcState({ file, now: () => NOW + MIN });
      expect(b.attached()).toEqual({ 'lead-1': { key: 'ado:40', ref: 'ado:40', at: NOW } });
      expect(b.setAttached('lead-1', null)).toBe(true);
      expect(b.attached()).toEqual({});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
