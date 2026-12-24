// @ts-check
// #770 - service sessions (the Duet bridge): a long-lived agent session a keeper recreates and nobody attends.
// The pure rules, one per reader. lib/service-session.js owns "is this a service session"; each reader's
// gate is broken ALONE on an otherwise-ordinary row and the same row without the flag keeps today's answer.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const S = require('../lib/service-session');
const co = require('../lib/closeout');
const sup = require('../lib/supervisor');
const replacement = require('../lib/replacement');
const reaper = require('../lib/spawn-reaper');
const freeze = require('../lib/usage-freeze');
const mc = require('../lib/mc-subjects');
const mcNeeds = require('../lib/mc-needs');
const efforts = require('../lib/mc-efforts');
const mcHome = require('../lib/mc-home');
const projectsLib = require('../lib/projects');

const T0 = Date.parse('2026-12-20T10:00:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test.describe('#770 serviceOf / isService - the one owner', () => {
  test('a name is accepted; anything else is refused, never coerced', () => {
    expect(S.serviceOf('duet-bridge')).toEqual({ ok: true, service: 'duet-bridge' });
    expect(S.serviceOf('a')).toEqual({ ok: true, service: 'a' });
    expect(S.serviceOf('a'.repeat(40))).toMatchObject({ ok: true });
    for (const bad of [true, false, 1, 0, '', 'Duet', 'a b', 'a'.repeat(41), '9lives', '-x', 'a\nb', 'a\u0000b', 'duet_bridge', {}, [], ['duet']]) {
      expect(S.serviceOf(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
    // Absent is "not a service", not an error.
    expect(S.serviceOf(undefined)).toEqual({ ok: true, service: null });
    expect(S.serviceOf(null)).toEqual({ ok: true, service: null });
  });

  test('isService reads a row or node through the SAME rule: a peer\'s bad value is no service', () => {
    expect(S.isService({ service: 'duet-bridge' })).toBe(true);
    expect(S.serviceName({ service: 'duet-bridge' })).toBe('duet-bridge');
    for (const x of [null, undefined, {}, { service: null }, { service: true }, { service: 'Bad Name' }, { service: 1 }, 'duet-bridge']) {
      expect(S.isService(x), JSON.stringify(x)).toBe(false);
      expect(S.serviceName(x)).toBeNull();
    }
  });

  test('no worker-side reader: pty-worker.js, monitor.js and lib/ipc.js never load it (a worker change needs a cold restart)', () => {
    for (const f of ['pty-worker.js', 'monitor.js', 'lib/ipc.js']) {
      expect(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), f).not.toContain('service-session');
    }
  });
});

test.describe('#770 close-out: a service session is never asked, closed, marked ready or handed to the owner', () => {
  const done = (n, over = {}) => ({
    id: id(n), server: 'alpha', name: `s${n}`, status: 'idle', clients: 0, liveWork: 0, compacting: false, waitingFor: null,
    capped: false, role: null, by: 'agent', favorite: false, children: [], closeout: null,
    turnAt: T0 - 2 * MIN, stoppedAt: T0, reportAt: T0, wait: { on: 'done', what: 'finished', at: T0 }, ...over,
  });
  const CFG = co.closeoutConfig(null);
  const plan = (nodes, now) => co.closeoutPlan({ graph: { nodes, complete: true }, asks: {}, now, cfg: CFG });

  test('the node\'s FIELD decides (a peer\'s session is not in the local store)', () => {
    const now = T0 + CFG.askAfterMs;
    expect(plan([done(1)], now).ask).toHaveLength(1); // the same node without the flag is asked
    const p = plan([done(1, { service: 'duet-bridge' })], now);
    expect(p).toMatchObject({ ask: [], close: [], ready: [], needs: [] });
    expect(co.doneIdle(done(1))).toBe(true);
    expect(co.doneIdle(done(1, { service: 'duet-bridge' }))).toBe(false);
    // Not even once the close-out ended clean, nor when the owner's close-out answers are blocked.
    expect(plan([done(1, { service: 'duet-bridge', closeout: { askedAt: T0, state: 'clean', left: '', at: T0 + MIN } })], now + 5 * MIN))
      .toMatchObject({ close: [], ready: [], needs: [] });
    expect(plan([done(1, { service: 'duet-bridge', closeout: { askedAt: T0, state: 'blocked', left: 'x', at: T0 + MIN } })], now + 5 * MIN).needs).toEqual([]);
  });

  test('the gated close refuses first: a service session is never closed by the supervisor', () => {
    const ok = () => ({
      row: { status: 'idle', compacting: false, clients: 0 },
      brief: { reported: { wait: { on: 'done', what: 'x', at: T0 } }, closeout: { askedAt: T0, state: 'clean', left: '', at: T0 + MIN } },
      by: 'agent', viewers: 0, favorite: false, work: [], hold: false, handoff: null, closeoutAt: T0 + MIN, typing: false, children: 0,
    });
    expect(co.closeRefusal(ok())).toBeNull();
    expect(co.closeRefusal({ ...ok(), service: true })).toBe('service');
    expect(co.closeRefusal({ ...ok(), service: false })).toBeNull();
  });
});

test.describe('#770 the supervisor view: a service stays in live, never in Needs you or Ready to close', () => {
  const rowOf = (n, over = {}) => ({ id: id(n), name: `s${n}`, status: 'idle', agent: 'claude', clients: 0,
    brief: { wait: { on: 'you', what: 'pick one', at: T0 }, turnAt: T0 - MIN, stoppedAt: T0 }, ...over });
  const view = (rows, closeout = null) => sup.stateOf({
    graph: { at: T0, complete: true, servers: [], nodes: rows.map((r) => sup.nodeOf(r, 'alpha')) },
    verdicts: {}, journal: [], cfg: sup.supervisorConfig(null), now: T0 + MIN, closeout });

  test('nodeOf keeps the row\'s service name, re-validated: a peer\'s bad one is dropped', () => {
    expect(sup.nodeOf(rowOf(1, { service: 'duet-bridge' }), 'alpha').service).toBe('duet-bridge');
    expect(sup.nodeOf(rowOf(1), 'alpha').service).toBeNull();
    for (const bad of [true, 'Bad Name', 5]) expect(sup.nodeOf(rowOf(1, { service: bad }), 'alpha').service).toBeNull();
  });

  test('a service waiting on "you" with a draft and a close-out need is in live and services only', () => {
    const draft = { composerDraft: { since: T0 - MIN, release: 'send' } };
    const plain = view([rowOf(1, draft)], { ready: [], needs: [{ id: id(1), why: 'blocked', left: 'x', at: T0 }], why: {} });
    expect(plain.needsYou).toContain(id(1)); // (a wait AND a close-out need list it twice today: not this item's to change)
    expect(plain.services).toEqual([]);
    const v = view([rowOf(1, { ...draft, service: 'duet-bridge' })], { ready: [], needs: [{ id: id(1), why: 'blocked', left: 'x', at: T0 }], why: {} });
    expect(v.needsYou).toEqual([]);
    expect(v.readyToClose).toEqual([]);
    expect(v.live).toEqual([id(1)]);
    expect(v.services).toEqual([id(1)]);
    expect(v.sessions[0]).toMatchObject({ id: id(1), service: 'duet-bridge' });
  });

  test('a service reported done is not Ready to close, with or without a close-out plan', () => {
    const done = { brief: { wait: { on: 'done', what: 'x', at: T0 }, turnAt: T0 - MIN, stoppedAt: T0 } };
    expect(view([rowOf(1, done)]).readyToClose).toEqual([id(1)]);
    expect(view([rowOf(1, done)], { ready: [id(1)], needs: [], why: {} }).readyToClose).toEqual([id(1)]);
    expect(view([rowOf(1, { ...done, service: 'duet-bridge' })]).readyToClose).toEqual([]);
    expect(view([rowOf(1, { ...done, service: 'duet-bridge' })], { ready: [id(1)], needs: [], why: {} }).readyToClose).toEqual([]);
  });

  test('no graph yet: the view still has a services list', () => {
    expect(sup.stateOf({ graph: null, verdicts: null, journal: [], cfg: sup.supervisorConfig(null), now: T0 }).services).toEqual([]);
  });
});

test.describe('#770 replacement, reaper and freeze', () => {
  test('a service session is never replaced from a "dead" agent or a hand-off: no second bridge', () => {
    const dead = { agent: { state: 'gone', gone: { seenAt: T0 } } };
    expect(replacement.replaceMode(dead)).toEqual({ mode: 'dead' });
    expect(replacement.replaceMode({ ...dead, service: true })).toEqual({ why: 'service' });
    expect(replacement.replaceMode({ agent: { state: 'running' } })).toEqual({ mode: 'handoff' });
    expect(replacement.replaceMode({ agent: { state: 'running' }, service: true })).toEqual({ why: 'service' });
  });

  test('the idle reaper never closes a service session, however old and idle', () => {
    const cfg = reaper.reaperConfig(6);
    const meta = { by: 'agent', createdAt: T0 - 10 * HOUR, spawnedBy: null, lastViewedAt: null };
    const idle = { status: 'idle', compacting: false, lastActivity: T0 - 10 * HOUR, activeViewers: 0, favorite: false, waitsOnOwner: false, usageLimit: { waiting: false }, backgroundTasks: [] };
    expect(reaper.shouldClose(idle, meta, T0, cfg)).toMatchObject({ close: true });
    expect(reaper.shouldClose({ ...idle, service: 'duet-bridge' }, meta, T0, cfg)).toEqual({ close: false, why: 'service' });
  });

  test('the freeze notice is never typed into a service session, and is not listed to tell', () => {
    const agentRow = { id: id(1), agent: 'claude', status: 'idle', agentReady: true };
    const svc = { id: id(2), agent: 'claude', status: 'idle', agentReady: true, service: 'duet-bridge' };
    expect(freeze.tellBlock(agentRow)).toBeNull();
    expect(freeze.tellBlock(svc)).toBe('service');
    expect(freeze.tellBlock({ ...svc, status: 'working' })).toBe('service');
    const st = freeze.startState({ since: 'x' }, [agentRow, svc], T0);
    expect(Object.keys(st.sessions)).toEqual([id(1)]);
    expect(freeze.shouldTell({ toldAt: null, tries: 0 }, svc)).toBe(false);
  });
});

test.describe('#770 Mission Control: a service never counts as needing you', () => {
  const row = (over = {}) => ({ id: id(9), name: 'Duet bridge', status: 'waiting', server: 'alpha', serverUrl: null, cwd: 'C:\\dev\\bridge', waitingFor: null,
    lastActivity: T0 - 10 * MIN, reason: { kind: 'you', text: 'pick one', since: T0 - 5 * MIN, source: 'reported' },
    brief: { items: [], reportAt: T0 - 5 * MIN, turnAt: T0 - 6 * MIN, wait: { on: 'you', what: 'pick one', at: T0 - 5 * MIN } },
    spawn: { parentId: null, replaces: [], createdAt: T0 - 120 * MIN }, ...over });
  const nowOf = (rows) => {
    const nodes = mc.sessionNodes({ rows, closed: [], now: T0 });
    const view = mc.buildView({ nodes, metaByKey: {}, projects: [], now: T0, platform: 'win32' });
    return { nodes, now: mcNeeds.buildNow({ nodes, view, supervisor: null, agents: null, now: T0 }) };
  };

  test('the wait reads "you" for an ordinary session and nothing for the same one flagged a service', () => {
    expect(mc.sessionWaitOn(nodes(row())[0], null)).toBe('you');
    expect(mc.sessionWaitOn(nodes(row({ service: 'duet-bridge' }))[0], null)).toBeNull();
    // Its other waits read as before: working is its own, done is done.
    expect(mc.sessionWaitOn(nodes(row({ service: 'duet-bridge', status: 'working', reason: { kind: 'working' } }))[0], null)).toBe('self');
    expect(mc.sessionWaitOn(nodes(row({ service: 'duet-bridge' }))[0], { state: 'done' })).toBe('done');
    function nodes(r) { return mc.sessionNodes({ rows: [r], closed: [], now: T0 }); }
  });

  test('no Now card for a service that waits on "you"; the ordinary session gets one', () => {
    expect(nowOf([row()]).now.answerNow.map((c) => c.kind)).toEqual(['wait']);
    expect(nowOf([row({ service: 'duet-bridge' })]).now.answerNow).toEqual([]);
  });
});

test.describe('#770 the supervisor\'s own typing: R2 (a lead that is gone) never reaches a service session', () => {
  const orphan = (over = {}) => ({ id: id(1), server: 'alpha', name: 's1', wait: { on: 'external', what: 'x', at: T0 - HOUR }, ...over });
  const plan = (node) => sup.planActions({ graph: { nodes: [node] }, verdicts: { [id(1)]: { state: 'orphan', parentId: id(9) } },
    resolutions: {}, done: new Set(), acts: {}, now: T0, cfg: sup.supervisorConfig(null) });

  test('an ordinary orphan is told its lead is gone; the same one flagged a service is not', () => {
    expect(plan(orphan()).map((a) => a.rule)).toEqual(['R2']);
    expect(plan(orphan({ service: 'duet-bridge' }))).toEqual([]);
  });

  test('R1 (its own reported wait came true) still wakes a service: only the lead-gone tell is gated', () => {
    const node = orphan({ service: 'duet-bridge', wait: { on: 'external', what: 'the timer', at: T0 - HOUR, target: { kind: 'time', until: new Date(T0).toISOString() } } });
    const woken = sup.planActions({ graph: { nodes: [node] }, verdicts: {}, resolutions: { [id(1)]: { state: 'resolved', fact: 'the time has passed' } },
      done: new Set(), acts: {}, now: T0, cfg: sup.supervisorConfig(null) });
    expect(woken.map((a) => a.rule)).toEqual(['R1']);
  });
});

test.describe('#770 Mission Control\'s effort and home views: a service never shows a "you" pill', () => {
  const rows = (over = {}) => [{ id: id(9), name: 'Duet bridge', status: 'waiting', server: 'alpha', serverUrl: null, cwd: 'C:\\dev\\widgets', waitingFor: null,
    lastActivity: T0 - 10 * MIN, reason: { kind: 'you', text: 'pick one', since: T0 - 5 * MIN, source: 'reported' },
    brief: { items: [{ ref: 'acme/widgets#1', title: '', state: 'in-progress', note: '', stage: null, source: 'agent', url: null, key: 'acme/widgets#1' }],
      headline: null, reportAt: T0 - 5 * MIN, turnAt: T0 - 6 * MIN, wait: { on: 'you', what: 'pick one', at: T0 - 5 * MIN } },
    spawn: { parentId: null, replaces: [], createdAt: T0 - 120 * MIN }, ...over }];
  const homeOf = (r, items = true) => {
    const projects = projectsLib.validateProjects([{ id: 'widgets', name: 'Widgets', match: { paths: ['C:\\dev\\widgets'] } }]).projects;
    if (!items) r[0].brief.items = [];
    const nodes = mc.sessionNodes({ rows: r, closed: [], now: T0 });
    const view = mc.buildView({ nodes, metaByKey: {}, projects, now: T0, platform: 'win32' });
    const now = mcNeeds.buildNow({ nodes, view, now: T0 });
    const ev = efforts.buildEfforts({ nodes, subjects: view.subjects, cards: now.answerNow, actions: now.actions, servers: [{ name: 'alpha', ok: true }], now: T0 });
    const projectsOut = projectsLib.projectsView({ projects, sessions: [], subjects: view.subjects, waits: view.waits }, { platform: 'win32' });
    return mcHome.buildHome({ efforts: ev, cards: now.answerNow, actions: now.actions, projects: projectsOut, sessionProjects: view.sessionProjects });
  };

  test('a live item held by a service: the Now row is not "you", the same ordinary session is', () => {
    expect(homeOf(rows()).now.rows.map((r) => r.pill)).toEqual(['you']);
    const svc = homeOf(rows({ service: 'duet-bridge' }));
    expect(svc.now.rows.map((r) => r.pill)).not.toContain('you');
    expect(svc.now.rows).toHaveLength(1);
  });

  test('a mission whose lead is a service and that holds no live item: its row is not "you" either', () => {
    expect(homeOf(rows(), false).now.rows.map((r) => r.pill)).toEqual(['you']);
    const svc = homeOf(rows({ service: 'duet-bridge' }), false);
    expect(svc.now.rows).toHaveLength(1);
    expect(svc.now.rows.map((r) => r.pill)).not.toContain('you');
  });
});
