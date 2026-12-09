// @ts-check
// #589 - lib/mc-home.js: the one home, project > mission > item, every waiting card placed ONCE; and the
// card's project falling back to its session's own (lib/mc-needs.js, lib/mc-subjects.js `sessionProjects`).
// Pure, from SYNTHETIC fixtures in the shape mc-efforts.spec.js uses. The route is pinned in
// mc-home-routes.spec.js. Each gate below was mutated once to see its test fail.
const { test, expect } = require('@playwright/test');
const M = require('../lib/mc-subjects');
const needs = require('../lib/mc-needs');
const E = require('../lib/mc-efforts');
const H = require('../lib/mc-home');
const pj = require('../lib/projects');

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
let n = 0;
const uid = (tag) => `${tag}-0000-4000-8000-${String(++n).padStart(12, '0')}`;

const PROJECTS = pj.validateProjects([
  { id: 'widgets', name: 'Widgets', match: { paths: ['C:\\dev\\widgets'] } },
  { id: 'gadgets', name: 'Gadgets', match: { paths: ['C:\\dev\\gadgets'] } },
]).projects;

/** A live row as the cluster view serves it (only the fields MC reads). */
function row(server, { id = uid('live'), name = 'session', status = 'idle', cwd = 'C:\\dev\\widgets', items = [], wait = null, parentId = null,
  createdAt = NOW - 60 * MIN, asks = undefined } = {}) {
  return {
    // A wait on you is published as the session's reason too (the server's one answer to "why is it not working").
    id, name, status, reason: wait && wait.on === 'you' ? { kind: 'you', text: wait.what, since: wait.at, source: 'reported' } : null, cwd, server, serverUrl: server === 'alpha' ? null : `https://${server}.example.test`, lastActivity: NOW - MIN,
    brief: { items: items.map((it) => ({ title: '', state: 'in-progress', note: '', stage: null, source: 'agent', url: null, key: it.ref, ...it })),
      headline: null, reportAt: NOW - 5 * MIN, wait, ...(asks ? { asks } : {}) },
    spawn: { parentId, replaces: [], createdAt },
  };
}
const YOU = (what, extra = {}) => ({ on: 'you', what, at: NOW - 20 * MIN, ...extra });
const item = (k) => ({ ref: `acme/widgets#${k}` });

/** The whole pipeline the route runs: view -> Now's cards -> efforts -> home. */
function home(rows, { projects = PROJECTS } = {}) {
  const nodes = M.sessionNodes({ rows, closed: [], now: NOW });
  const v = M.buildView({ nodes, projects, now: NOW, platform: 'win32' });
  const now = needs.buildNow({ nodes, view: v, now: NOW });
  const efforts = E.buildEfforts({ nodes, subjects: v.subjects, cards: now.answerNow, actions: now.actions,
    servers: [{ name: 'alpha', ok: true }], now: NOW });
  const projectsOut = pj.projectsView({ projects, sessions: [], subjects: v.subjects, waits: v.waits }, { platform: 'win32' });
  return { now, v, out: H.buildHome({ efforts, cards: now.answerNow, actions: now.actions, projects: projectsOut, sessionProjects: v.sessionProjects }) };
}
/** Every card id the home shows, wherever it sits. */
function placed(out) {
  const ids = [];
  for (const p of out.projects) {
    ids.push(...p.cards.map((c) => c.id), ...p.todo.map((c) => c.id));
    for (const m of p.missions) {
      ids.push(...m.cards.map((c) => c.id), ...m.todo.map((c) => c.id));
      for (const i of m.items) ids.push(...i.cards.map((c) => c.id), ...i.todo.map((c) => c.id));
    }
  }
  return ids;
}

