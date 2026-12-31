// @ts-check
// #1046 - the rules of waking a coordinating routine (lib/wake.js) and the POST that fires it (lib/wake-post.js).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wake = require('../lib/wake');
const post = require('../lib/wake-post');
const stateSince = require('../lib/state-since');
const tools = require('../lib/wt-mcp-tools');
const supervisor = require('../lib/supervisor');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// A Wednesday, 12:00 in Israel (10:00 UTC): nothing is quiet.
const T0 = Date.parse('2026-06-10T09:00:00Z');
const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`.slice(0, 36);

const CFG = wake.wakeConfig({ enabled: true, dryRun: false, projects: { proj: { trigger: 'trig_abc', tokenFile: 'proj' } } });

/** A session row as GET /api/sessions gives it. */
function row(n, extra = {}) {
  const { brief = {}, spawn, ...rest } = extra;
  return {
    id: id(n), name: `session ${n}`, cwd: 'C:/x/proj', status: 'idle', agent: 'claude', metrics: { model: 'model-x' },
    spawn: spawn || null, brief: { items: [], headline: null, wait: null, asks: [], ...brief }, ...rest,
  };
}
const item = (ref, state, stage = null) => ({ ref, key: `o/r${ref}`, state, stage, title: 'a thing' });

/** One scan over [rows] on the machine "one", as eventsOf reads it. */
function scanOf(rows, { verdicts = {}, cases = [], stuck = [], tasked = {}, ok = true, extraServers = [] } = {}) {
  const servers = [{ name: 'one', ok, sessions: ok ? rows : [] }, ...extraServers];
  const graph = supervisor.buildGraph(servers, T0);
  return wake.eventsOf({ servers, graph, verdicts, cases, stuck, tasked, projectOf: () => 'proj' });
}

/** Steps [state] through [times] minutes after T0 with the same rows; the sends of each. */
function run(state, rows, minute, opts = {}, stepOpts = {}) {
  return wake.step(state, { scan: scanOf(rows, opts), cfg: stepOpts.cfg || CFG, now: stepOpts.now ?? T0 + minute * MIN, quiet: stepOpts.quiet, over: stepOpts.over });
}

/** A state that has already watched (empty) rows once, so what comes next is news. */
const watching = () => run(wake.emptyState(), [], -1).state;

test.describe('what wakes', () => {
  test('a delivered item of a top-level session, once, after the group window', () => {
    const rows = [row(1, { brief: { items: [item('#5', 'committed')], headline: 'landed it' } })];
    let r = run(watching(), rows, 0);
    expect(r.sends).toHaveLength(0);
    r = run(r.state, rows, 9);
    expect(r.sends).toHaveLength(0);
    r = run(r.state, rows, 10);
    expect(r.sends).toHaveLength(1);
    expect(r.sends[0].text).toContain('RESULT: o/r#5 "a thing" committed');
    expect(r.sends[0].text).toContain('landed it');
    expect(r.sends[0].text).toContain('on one, model-x');
    r = run(wake.settle(r.state, r.sends[0], 'sent', T0), rows, 30);
    expect(r.sends).toHaveLength(0);
  });

  test('a later stage of the same item is news; the same stage from a successor session is not', () => {
    let r = run(watching(), [row(1, { brief: { items: [item('#5', 'in-progress', 'pr-open')] } })], 0);
    r = run(r.state, [row(1, { brief: { items: [item('#5', 'in-progress', 'pr-open')] } })], 10);
    expect(r.sends[0].text).toContain('has a pull request open');
    r = run(r.state, [row(2, { brief: { items: [item('#5', 'in-progress', 'pr-open')] } })], 40);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
    r = run(r.state, [row(2, { brief: { items: [item('#5', 'done', 'merged')] } })], 41);
    r = run(r.state, [row(2, { brief: { items: [item('#5', 'done', 'merged')] } })], 52);
    expect(r.sends[0].text).toContain('merged');
  });

  test('what was already there when watching began is history, a question still open is not', () => {
    const rows = [row(1, { brief: { items: [item('#5', 'done')], asks: [{ question: 'Which one?', at: T0 - HOUR }] } })];
    let r = run(wake.emptyState(), rows, 0);
    r = run(r.state, rows, 10);
    expect(r.sends[0].events.map((e) => e.cls)).toEqual(['c']);
  });

  test('a machine first heard from later brings no old results', () => {
    const state = watching(); // machine "one" only
    const other = { name: 'two', ok: true, sessions: [row(3, { brief: { items: [item('#9', 'done')] } })] };
    const r = run(state, [], 0, { extraServers: [other] });
    expect(Object.keys(r.state.pending)).toHaveLength(0);
  });

  test('a long gap in watching starts from history again', () => {
    const rows = [row(1, { brief: { items: [item('#5', 'done')] } })];
    const r = run(watching(), rows, 0, {}, { now: T0 + wake.HOLD_MAX_MS + HOUR });
    expect(Object.keys(r.state.pending)).toHaveLength(0);
  });

  test('a plain idle turn and a wait on a build or a child are not news', () => {
    const rows = [
      row(1, { brief: { wait: { on: 'done', what: 'answered', at: T0 }, items: [item('#5', 'in-progress')] } }),
      row(2, { brief: { wait: { on: 'self', what: 'CI', at: T0, checkBy: 60 } } }),
    ];
    const r = run(watching(), rows, 0);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
  });

  test('"done" is a result only for a session that was given its task by a request', () => {
    const rows = [row(1, { brief: { wait: { on: 'done', what: 'report written', at: T0 } } })];
    let r = run(watching(), rows, 0, { tasked: { [id(1)]: { card: 'c1', at: T0 } } });
    expect(Object.values(r.state.pending).map((e) => e.what)).toEqual(['finished the task it was given: report written']);
    r = run(watching(), rows, 0);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
  });

  test('a child with a live parent reports no result and no stuck, but its question for the owner goes', () => {
    const lead = row(1);
    const child = row(2, {
      spawn: { parentId: id(1) },
      brief: { items: [item('#5', 'done')], asks: [{ question: 'Buy it?', at: T0 }] },
    });
    const r = run(watching(), [lead, child], 0, { cases: [{ rule: 'R6', id: id(2), turnAt: T0 }] });
    expect(Object.values(r.state.pending).map((e) => e.cls)).toEqual(['c']);
  });

  test('lead gone: the orphan with open work is stuck, and its results are its own now', () => {
    const child = row(2, { spawn: { parentId: id(1) }, brief: { items: [item('#5', 'in-progress')] } });
    const verdicts = { [id(2)]: { state: 'orphan', parentId: id(1) } };
    const r = run(watching(), [child], 0, { verdicts });
    expect(Object.values(r.state.pending).map((e) => e.what)).toEqual(['its lead session is gone and its work is open']);
  });

  test('service sessions, probes and the supervisor never wake', () => {
    const rows = [
      row(1, { service: 'duet-bridge', brief: { asks: [{ question: 'q?' }] } }),
      row(2, { spawn: { probe: true }, brief: { asks: [{ question: 'q?' }] } }),
      row(3, { role: 'supervisor', brief: { asks: [{ question: 'q?' }] } }),
    ];
    expect(scanOf(rows).events).toHaveLength(0);
  });

  test('the case rules: past its check time, hung, dead agent', () => {
    const rows = [row(1, { brief: { wait: { on: 'external', what: 'a reply', at: T0 + 5, since: T0 } } }), row(2, { status: 'working' }), row(3)];
    const cases = [{ rule: 'R3', id: id(1) }, { rule: 'R6', id: id(2), turnAt: T0 }, { rule: 'R7', id: id(3), seenAt: T0 }];
    const keys = scanOf(rows, { cases }).events.map((e) => e.key);
    expect(keys).toEqual([`b|${id(1)}|late|${T0}`, `b|${id(2)}|hung|${T0}`, `b|${id(3)}|dead|${T0}`]);
    // The same check-in answer twice is not one of the task's stuck shapes.
    expect(scanOf(rows, { cases: [{ rule: 'R3', id: id(1), sameAnswer: true }] }).events).toHaveLength(0);
  });

  test('the same stuck session is told once while it does nothing, and again after it has', () => {
    const at = (turnAt) => [row(1, { status: 'working', brief: { turnAt } })];
    const hung = (turnAt) => ({ cases: [{ rule: 'R6', id: id(1), turnAt }] });
    let r = run(watching(), at(T0), 0, hung(T0));
    r = run(r.state, at(T0), 10, hung(T0));
    expect(r.sends).toHaveLength(1);
    // Another reason, no work in between: the same state.
    r = run(r.state, at(T0), 20, { cases: [{ rule: 'R7', id: id(1), seenAt: T0 }] });
    expect(Object.keys(r.state.pending)).toHaveLength(0);
    r = run(r.state, at(T0 + HOUR), 70, hung(T0 + HOUR));
    expect(Object.keys(r.state.pending)).toHaveLength(1);
  });

  test('a stuck-watch line is held until sent, and dropped when the session acts again', () => {
    const rows = [row(1, { brief: { turnAt: T0 - 4 * HOUR, items: [item('#5', 'in-progress')] } })];
    const stuck = [{ event: 'stuck', id: id(1), since: T0 - 4 * HOUR, silentMs: 4 * HOUR }];
    let r = run(watching(), rows, 0, { stuck });
    r = run(r.state, rows, 1);
    expect(Object.values(r.state.pending).map((e) => e.what)).toEqual(['quiet for 4 h with unfinished work']);
    r = run(r.state, [row(1, { brief: { turnAt: T0 + MIN } })], 2);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
  });
});

test.describe('once only', () => {
  const bare = (state) => ({ ref: '#5', key: '#5', state, stage: null, title: 'a thing' }); // the origin not yet known
  const one = (items, extra = {}) => [row(1, { brief: { items }, ...extra })];
  /** Sends [rows] once: watched from minute [from], sent ten minutes later. */
  const sent = (state, rows, from) => {
    const r = run(run(state, rows, from).state, rows, from + 10);
    expect(r.sends).toHaveLength(1);
    return wake.settle(r.state, r.sends[0], 'sent', T0 + (from + 10) * MIN);
  };

  test('a result told before the origin was known is not told again once it is', () => {
    const state = sent(watching(), one([bare('done')]), 0);
    const r = run(state, one([item('#5', 'done')]), 30);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
    // Nor when another session, in another folder, names it in full.
    const other = run(r.state, [row(2, { cwd: 'C:/x/elsewhere', brief: { items: [{ ...item('#5', 'done'), ref: 'o/r#5' }] } })], 31);
    expect(Object.keys(other.state.pending)).toHaveLength(0);
  });

  test('one item reported two ways while it waits is one line', () => {
    let r = run(watching(), [row(1, { brief: { items: [item('#5', 'done')] } })], 0);
    r = run(r.state, [
      row(1, { brief: { items: [item('#5', 'done')] } }),
      row(2, { cwd: 'C:/x/elsewhere', brief: { items: [{ ...item('#5', 'done'), ref: 'o/r#5' }] } }),
    ], 1);
    expect(Object.keys(r.state.pending)).toHaveLength(1);
  });

  test('the same bare number in two repositories is two results', () => {
    const rows = [row(1, { brief: { items: [bare('done')] } }), row(2, { cwd: 'C:/x/elsewhere', brief: { items: [bare('done')] } })];
    expect(Object.keys(run(watching(), rows, 0).state.pending)).toHaveLength(2);
  });

  test('a saved state read back sends nothing again', () => {
    const rows = [row(1, { brief: { items: [item('#5', 'done')], asks: [{ question: 'Buy it?', at: T0 - HOUR }] } })];
    const state = sent(watching(), rows, 0);
    let r = run(wake.readState(JSON.parse(JSON.stringify(state))), rows, 30);
    r = run(r.state, rows, 45);
    expect(r.sends).toHaveLength(0);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
  });

  test('a question asked again by the successor session is the same question; a day after it went it is new', () => {
    const q = (n) => [row(n, { brief: { asks: [{ question: 'Buy it?', at: T0 - HOUR }] } })];
    let state = sent(watching(), q(1), 0);
    let r = run(state, q(2), 30);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
    r = run(r.state, [row(2)], 60);
    r = run(r.state, q(2), 12 * 60);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
    r = run(r.state, [row(2)], 13 * 60);
    r = run(r.state, [row(2)], 38 * 60); // a day after it was last asked
    r = run(r.state, q(2), 40 * 60);
    expect(Object.keys(r.state.pending)).toHaveLength(1);
  });

  test('which sessions were given a task: an answer passed on is none', () => {
    const saved = {};
    const cards = {
      c1: { id: 'c1', cls: 'message', decision: 'approve', sessionId: id(1), decidedAt: T0 },
      c2: { id: 'c2', cls: 'message', decision: 'approve', sessionId: id(3), decidedAt: T0, answer: true },
    };
    const tasked = wake.taskedFrom(saved, cards, T0);
    expect(tasked).toEqual({ [id(1)]: { card: 'c1', at: T0 } });
    // Remembered when the dispatcher has dropped the card, for a month.
    expect(wake.taskedFrom(saved, {}, T0 + HOUR)).toEqual({ [id(1)]: { card: 'c1', at: T0 } });
    expect(wake.taskedFrom(saved, {}, T0 + 31 * 24 * HOUR)).toEqual({});
  });

  test('a request is one result: sent once, the successor adds none, an earlier "done" is not its answer', () => {
    const tasked = { [id(1)]: { card: 'c1', at: T0 } };
    const done = (n, at, extra = {}) => row(n, { brief: { wait: { on: 'done', what: 'report written', at, since: at } }, ...extra });
    expect(Object.keys(run(watching(), [done(1, T0 - HOUR)], 0, { tasked }).state.pending)).toHaveLength(0);
    let r = run(watching(), [done(1, T0 + MIN)], 2, { tasked });
    r = run(r.state, [done(1, T0 + MIN)], 12, { tasked });
    expect(r.sends[0].events.map((e) => e.key)).toEqual(['a|task|c1']);
    // It goes on in a successor, which says done in other words and later.
    r = run(r.state, [done(2, T0 + HOUR, { spawn: { replaces: [id(1)] } })], 70, { tasked });
    expect(Object.keys(r.state.pending)).toHaveLength(0);
    // The successor alone finishes a task given to its predecessor.
    r = run(watching(), [done(2, T0 + HOUR, { spawn: { replaces: [id(1)] } })], 70, { tasked });
    expect(Object.values(r.state.pending).map((e) => e.key)).toEqual(['a|task|c1']);
  });

  test('a project taken out and put back starts from history', () => {
    const rows = [row(1, { brief: { items: [item('#5', 'done')] } })];
    const without = wake.step(watching(), { scan: scanOf([]), cfg: { ...CFG, projects: [] }, now: T0 });
    expect(Object.keys(run(without.state, rows, 1).state.pending)).toHaveLength(0);
  });

  test('a fresh question does not ride along with a fire that is due', () => {
    const rows = (withQ) => [row(1, { brief: { items: [item('#5', 'done')] } }),
      row(2, { brief: { asks: withQ ? [{ question: 'Buy it?', at: T0 + 9 * MIN }] : [] } })];
    let r = run(watching(), rows(false), 0);
    r = run(r.state, rows(true), 10);
    expect(r.sends[0].events.map((e) => e.cls)).toEqual(['a']);
  });

  test("a peer's row that is not what it says throws nothing", () => {
    const odd = { toString: 1 };
    const rows = [{
      id: id(1), name: odd, cwd: odd, status: odd, waitingFor: odd, metrics: { model: odd }, spawn: { replaces: [odd] }, reason: { kind: odd },
      brief: {
        headline: odd, did: { text: odd }, asks: [{ question: odd }, null, { question: 'q?', at: odd }],
        items: [null, { ref: odd }, { ref: '#5', key: odd, state: 'done', stage: odd, title: odd, note: odd }],
        wait: { on: 'you', what: odd, since: odd, at: odd, decision: { question: odd } },
      },
    }];
    const scan = scanOf(rows, { stuck: [{ event: 'stuck', id: id(1), since: T0, silentMs: HOUR }] });
    expect(() => wake.messageFor('proj', scan.events)).not.toThrow();
    expect(scan.events.length).toBeGreaterThan(0);
  });
});

test.describe('questions', () => {
  const asking = (at) => [row(1, { reason: { kind: 'you', source: 'reported' }, brief: { wait: { on: 'you', what: 'pick one', at, since: at } } })];

  test('answered within five minutes: never sent', () => {
    let r = run(watching(), asking(T0), 0);
    r = run(r.state, [row(1)], 4);
    r = run(r.state, [row(1)], 30);
    expect(r.sends).toHaveLength(0);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
  });

  test('once per question, however often it is reported again', () => {
    let r = run(watching(), asking(T0), 0);
    r = run(r.state, asking(T0), 10);
    expect(r.sends).toHaveLength(1);
    r = run(r.state, asking(T0), 60);
    r = run(r.state, asking(T0), 80);
    expect(r.sends).toHaveLength(0);
  });

  test('a standing question and the wait that asks it are one', () => {
    const rows = [row(1, { reason: { kind: 'you', source: 'reported' }, brief: { asks: [{ question: 'Buy it?', at: T0 }], wait: { on: 'you', what: 'Buy it?', at: T0 } } })];
    expect(scanOf(rows).events).toHaveLength(1);
  });

  test('a permission prompt wakes again only when it is a new one', () => {
    const up = [row(1, { status: 'waiting', waitingFor: 'permission' })];
    let r = run(watching(), up, 0);
    r = run(r.state, up, 10);
    expect(r.sends[0].text).toContain('permission prompt');
    r = run(r.state, up, 40);
    expect(Object.keys(r.state.pending)).toHaveLength(0);
    r = run(r.state, [row(1)], 41);
    r = run(r.state, up, 42);
    expect(Object.keys(r.state.pending)).toHaveLength(1);
  });

  test('a machine that does not answer keeps its question pending', () => {
    let r = run(watching(), asking(T0), 0);
    r = run(r.state, asking(T0), 1, { ok: false });
    expect(Object.keys(r.state.pending)).toHaveLength(1);
  });
});

test.describe('group, cap, quiet hours, usage', () => {
  const done = (n, ref) => row(n, { brief: { items: [item(ref, 'done')] } });

  test('everything of the window goes in one fire', () => {
    let r = run(watching(), [done(1, '#1')], 0);
    r = run(r.state, [done(1, '#1'), done(2, '#2')], 6);
    r = run(r.state, [done(1, '#1'), done(2, '#2')], 10);
    expect(r.sends).toHaveLength(1);
    expect(r.sends[0].events).toHaveLength(2);
    expect(r.sends[0].text).toContain('2 session(s)');
  });

  test('at most perDay fires a day; the rest goes the next day', () => {
    const cfg = { ...CFG, perDay: 2 };
    let state = watching();
    let sent = 0;
    const rows = [];
    for (let i = 1; i <= 4; i++) {
      rows.push(done(i, `#${i}`));
      let r = run(state, rows, i * 20, {}, { cfg });
      r = run(r.state, rows, i * 20 + 10, {}, { cfg });
      sent += r.sends.length;
      state = r.state;
    }
    expect(sent).toBe(2);
    expect(Object.keys(state.pending)).toHaveLength(2);
    const next = run(state, rows, 0, {}, { cfg, now: T0 + 24 * HOUR });
    expect(next.sends[0].events).toHaveLength(2);
  });

  test('quiet hours: nights and Friday 14:00 to Saturday 20:00, Israel time', () => {
    const quiet = (iso) => wake.quietForWake(Date.parse(iso));
    expect(quiet('2026-06-10T18:59:00Z')).toBe(false); // Wed 21:59
    expect(quiet('2026-06-10T19:00:00Z')).toBe(true); //  Wed 22:00
    expect(quiet('2026-06-11T04:59:00Z')).toBe(true); //  Thu 07:59
    expect(quiet('2026-06-11T05:00:00Z')).toBe(false);
    expect(quiet('2026-06-12T10:59:00Z')).toBe(false); // Fri 13:59
    expect(quiet('2026-06-12T11:00:00Z')).toBe(true); //  Fri 14:00
    expect(quiet('2026-06-13T16:59:00Z')).toBe(true); //  Sat 19:59
    expect(quiet('2026-06-13T17:00:00Z')).toBe(false); // Sat 20:00
  });

  test('held through quiet hours, sent at the first allowed time', () => {
    const rows = [done(1, '#1')];
    let r = run(watching(), rows, 0, {}, { quiet: true });
    r = run(r.state, rows, 600, {}, { quiet: true });
    expect(r.sends).toHaveLength(0);
    r = run(r.state, rows, 601);
    expect(r.sends).toHaveLength(1);
  });

  test('past the share of the week only questions go; the rest waits', () => {
    const rows = [done(1, '#1'), row(2, { brief: { asks: [{ question: 'q?', at: T0 }] } })];
    let r = run(watching(), rows, 0, {}, { over: true });
    r = run(r.state, rows, 10, {}, { over: true });
    expect(r.sends[0].events.map((e) => e.cls)).toEqual(['c']);
    expect(Object.values(r.state.pending).map((e) => e.cls)).toEqual(['a']);
  });

  test('the week figure: one account by name, a window not yet over', () => {
    const accounts = [{ account: 'me@one.example', used: 85, reset: T0 + HOUR }, { account: 'me@two.example', used: 10, reset: T0 + HOUR }];
    expect(wake.weekUsed(accounts, 'two.example', T0)).toBe(10);
    expect(wake.weekUsed(accounts, 'me@', T0)).toBeNull(); // two match: no guess
    expect(wake.weekUsed(accounts, 'one.example', T0 + 2 * HOUR)).toBeNull(); // that week is over
    expect(wake.weekUsed(accounts, null, T0)).toBeNull();
  });
});

test.describe('failure', () => {
  test('a send that surely failed is kept and tried after a pause, not at once', () => {
    const rows = [row(1, { brief: { items: [item('#1', 'done')] } })];
    let r = run(watching(), rows, 0);
    r = run(r.state, rows, 10);
    let state = wake.settle(r.state, r.sends[0], 'failed', T0 + 10 * MIN);
    expect(state.projects.proj.fires).toHaveLength(0);
    expect(run(state, rows, 25).sends).toHaveLength(0);
    r = run(state, rows, 41);
    expect(r.sends).toHaveLength(1);
    state = wake.settle(r.state, r.sends[0], 'failed', T0 + 41 * MIN);
    expect(state.projects.proj.retryAt).toBe(T0 + 101 * MIN);
  });

  test('an unknown outcome is never sent again', () => {
    const rows = [row(1, { brief: { items: [item('#1', 'done')] } })];
    let r = run(watching(), rows, 0);
    r = run(r.state, rows, 10);
    const state = wake.settle(r.state, r.sends[0], 'unknown', T0 + 10 * MIN);
    expect(run(state, rows, 600).sends).toHaveLength(0);
    expect(state.projects.proj.fires).toHaveLength(1);
  });

  const answers = (...list) => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, opts });
      const a = list[Math.min(calls.length - 1, list.length - 1)];
      if (a instanceof Error) throw a;
      return { status: a.status, json: async () => a.body || {}, headers: { get: (k) => (a.headers || {})[k] || null } };
    };
    return { calls, fetchImpl };
  };
  const tokens = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-'));
    fs.writeFileSync(path.join(dir, 'proj'), 'secret-token-value\n');
    return dir;
  };
  const fire = (fetchImpl, dir = tokens()) => post.fire(CFG.projects[0], 'hello', { fetchImpl, dir, env: {}, sleep: async () => {} });

  test('the request the routine documents, and the token only in its header', async () => {
    const a = answers({ status: 200, body: { claude_code_session_id: 'sess_1' } });
    const res = await fire(a.fetchImpl);
    expect(res).toMatchObject({ outcome: 'sent', tries: 1, session: 'sess_1' });
    expect(a.calls[0].url).toBe('https://api.anthropic.com/v1/claude_code/routines/trig_abc/fire');
    expect(a.calls[0].opts.headers).toMatchObject({ Authorization: 'Bearer secret-token-value', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01' });
    expect(JSON.parse(a.calls[0].opts.body)).toEqual({ text: 'hello' });
    expect(JSON.stringify(res)).not.toContain('secret-token-value');
  });

  test('a refusal that started nothing is tried twice more', async () => {
    const a = answers({ status: 503, body: { error: { type: 'overloaded_error' } } });
    expect(await fire(a.fetchImpl)).toMatchObject({ outcome: 'failed', tries: 3, why: 'HTTP 503 overloaded_error' });
  });

  test('a refused connection is tried again, a timeout or a gateway timeout is not', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    expect(await fire(answers(refused).fetchImpl)).toMatchObject({ outcome: 'failed', tries: 3 });
    const late = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    expect(await fire(answers(late).fetchImpl)).toMatchObject({ outcome: 'unknown', tries: 1 });
    expect(await fire(answers({ status: 504 }).fetchImpl)).toMatchObject({ outcome: 'unknown', tries: 1 });
    // Only "not now" is surely nothing: any other 5xx may have started a run.
    for (const status of [500, 520, 524]) expect(await fire(answers({ status }).fetchImpl), String(status)).toMatchObject({ outcome: 'unknown', tries: 1 });
    expect(await fire(answers({ status: 529 }).fetchImpl)).toMatchObject({ outcome: 'failed', tries: 3 });
    // A real timeout is a DOMException, whose code is a number.
    expect(await fire(answers(new DOMException('timed out', 'TimeoutError')).fetchImpl)).toMatchObject({ outcome: 'unknown', why: 'TimeoutError' });
  });

  test('a bad token or a paused routine is not retried; a long Retry-After is not waited for', async () => {
    expect(await fire(answers({ status: 401 }).fetchImpl)).toMatchObject({ outcome: 'failed', tries: 1 });
    expect(await fire(answers({ status: 429, headers: { 'retry-after': '3600' } }).fetchImpl)).toMatchObject({ outcome: 'failed', tries: 1 });
  });

  test('a stored token is read back, and a name that leaves the folder is refused', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wake-')), 'tokens');
    post.storeToken('proj', ' abc123\n', { dir });
    expect(post.readToken('proj', { dir })).toBe('abc123');
    expect(() => post.storeToken('../x', 'abc', { dir })).toThrow();
    expect(() => post.storeToken('proj', 'two words', { dir })).toThrow();
    expect(post.readToken('../x', { dir })).toBeNull();
  });

  test('no token file: nothing is posted', async () => {
    const a = answers({ status: 200 });
    expect(await fire(a.fetchImpl, fs.mkdtempSync(path.join(os.tmpdir(), 'wake-')))).toMatchObject({ outcome: 'failed', why: 'no token file', tries: 0 });
    expect(a.calls).toHaveLength(0);
  });
});