test.describe('#589 a card about no work item is in its session\'s project', () => {
  test('a wait on you with no item takes the project the session\'s folder is in', () => {
    const r = row('alpha', { cwd: 'C:\\dev\\gadgets\\src', wait: YOU('OK to deploy?') });
    const { now } = home([r]);
    const c = now.answerNow.find((x) => x.sessionId === r.id);
    expect(c.subjectKey).toBeNull();
    expect(c.project).toBe('gadgets');
  });

  test('a card about an item keeps its item\'s project, never the session\'s', () => {
    // The item's repo names no configured project: the subject is `other`, the session is in gadgets.
    const r = row('alpha', { cwd: 'C:\\dev\\gadgets', items: [{ ref: 'acme/elsewhere#7' }], wait: YOU('OK?', { ref: 'acme/elsewhere#7' }) });
    const { now, v } = home([r]);
    const c = now.answerNow.find((x) => x.sessionId === r.id);
    expect(c.subjectKey).toBe('acme/elsewhere#7');
    expect(c.project).toBe(v.subjects.find((s) => s.key === 'acme/elsewhere#7').project);
  });

  test('a session no project claims leaves its card\'s project unknown, never "other"', () => {
    const r = row('alpha', { cwd: 'C:\\tmp', wait: YOU('which one?') });
    const { now } = home([r]);
    expect(now.answerNow.find((x) => x.sessionId === r.id).project).toBeNull();
  });

  test('#652 a card about no item that names a project by name or id is in that project, not the session\'s folder', () => {
    // A triage run in the widgets folder carries a test the person must DO on gadgets' app (owner, 2026-12-09:
    // two Tactical Map cards of a run started in web-terminal's folder were tagged web-terminal).
    const action = row('alpha', { cwd: 'C:\\dev\\widgets', items: [item(1), { ref: 'acme/gadgets#2' }],
      wait: YOU('Walk and drawing test, and two cards', { kind: 'action', steps: ['Open the app and draw a line'], where: 'phone, Gadgets 0.2.58' }) });
    const asks = row('alpha', { cwd: 'C:\\dev\\widgets', items: [item(3), { ref: 'acme/gadgets#4' }],
      asks: [{ question: 'Ship the gadgets build now?', context: 'it passed on the phone', options: [{ label: 'Yes', consequence: 'it ships' }, { label: 'No', consequence: 'it waits' }] }] });
    const { now } = home([action, asks]);
    const a = now.actions.find((x) => x.sessionId === action.id);
    expect(a.subjectKey).toBeNull();
    expect(a.project).toBe('gadgets');
    const q = now.answerNow.find((x) => x.sessionId === asks.id);
    expect(q.subjectKey).toBeNull();
    expect(q.project).toBe('gadgets');
  });

  test('a card that names two projects, or none, stays in its session\'s project', () => {
    // In the gadgets folder, naming Widgets FIRST: a "first name found" rule would say widgets.
    const both = row('alpha', { cwd: 'C:\\dev\\gadgets', wait: YOU('The Widgets badge and the Gadgets test still wait on you') });
    const none = row('alpha', { cwd: 'C:\\dev\\widgets', wait: YOU('OK to deploy the gadget?') }); // "gadget" is not the name "Gadgets"
    const { now } = home([both, none]);
    expect(now.answerNow.find((x) => x.sessionId === both.id).project).toBe('gadgets');
    expect(now.answerNow.find((x) => x.sessionId === none.id).project).toBe('widgets');
  });

  test('buildView lists every node\'s own project', () => {
    const a = row('alpha', { cwd: 'C:\\dev\\widgets' });
    const b = row('alpha', { cwd: 'C:\\somewhere\\else' });
    const { v } = home([a, b]);
    expect(v.sessionProjects[a.id]).toBe('widgets');
    expect(v.sessionProjects[b.id]).toBe('other');
  });
});