test.describe('config and text', () => {
  test('off and dry by default; a live project needs both a trigger and a token file', () => {
    expect(wake.wakeConfig(undefined)).toMatchObject({ enabled: false, projects: [] });
    expect(wake.wakeConfig({ enabled: true, projects: { p: {} } }).projects[0]).toMatchObject({ key: 'p', dryRun: true });
    const live = wake.wakeConfig({ enabled: true, dryRun: false, projects: { p: { trigger: 'trig_1' }, q: { trigger: 'trig_1', tokenFile: '../x' } } });
    expect(live.projects).toHaveLength(0);
    expect(live.errors).toHaveLength(2);
  });

  test('a folder key wins over the project id', () => {
    const cfg = wake.wakeConfig({ projects: { 'C:\\dev\\proj': {}, web: {} } });
    const known = [{ id: 'web', match: { repos: [], adoProjects: [], paths: ['C:/dev'] } }];
    expect(wake.projectFor({ cwd: 'c:/dev/proj/sub' }, cfg, known)).toBe('C:\\dev\\proj');
    expect(wake.projectFor({ cwd: 'C:/dev/other' }, cfg, known)).toBe('web');
    expect(wake.projectFor({ cwd: 'D:/elsewhere' }, cfg, known)).toBeNull();
  });

  test('credentials are removed, a commit hash stays', () => {
    const sha = 'a1b2c3d4e5'.repeat(4);
    const out = wake.scrub(`ghp_${'A1'.repeat(20)} Bearer abcdefgh12345678 password: hunter2 https://u:pw123456@h.example ${'Ab3'.repeat(18)} ${sha}`);
    expect(out).not.toMatch(/ghp_A|abcdefgh1|hunter2|pw123456|Ab3Ab3/);
    expect(out).toContain(sha);
    expect(out).toContain('https://u:[removed]@h.example');
  });

  test('a secret under a longer name, or quoted, is removed too', () => {
    const out = wake.scrub('ANTHROPIC_API_KEY=k1value MY_TOKEN=t2value ADO_PAT=p3value {"password": "x4 value"} client_secret: s5value');
    expect(out).not.toMatch(/k1value|t2value|p3value|x4 value|s5value/);
    // JSON inside a JSON string.
    expect(wake.scrub('{\\"password\\": \\"hunter2\\"}')).not.toContain('hunter2');
    expect(wake.scrub('compat: full, path: C/x, max_tokens: 4096')).toBe('compat: full, path: C/x, max_tokens: 4096');
  });

  test("a session's events that do not fit are counted", () => {
    const events = Array.from({ length: 9 }, (_, i) => ({ cls: 'a', sid: id(1), server: 'one', name: 'n', what: `item ${i}`, items: [] }));
    expect(wake.messageFor('proj', events)).toContain('+3 more');
  });

  test('always under 1500 characters, and no session is silently left out', () => {
    const events = [];
    for (let i = 1; i <= 40; i++) {
      events.push({ cls: 'a', sid: `${String(i).padStart(8, '0')}-x`, server: 'one', name: 'n'.repeat(80), model: 'm', status: 'idle', what: 'w'.repeat(300), headline: 'h'.repeat(200), tldr: 't'.repeat(400), items: [] });
    }
    const text = wake.messageFor('proj', events, { since: 123 });
    expect(text.length).toBeLessThan(wake.TEXT_LIMIT);
    expect(text).toContain('40 session(s)');
    expect(text).toMatch(/\+\d+ more: 0000/);
    expect(text).toContain('wt_sessions since=123');
  });
});