test.describe('#589 the home: project > mission > item', () => {
  test('a mission is in the project most of its live sessions are in', () => {
    const lead = row('alpha', { name: 'lead', cwd: 'C:\\dev\\widgets', status: 'working' });
    const k1 = row('alpha', { name: 'k1', cwd: 'C:\\dev\\gadgets', status: 'working', parentId: lead.id });
    const k2 = row('alpha', { name: 'k2', cwd: 'C:\\dev\\gadgets', status: 'working', parentId: lead.id });
    const { out } = home([lead, k1, k2]);
    const g = out.projects.find((p) => p.id === 'gadgets');
    expect(g.missions.map((m) => m.id)).toEqual([lead.id]);
    expect(out.projects.find((p) => p.id === 'widgets')).toBeUndefined(); // nothing there: left out
  });

  test('a tie goes to the lead\'s project; a tree in no project is under Other, listed last', () => {
    const lead = row('alpha', { name: 'lead', cwd: 'C:\\dev\\gadgets', status: 'working' });
    const kid = row('alpha', { name: 'kid', cwd: 'C:\\dev\\widgets', status: 'working', parentId: lead.id });
    const loose = row('alpha', { name: 'stray', cwd: 'C:\\tmp', wait: YOU('which one?') });
    const { out } = home([lead, kid, loose]);
    expect(out.projects.map((p) => p.id)).toEqual(['gadgets', 'other']);
    expect(out.projects[0].missions[0].id).toBe(lead.id);
    expect(out.projects[1].name).toBe('Other');
    expect(out.projects[1].missions.map((m) => m.id)).toEqual([loose.id]);
  });

  test('a card sits on the item it is about when the mission carries it, else on the mission - and only once', () => {
    const lead = row('alpha', { name: 'lead', status: 'working', items: [item(1)] });
    const onItem = row('alpha', { name: 'k1', parentId: lead.id, items: [item(2)], wait: YOU('merge it?', { ref: 'acme/widgets#2' }) });
    const onMission = row('alpha', { name: 'k2', parentId: lead.id, wait: YOU('which port?') });
    const { now, out } = home([lead, onItem, onMission]);
    const m = out.projects[0].missions[0];
    expect(m.items.find((i) => i.key === 'acme/widgets#2').cards.map((c) => c.sessionId)).toEqual([onItem.id]);
    expect(m.cards.map((c) => c.sessionId)).toEqual([onMission.id]);
    expect(m.owed).toBe(2);
    expect(out.projects[0].owed).toBe(2);
    // Every card Now shows is on the home exactly once.
    const ids = placed(out);
    expect(ids.sort()).toEqual(now.answerNow.map((c) => c.id).sort());
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('order: the debts in screen order; the project that owes most comes first; a possible ask is shown but not counted', () => {
    const w1 = row('alpha', { name: 'w1', cwd: 'C:\\dev\\widgets', wait: YOU('one?') });
    const g1 = row('alpha', { name: 'g1', cwd: 'C:\\dev\\gadgets', wait: YOU('two?') });
    const g2 = row('alpha', { name: 'g2', cwd: 'C:\\dev\\gadgets', wait: YOU('three?') });
    const { now, out } = home([w1, g1, g2]);
    expect(out.projects.map((p) => [p.id, p.owed])).toEqual([['gadgets', 2], ['widgets', 1]]);
    const idOf = (r) => now.answerNow.find((c) => c.sessionId === r.id).id;
    expect(out.order.slice(-1)).toEqual([idOf(w1)]);
    expect(out.order.slice(0, 2).sort()).toEqual([idOf(g1), idOf(g2)].sort());
  });

  test('a to-do sits like a card: on its item, else its mission; cards and to-dos are each placed once', () => {
    const lead = row('alpha', { name: 'lead', status: 'working', items: [item(5)] });
    const act = row('alpha', { name: 'act', parentId: lead.id, items: [item(6)],
      wait: YOU('try it on the phone', { ref: 'acme/widgets#6', kind: 'action', steps: ['Install', 'Open'], where: 'phone' }) });
    const ask = row('alpha', { name: 'ask', parentId: lead.id, wait: YOU('which port?') });
    const { now, out } = home([lead, act, ask]);
    expect(now.actions.map((c) => c.sessionId)).toEqual([act.id]);
    const m = out.projects[0].missions[0];
    expect(m.items.find((i) => i.key === 'acme/widgets#6').todo.map((c) => c.sessionId)).toEqual([act.id]);
    expect(m.todo).toEqual([]);
    const ids = placed(out);
    expect(ids.sort()).toEqual([...now.answerNow, ...now.actions].map((c) => c.id).sort());
    expect(new Set(ids).size).toBe(ids.length);
    expect(out.order).toHaveLength(2);
  });

  test('a supervisor card (no effort carries it) is on its project, never dropped', () => {
    const efforts = { efforts: [{ id: 'L', name: 'lead', state: 'moving', sessions: [{ id: 'L', closed: false }], items: [], needsYou: [], todo: [] }],
      idle: [], machines: [], servers: [], complete: true, generatedAt: NOW };
    const sup = { id: 'sv1', kind: 'decision', sessionId: 'dispatcher', supervisor: true, project: null };
    const out = H.buildHome({ efforts, cards: [sup], projects: [], sessionProjects: { L: 'other' } });
    expect(out.projects.map((p) => [p.id, p.cards.map((c) => c.id), p.missions.length])).toEqual([['other', ['sv1'], 1]]);
    expect(out.order).toEqual(['sv1']);
  });

  test('missionProjectOf: a tie goes to the lead project even when the lead has closed', () => {
    // Live: one session in widgets, one in gadgets; the closed lead was in gadgets. Without the lead rule the first met wins (widgets).
    const effort = { id: 'L', sessions: [{ id: 'L', closed: true }, { id: 'k1', closed: false }, { id: 'k2', closed: false }] };
    expect(H.missionProjectOf(effort, { L: 'gadgets', k1: 'widgets', k2: 'gadgets' })).toBe('gadgets');
    // No tie: the majority wins over the lead's.
    const three = { id: 'L', sessions: [{ id: 'L', closed: false }, { id: 'a', closed: false }, { id: 'b', closed: false }] };
    expect(H.missionProjectOf(three, { L: 'gadgets', a: 'widgets', b: 'widgets' })).toBe('widgets');
    // Only 'other': other.
    expect(H.missionProjectOf(three, { L: 'other', a: 'other', b: 'other' })).toBe('other');
  });

  test('a card no running mission carries is on its project; one with no project is under Other', () => {
    const efforts = { efforts: [], idle: [], machines: [], servers: [], complete: true, generatedAt: NOW };
    const out = H.buildHome({ efforts, projects: [{ id: 'widgets', name: 'Widgets' }],
      cards: [{ id: 'c1', kind: 'wait', sessionId: 's1', project: 'widgets' }, { id: 'c2', kind: 'possible-ask', sessionId: 's2', project: null }] });
    expect(out.projects.map((p) => [p.id, p.cards.map((c) => c.id)])).toEqual([['widgets', ['c1']], ['other', ['c2']]]);
    expect(out.order).toEqual(['c1']);
  });

  test('the work nobody runs is under its line\'s project', () => {
    const efforts = { efforts: [], machines: [], servers: [], complete: true, generatedAt: NOW,
      idle: [{ line: { id: 'l1', name: 'L1', project: 'gadgets', kind: 'config' }, items: [{ key: 'k', cls: 'stranded' }] },
        { line: null, items: [{ key: 'k2', cls: 'not-started' }] }] };
    const out = H.buildHome({ efforts, projects: [{ id: 'gadgets', name: 'Gadgets' }] });
    expect(out.projects.map((p) => [p.id, p.notRunning.length, p.running])).toEqual([['gadgets', 1, 0], ['other', 1, 0]]);
  });
});