test.describe('wt_sessions since', () => {
  const r = (n, extra = {}) => ({ ...row(n), server: 'one', ...extra });

  test('only what changed since the cursor, and what is gone', () => {
    const s = stateSince.createStateSince();
    const both = new Set(['one', 'two']);
    const first = s.look([r(1), r(2), r(3, { server: 'two' })], both, 0, T0);
    expect(first.changed).toEqual([id(1), id(2), id(3)]);
    // Output, tokens and time are not state; a status is. Machine "two" does not answer.
    const next = s.look([r(1, { lastActivity: 9, metrics: { model: 'other' } }), r(2, { status: 'working' })], new Set(['one']), Number(first.cursor), T0 + MIN);
    expect(next).toEqual({ cursor: String(T0 + MIN), changed: [id(2)], gone: [] });
    const last = s.look([r(2, { status: 'working' })], both, Number(next.cursor), T0 + 2 * MIN);
    expect(last.changed).toEqual([]);
    expect(last.gone.map((g) => g.id)).toEqual([id(1), id(3)]);
    // A second reader, further back, still sees the change the first one already read.
    expect(s.look([r(2, { status: 'working' })], both, T0, T0 + 3 * MIN).changed).toEqual([id(2)]);
  });

  test('a cursor or an ISO time, nothing else', () => {
    expect(stateSince.parseSince('0')).toBe(0);
    expect(stateSince.parseSince('2026-06-10T09:00:00Z')).toBe(T0);
    expect(stateSince.parseSince('yesterday')).toBeNull();
    expect(stateSince.parseSince('2026-06-10')).toBeNull();
  });

  test('the tool lists the changed rows with the next cursor, and reads as before without since', () => {
    const data = { sessions: [r(1), r(2)], servers: [{ name: 'one', online: true }] };
    const plain = tools.formatSessions(data, null, {}, null, T0);
    expect(plain).toContain('2 session(s)');
    expect(plain).not.toContain('next since');
    const text = tools.formatSessions({ ...data, since: { cursor: '77', changed: [id(2)], gone: [{ id: id(9), server: 'one' }] } }, null, { since: '5' }, null, T0);
    expect(text).toContain('only what changed since 5; next since=77');
    expect(text).toContain('gone: 99999999 (one)');
    expect(text).toContain('1 session(s)');
    expect(() => tools.formatSessions(data, null, { since: '5' }, null, T0)).toThrow(/too old/);
  });
});
