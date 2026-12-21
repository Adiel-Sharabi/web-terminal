// @ts-check
// #774 - lib/duet-bridge-keeper.js, the pure machine, with a fake clock and fake observations (edge cases 1-23 of
// handoffs/brief-763-G2-keeper.md). The I/O half is tests/duet-bridge-keeper-cli.spec.js.
const { test, expect } = require('@playwright/test');
const K = require('../lib/duet-bridge-keeper');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 21, 8, 0, 0);
const DEAD = { claude: 'dead' };
const BASE = { server: 'up', claude: 'alive', row: null, stopped: false, frozen: false, standby: false, hasLastSession: true };
/** A simulated keeper: `poll(obs)` advances the clock by [dt] and runs one step; every action is recorded with its time. */
const utcDay = (now) => new Date(now).toISOString().slice(0, 10); // the day key of the sims: never the machine's zone
function sim({ dayOf = utcDay, start = T0 } = {}) {
  let t = start;
  let state = K.initialState(t, dayOf(t));
  const acts = [];
  const o = {
    get state() { return state; },
    get now() { return t; },
    acts,
    pushes: () => acts.filter((a) => a.type === 'push'),
    restarts: () => acts.filter((a) => a.type === 'restart'),
    poll(obs = {}, dt = MIN) {
      t += dt;
      const r = K.step(state, { ...BASE, ...obs }, t, { localDay: dayOf });
      state = r.state;
      for (const a of r.actions) acts.push({ ...a, at: t });
      return r.actions;
    },
    result(res) { const r = K.noteResult(state, res, t); state = r.state; for (const a of r.actions) acts.push({ ...a, at: t }); },
    run(n, obs, dt) { for (let i = 0; i < n; i++) o.poll(obs, dt); },
    /** Poll until a `restart` action comes (at most [max] polls); the clock stops at that poll. */
    untilRestart(obs = DEAD, max = 60) { for (let i = 0; i < max; i++) if (o.poll(obs).some((a) => a.type === 'restart')) return; throw new Error('no restart within ' + max + ' polls'); },
  };
  return o;
}

test.describe('#774 keeper machine', () => {
  test('1. up and steady: 100 polls with an ALIVE claude do nothing', () => {
    const s = sim();
    for (let i = 0; i < 100; i++) expect(s.poll()).toHaveLength(0);
    expect(s.state.mode).toBe('up');
  });

  test('2. down debounce: no restart on the 1st and 2nd dead poll, one on the 3rd', () => {
    const s = sim();
    s.poll();
    expect(s.poll(DEAD)).toHaveLength(0);
    expect(s.poll(DEAD)).toHaveLength(0);
    const third = s.poll(DEAD);
    expect(third.map((a) => a.type)).toEqual(['restart']);
    expect(K.DOWN_CONFIRM_POLLS).toBe(3);
  });

  test('3. a recycled pid is not the bridge: start times compare within 1 ms (the 2^53 rounding), 2 ms is another process', () => {
    const file = { pid: 4242, sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', cwd: 'C:/x/bridge', procStart: JSON.parse('134421647248963999') };
    const ms = K.filetimeMs(file.procStart);
    expect(Math.round(ms)).toBe(1797691124896); // the pair measured on Home, 2026-12-21
    const verdict = (startMs) => K.claudeVerdict({ files: [file], procs: { 4242: { alive: true, known: true, startMs } }, lastSession: file.sessionId, cwd: 'C:/x/bridge', platform: 'win32' });
    expect(verdict(1797691124896)).toBe('alive');
    expect(verdict(1797691124897)).toBe('alive');
    expect(verdict(1797691124898)).toBe('dead');
    expect(verdict(1797691124894)).toBe('dead');
  });

  test('4. processStart that cannot tell: zero restarts for an hour, one "cannot tell" push', () => {
    const s = sim();
    s.run(61, { claude: 'unknown' });
    expect(s.restarts()).toHaveLength(0);
    expect(s.pushes().map((p) => p.reason)).toEqual(['cannot-tell']);
    expect(s.pushes()[0].at - T0).toBeGreaterThanOrEqual(HOUR);
    const v = K.claudeVerdict({ files: [{ pid: 7, sessionId: 'x', procStart: 1 }], procs: { 7: { alive: true, known: false } }, lastSession: 'x', platform: 'win32' });
    expect(v).toBe('unknown');
    expect(K.claudeVerdict({ files: [{ pid: 7, sessionId: 'x', procStart: 1 }], procs: { 7: { alive: true, known: true, startMs: 1 } }, lastSession: 'x', platform: 'linux' })).toBe('unknown');
  });

  test('5. a file of another sessionId never counts; with no last-session a file of the bridge cwd does', () => {
    const other = { pid: 11, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', cwd: 'C:/x/bridge', procStart: JSON.parse('134421647248963999') };
    const procs = { 11: { alive: true, known: true, startMs: Math.round(K.filetimeMs(other.procStart)) } };
    expect(K.claudeVerdict({ files: [other], procs, lastSession: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', cwd: 'C:/x/bridge', platform: 'win32' })).toBe('dead');
    expect(K.claudeVerdict({ files: [other], procs, lastSession: '', cwd: 'C:\\X\\bridge\\', platform: 'win32' })).toBe('alive');
    expect(K.claudeVerdict({ files: [other], procs, lastSession: '', cwd: 'C:/x/elsewhere', platform: 'win32' })).toBe('dead');
    expect(K.claudeVerdict({ files: [{ pid: 12, sessionId: 'z' }], procs: { 12: { alive: false } }, lastSession: 'z', platform: 'win32' })).toBe('dead');
  });

  test('6. backoff: 1, 2, 5, 15, 15 minutes, and attempt n never before its deadline', () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => K.backoffMs(n) / MIN)).toEqual([1, 2, 5, 15, 15, 15]);
    const s = sim();
    s.untilRestart();
    const first = s.restarts()[0].at;
    s.result('runner-error'); // the runner failed at `first`: one minute of backoff
    s.poll(DEAD, 30000);
    expect(s.restarts()).toHaveLength(1); // 30 s after the failure: inside the 1 min backoff
    s.poll(DEAD, 29999);
    expect(s.restarts()).toHaveLength(1); // 1 ms short of the deadline
    s.poll(DEAD, 1);
    expect(s.restarts()).toHaveLength(2);
    expect(s.restarts()[1].at - first).toBe(MIN); // retried exactly one backoff after the failure
    s.result('runner-error');
    s.poll(DEAD, MIN);
    expect(s.restarts()).toHaveLength(2); // 2 min backoff after the second failure
    s.poll(DEAD, MIN);
    expect(s.restarts()).toHaveLength(3);
    expect(s.restarts()[2].at - s.restarts()[1].at).toBe(2 * MIN);
  });

  test('7. a restart that itself dies counts as a failure; alive for 10 minutes zeroes them', () => {
    const s = sim();
    s.run(4, DEAD);
    expect(s.restarts()).toHaveLength(1);
    s.poll(); // alive at +60 s
    s.run(3, DEAD); // dead at +4 min
    expect(s.state.failures).toBe(1);
    expect(s.pushes().map((p) => p.reason)).toEqual(['start-failed']);
    const t = sim();
    t.run(4, DEAD);
    t.run(11); // alive 10+ minutes
    expect(t.state.failures).toBe(0);
    expect(t.state.attempt).toBeNull();
    expect(t.pushes()).toHaveLength(0);
  });

  test('7b. a start that never shows a claude within 2 minutes is a failure', () => {
    const s = sim();
    s.untilRestart();
    s.poll(DEAD, K.START_WINDOW_MS - 1);
    expect(s.state.failures).toBe(0); // 1 ms inside the window
    expect(s.state.attempt).not.toBeNull();
    s.poll(DEAD, 1);
    expect(s.state.failures).toBe(1);
    expect(s.state.attempt).toBeNull();
  });

  test('8. three consecutive failures: gave-up, one push, nothing more until local midnight; an alive sighting clears it', () => {
    const s = sim();
    for (let i = 0; i < 3; i++) { s.untilRestart(); s.result('runner-error'); }
    expect(s.state.failures).toBe(3);
    expect(s.restarts()).toHaveLength(3);
    expect(s.pushes().filter((p) => p.kind === 'gave-up')).toHaveLength(1);
    const before = s.acts.length;
    s.run(200, DEAD);
    expect(s.state.mode).toBe('gave-up');
    expect(s.acts.slice(before).filter((a) => a.type === 'restart')).toHaveLength(0);
    expect(s.pushes().filter((p) => p.kind === 'gave-up')).toHaveLength(1);
    s.poll(); // the owner started it by hand
    expect(s.state.failures).toBe(0);
    expect(s.state.mode).not.toBe('gave-up');
  });

  test('9. the cap: five restarts a local day, the sixth is refused with a gave-up push; midnight resumes', () => {
    const s = sim({ start: Date.UTC(2026, 11, 21, 22, 0, 0) });
    const cycle = () => { s.run(4, DEAD); s.run(11); }; // restart, healthy for 10+ minutes
    for (let i = 0; i < 5; i++) cycle();
    expect(s.restarts()).toHaveLength(5);
    s.run(6, DEAD);
    expect(s.restarts()).toHaveLength(5);
    expect(s.pushes().filter((p) => p.kind === 'gave-up').map((p) => p.reason)).toEqual(['cap']);
    expect(s.state.day).toBe('2026-12-21');
    s.poll({}, 8 * HOUR); // across midnight, alive: the day rolls and the owner is told it is back
    expect(s.state.day).toBe('2026-12-22');
    expect(s.state.restartsToday).toBe(0);
    expect(s.pushes().map((p) => p.kind)).toEqual(['gave-up', 'back']);
    s.run(4, DEAD);
    expect(s.restarts()).toHaveLength(6);
  });

  test('10. DST: the day key moves once per local date, in a 23 h and a 25 h day', () => {
    // 2026-03-29 has 23 hours and 2026-10-25 has 25: model them with an injected day function over fixed boundaries.
    const edges = [0, 23 * HOUR, 23 * HOUR + 25 * HOUR, 23 * HOUR + 25 * HOUR + 24 * HOUR].map((x) => T0 + x);
    const dayOf = (now) => `d${edges.filter((e) => e <= now).length}`;
    const s = sim({ dayOf });
    const seen = [];
    for (let h = 0; h <= 72; h++) { s.poll({}, HOUR); if (seen[seen.length - 1] !== s.state.day) seen.push(s.state.day); }
    expect(seen).toEqual(['d1', 'd2', 'd3', 'd4']);
    expect(K.localDay(T0)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('11. a clock jump restarts the debounce and counts toward no timer', () => {
    const s = sim();
    s.run(2, DEAD);
    s.poll(DEAD, 8 * HOUR); // sleep/resume mid-debounce: the poll after the jump is not one of the three
    expect(s.restarts()).toHaveLength(0);
    expect(s.state.downPolls).toBe(0);
    s.run(2, DEAD);
    expect(s.restarts()).toHaveLength(0);
    s.poll(DEAD);
    expect(s.restarts()).toHaveLength(1);
    const d = sim();
    d.run(3, { server: 'down', claude: 'dead' }, 4 * MIN);
    d.poll({ server: 'down', claude: 'dead' }, 8 * HOUR);
    expect(d.pushes()).toHaveLength(0); // the 8 h gap is not 8 h of "server down"
    const b = sim();
    b.run(4, DEAD);
    b.result('runner-error');
    b.poll(DEAD, -1 * HOUR); // the clock set back an hour
    b.run(2, DEAD);
    expect(b.restarts().length).toBeLessThanOrEqual(2);
  });

  test('12. server down + claude dead: no action, one push at exactly 10 minutes, no second for the same episode', () => {
    const down = { server: 'down', claude: 'dead' };
    const s = sim();
    s.poll(down);
    const firstDown = s.now;
    s.run(9, down, MIN); // 9 minutes after the first poll that saw it down
    expect(s.now - firstDown).toBe(9 * MIN);
    expect(s.pushes()).toHaveLength(0);
    s.poll(down); // 10 minutes
    expect(s.pushes().map((p) => [p.reason, p.at - firstDown])).toEqual([['server-down', 10 * MIN]]);
    s.run(30, down);
    expect(s.pushes().map((p) => p.reason)).toEqual(['server-down']);
    expect(s.restarts()).toHaveLength(0);
    s.poll(DEAD);
    expect(s.state.downPolls).toBe(1); // answered again: the normal path
    s.run(11, down);
    expect(s.pushes().filter((p) => p.reason === 'server-down')).toHaveLength(2); // fell again: a new episode
  });

  test('13. server down + claude ALIVE is up, no push', () => {
    const s = sim();
    s.run(60, { server: 'down' });
    expect(s.pushes()).toHaveLength(0);
    expect(s.state.mode).toBe('up');
  });

  test('14. freeze: dead + frozen = no action and ONE push in 100 polls; lifted = restart after the debounce; alive + frozen = nothing', () => {
    const s = sim();
    s.run(100, { ...DEAD, frozen: true });
    expect(s.restarts()).toHaveLength(0);
    expect(s.pushes().map((p) => p.reason)).toEqual(['frozen-wait']);
    expect(s.state.restartsToday).toBe(0);
    s.run(2, DEAD);
    expect(s.restarts()).toHaveLength(0);
    s.poll(DEAD);
    expect(s.restarts()).toHaveLength(1);
    const a = sim();
    a.run(20, { frozen: true });
    expect(a.acts).toHaveLength(0);
  });

  test('15. frozen + stopped marker + dead bridge: nothing at all', () => {
    const s = sim();
    s.run(100, { ...DEAD, frozen: true, stopped: true });
    expect(s.acts).toHaveLength(0);
    expect(s.state.mode).toBe('stopped');
  });

  test('16. marker + ALIVE claude: one push "stopped but running", never a restart', () => {
    const s = sim();
    s.run(30, { stopped: true });
    expect(s.pushes().map((p) => p.reason)).toEqual(['stopped-but-running']);
    expect(s.acts.filter((a) => a.type !== 'push')).toHaveLength(0);
  });

  test('17. intent: no last-session and nothing seen = not-started; seen before and last-session gone = one fresh start flagged newThread', () => {
    const s = sim();
    s.run(30, { ...DEAD, hasLastSession: false });
    expect(s.acts).toHaveLength(0);
    expect(s.state.mode).toBe('not-started');
    const t = sim();
    t.poll(); // seen alive here
    t.run(4, { ...DEAD, hasLastSession: false });
    expect(t.restarts()).toEqual([expect.objectContaining({ type: 'restart', newThread: true })]);
  });

  test('18. standby: another host runs the bridge, so no attempt, no push; that row gone = the normal path', () => {
    const s = sim();
    s.run(20, { ...DEAD, standby: true });
    expect(s.acts).toHaveLength(0);
    expect(s.state.restartsToday).toBe(0);
    expect(s.state.mode).toBe('standby');
    s.poll(DEAD);
    expect(s.restarts()).toHaveLength(1);
  });

  test('19. stuck: a live claude with a blocked start screen is one push and zero restarts', () => {
    const s = sim();
    s.run(30, { row: { state: 'stuck' } });
    expect(s.pushes().map((p) => p.reason)).toEqual(['stuck']);
    expect(s.restarts()).toHaveLength(0);
    s.run(10, { ...DEAD, row: { state: 'stuck' } }); // claude not yet in the registry, still at the screen
    expect(s.restarts()).toHaveLength(0);
  });

  test('20. login: 8 d nothing; 6.9 d one; 6 d no second; 1.9 d one more; expired one more and blocks a start; a renewal re-arms', () => {
    const s = sim();
    const at = (days) => ({ login: { expiresAt: s.now + days * DAY } });
    s.poll(at(8));
    expect(s.pushes()).toHaveLength(0);
    const expiry = s.now + 6.9 * DAY;
    s.poll({ login: { expiresAt: expiry } });
    s.poll({ login: { expiresAt: expiry } });
    expect(s.pushes().map((p) => p.reason)).toEqual(['login-7d']);
    s.poll({ login: { expiresAt: s.now + 1.9 * DAY } }); // a lower expiry value is a new reading, same ladder only upward within one expiry
    expect(s.pushes().map((p) => p.reason)).toContain('login-2d');
    const e = s.now + 0.5 * HOUR;
    s.poll({ login: { expiresAt: e } });
    s.poll({ login: { expiresAt: e } }, 31 * MIN);
    expect(s.pushes().map((p) => p.reason)).toContain('login-expired');
    const r = sim();
    r.poll({ login: { expiresAt: r.now + 6 * DAY } });
    const renewed = r.now + 36 * DAY;
    r.poll({ login: { expiresAt: renewed } });
    r.poll({ login: { expiresAt: renewed - 29.5 * DAY } }); // 6.5 days later by the clock model: a later 7 d push fires again
    expect(r.pushes().filter((p) => p.reason === 'login-7d')).toHaveLength(2);
    const b = sim();
    b.run(10, { ...DEAD, login: { expiresAt: b.now - HOUR } });
    expect(b.restarts()).toHaveLength(0);
    expect(b.pushes().filter((p) => p.reason === 'login-expired')).toHaveLength(1);
    expect(b.state.mode).toBe('login-expired');
  });

  test('21. tokens: 13.9 d one push, 2.9 d one push, a refused one pushes naming nothing', () => {
    const s = sim();
    s.poll({ tokens: [{ id: '0', expiresAt: s.now + 20 * DAY }] });
    expect(s.pushes()).toHaveLength(0);
    const x = T0 + 13.9 * DAY; // one fixed expiry value: a new value is a renewal and re-arms
    for (let i = 0; i < 3; i++) s.poll({ tokens: [{ id: '0', expiresAt: x }] });
    expect(s.pushes().map((p) => p.reason)).toEqual(['token-14d']);
    const y = T0 + 2.9 * DAY;
    for (let i = 0; i < 3; i++) s.poll({ tokens: [{ id: '0', expiresAt: y }] });
    for (let i = 0; i < 3; i++) s.poll({ tokens: [{ id: '1', refused: true }] });
    expect(s.pushes().map((p) => p.reason)).toEqual(['token-14d', 'token-3d', 'token-refused']);
    expect(s.pushes().every((p) => p.kind === 'trouble')).toBe(true);
    expect(s.state.sent.outage).toBeFalsy(); // a token warning is not an outage: no `back` is owed
    expect(K.TOKEN_CHECK_MS).toBe(6 * HOUR);
  });

  test('22. outage pushes: a restart that heals pushes nothing; a failed one pushes exactly one trouble and, once healed, one back', () => {
    const s = sim();
    s.run(4, DEAD);
    s.run(15);
    expect(s.pushes()).toHaveLength(0);
    const t = sim();
    t.run(4, DEAD);
    t.result('runner-error');
    t.run(3, DEAD);
    expect(t.pushes().map((p) => p.reason)).toEqual(['start-failed']);
    t.run(16); // the second attempt came up and stayed
    expect(t.pushes().map((p) => p.kind)).toEqual(['trouble', 'back']);
    expect(t.pushes().length).toBeLessThanOrEqual(3);
  });

  test('22b. every outage push is answered by one back: frozen, server down, stuck, a login that ran out, a gave-up the owner fixed', () => {
    const f = sim();
    f.run(5, { ...DEAD, frozen: true });
    f.untilRestart();
    f.run(12);
    expect(f.pushes().map((p) => p.reason || p.kind)).toEqual(['frozen-wait', 'back']);
    const d = sim();
    d.run(12, { server: 'down', claude: 'dead' });
    d.poll(); // claude alive again
    expect(d.pushes().map((p) => p.reason || p.kind)).toEqual(['server-down', 'back']);
    const k = sim();
    k.run(3, { row: { state: 'stuck' } });
    k.run(3);
    expect(k.pushes().map((p) => p.reason || p.kind)).toEqual(['stuck', 'back']);
    const l = sim();
    const expired = { login: { expiresAt: l.now - HOUR } };
    l.run(6, { ...DEAD, ...expired });
    l.poll({ login: { expiresAt: l.now + 30 * DAY } });
    l.untilRestart();
    l.run(12);
    expect(l.pushes().map((p) => p.reason || p.kind)).toEqual(['login-expired', 'back']);
    const g = sim();
    for (let i = 0; i < 3; i++) { g.untilRestart(); g.result('runner-error'); }
    g.poll(); // the owner started it by hand
    expect(g.pushes().map((p) => p.kind)).toEqual(['trouble', 'gave-up', 'back']);
    const w = sim();
    w.run(2, { stopped: true }); // a stop whose DELETE failed: still running under the marker
    w.run(3, { stopped: true, ...DEAD }); // then it went down
    w.run(3); // the owner started it again
    expect(w.pushes().map((p) => p.reason || p.kind)).toEqual(['stopped-but-running']); // a stop the owner asked for owes no `back`
  });

  test('23. push words: nothing identifying in any title or body', () => {
    const secrets = ['example-host', 'ExampleHost', 'C:\\Users', '.wt-bridge', 'wts_', 'ntfy.sh', '@', 'aaaaaaaa-aaaa', 'topic', 'token file'];
    const all = [];
    for (const kind of ['trouble', 'gave-up', 'back']) for (const reason of Object.keys(K.MESSAGES).concat([null])) all.push(K.pushMessage({ kind, reason }));
    for (const m of all) {
      expect(m.title).toBe('Duet bridge');
      for (const bad of secrets) expect(`${m.title} ${m.message}`.toLowerCase()).not.toContain(bad.toLowerCase());
    }
  });

  test('lock and heartbeat rules: a dead pid or a recycled one is stale, a live same-start one is held', () => {
    expect(K.lockStale({ pid: 5, startMs: 1000 }, { alive: false, startMs: null })).toBe(true);
    expect(K.lockStale({ pid: 5, startMs: 1000 }, { alive: true, startMs: 5000 })).toBe(true);
    expect(K.lockStale({ pid: 5, startMs: 1000 }, { alive: true, startMs: 1001 })).toBe(false);
    expect(K.lockStale({ pid: 5, startMs: 1000 }, { alive: true, startMs: undefined })).toBe(false);
    expect(K.lockStale(null, { alive: true })).toBe(true);
    expect(K.heartbeatStale({ at: 1000 }, 1000 + 3 * MIN)).toBe(false);
    expect(K.heartbeatStale({ at: 1000 }, 1000 + 3 * MIN + 1)).toBe(true);
    expect(K.heartbeatStale(null, 1)).toBe(true);
  });

  test('heartbeat holds the documented keys and nothing that identifies', () => {
    const s = sim();
    s.poll();
    const hb = K.heartbeat(s.state, s.now, { alerts: 'ok' });
    expect(Object.keys(hb).sort()).toEqual(['alerts', 'at', 'day', 'failures', 'frozen', 'lastRestartAt', 'lastSeenUpAt', 'newThread', 'nextAttemptAt', 'restartsToday', 'since', 'state', 'stopped'].sort());
    expect(JSON.stringify(hb)).not.toMatch(/wts_|@|\\\\|\.wt-bridge/);
  });
});

test.describe('#774 keeper machine: the stranded restart marker and the file set', () => {
  const RESTART = (at) => ({ at, by: 'duet-bridge restart', reason: 'restart in progress' });
  const NOW = T0 + HOUR;

  test('29. a restart marker older than 5 min with no live claude is stale; younger, or any other marker, is not', () => {
    expect(K.RESTART_MARKER_STALE_MS).toBe(5 * MIN);
    const stale = (m, claude = 'dead', now = NOW) => K.restartMarkerStale(m, now, { claude });
    expect(stale(RESTART(NOW - 5 * MIN - 1))).toBe(true);
    expect(stale(RESTART(NOW - 5 * MIN + 1))).toBe(false); // the kit's own restart is still inside its budget
    expect(stale(RESTART(NOW - 6 * MIN), 'alive')).toBe(false); // a live claude: not the keeper's call
    expect(stale(RESTART(NOW - 6 * MIN), 'unknown')).toBe(false); // cannot tell = leave it
    // the owner's markers are never touched, however old
    expect(stale({ at: NOW - DAY, by: 'duet-bridge stop', reason: 'stopped on purpose' })).toBe(false);
    expect(stale({ at: NOW - DAY, by: 'duet-bridge move', reason: 'moved to X' })).toBe(false);
    expect(stale({ at: NOW - DAY, by: 'duet-bridge restart', reason: 'the new bridge session could not be created' })).toBe(false);
    expect(stale({ at: NOW - DAY, by: 'owner', reason: 'restart in progress' })).toBe(false);
    // a hand-edited or unreadable marker is not ours either
    for (const m of [null, undefined, 'x', 7, {}, { by: 'duet-bridge restart', reason: 'restart in progress' }, { ...RESTART(NOW - DAY), at: 'yesterday' }, { ...RESTART(0), at: null }, { ...RESTART(0), at: '1' }]) expect(stale(m)).toBe(false); // `null` and a numeric string would pass `now - at > 5 min` by coercion
    // a marker dated in the future (a clock set back) is not stale yet
    expect(stale(RESTART(NOW + HOUR))).toBe(false);
  });

  test('30. bridgeFiles picks the registry files that name the bridge conversation (the same rule the verdict uses)', () => {
    const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const files = [{ pid: 1, sessionId: A, cwd: 'C:/x/other' }, { pid: 2, sessionId: B, cwd: 'C:/x/bridge' }, null, { sessionId: A }, 'x'];
    expect(K.bridgeFiles({ files, lastSession: A, cwd: 'C:/x/bridge' }).map((f) => f.pid)).toEqual([1]);
    expect(K.bridgeFiles({ files, lastSession: '', cwd: 'C:/x/bridge/' }).map((f) => f.pid)).toEqual([2]); // no last-session: the folder decides
    expect(K.bridgeFiles({ files, lastSession: '', cwd: '' })).toEqual([]);
  });

  test('31. the keeper files sit in the bridge folder, and `logs` is the one new folder', () => {
    const D = require('../lib/duet-bridge');
    const lay = D.layout(require('path').join(require('os').tmpdir(), 'wt-keeper-layout'));
    expect(lay.keeperLock).toBe(require('path').join(lay.home, 'keeper.lock'));
    expect(lay.keeperJson).toBe(require('path').join(lay.home, 'keeper.json'));
    expect(lay.keeperLog).toBe(require('path').join(lay.home, 'logs', 'keeper.log'));
  });
});

// ---------------------------------------------------------------- the final gate's findings (#774)

test.describe('#774 keeper machine: final gate', () => {
  test('G1: claude writes procStart as a STRING of digits: it is read, never "unknown"; a number agrees with it', () => {
    const sid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const file = (procStart) => ({ pid: 4242, sessionId: sid, cwd: 'C:/x/bridge', procStart });
    const verdict = (procStart, startMs) => K.claudeVerdict({ files: [file(procStart)], procs: { 4242: { alive: true, known: true, startMs } }, lastSession: sid, cwd: 'C:/x/bridge', platform: 'win32' });
    expect(verdict('134421647248963999', 1797691124896)).toBe('alive'); // the pair measured on Home: claude 2.1.353 writes "procStart":"134421647248963999"
    expect(verdict('134421647248963999', 1797691124897)).toBe('alive');
    expect(verdict('134421647248963999', 1797691124898)).toBe('dead');
    expect(verdict(JSON.parse('134421647248963999'), 1797691124896)).toBe('alive'); // a number (an older claude, a fixture) is read the same way
    for (const bad of ['', 'abc', '12.5', '-1', '1e17', null, undefined, {}, [], '1'.repeat(40)]) expect(verdict(bad, 1797691124896), `procStart ${JSON.stringify(bad)}`).toBe('unknown');
    expect(Math.abs(K.filetimeMs('134421647248963999') - K.filetimeMs(JSON.parse('134421647248963999')))).toBeLessThan(1); // the string is exact whole ms, the number is rounded
    expect(verdict('134421647248969999', 1797691124896)).toBe('alive'); // ...963.9999 ms: cut to whole ms like processStart, never rounded up to the next one
    expect(verdict('134421647248960000', 1797691124895)).toBe('alive');
    expect(verdict('134421647248960000', 1797691124894)).toBe('dead');
  });

  test('G2: a start whose claude cannot be read ("unknown") is neither a success nor a failure: no failure, no push', () => {
    const s = sim();
    s.untilRestart();
    s.result('started');
    s.run(4, { claude: 'unknown' }); // past the 120 s start window with nothing known
    expect(s.state.failures).toBe(0);
    expect(s.pushes()).toHaveLength(0);
    expect(s.state.attempt).not.toBeNull();
    const t = sim();
    t.untilRestart();
    t.result('started');
    t.poll({ claude: 'alive' });
    t.run(2, { claude: 'unknown' }); // it was alive, then the read failed twice
    expect(t.state.failures).toBe(0);
    expect(t.pushes()).toHaveLength(0);
    t.run(12, { claude: 'alive' }); // the read works again: the start counts as stable
    expect(t.state.attempt).toBeNull();
    expect(t.state.failures).toBe(0);
  });

  test('G5: "gives up until midnight" ends at midnight whatever mode it is in then (the server was down, a clock jump)', () => {
    const s = sim();
    for (let i = 0; i < 3; i++) { s.untilRestart(); s.result('runner-error'); }
    s.poll(DEAD);
    expect(s.state.mode).toBe('gave-up');
    expect(s.state.failures).toBe(3);
    s.poll({ server: 'down', ...DEAD }); // the server went away: the mode is no longer gave-up
    expect(s.state.mode).toBe('server-down');
    s.poll({ server: 'down', ...DEAD }, 17 * HOUR); // across midnight, after a jump
    s.poll(DEAD);
    expect(s.state.failures).toBe(0);
    expect(s.state.sent.gaveUp).toBeFalsy();
    s.untilRestart(DEAD, 10); // it tries again the next day: a restart comes, not a silent give-up
    expect(s.restarts().length).toBeGreaterThanOrEqual(4);
  });

  test('G6: a start that is held back for 30 minutes (a peer, a lock, a freeze) says so once, and `back` answers it', () => {
    const s = sim();
    let skips = 0;
    for (let i = 0; i < 40; i++) if (s.poll(DEAD).some((a) => a.type === 'restart')) { s.result('skipped'); skips += 1; }
    expect(skips).toBeGreaterThan(30);
    const blocked = s.pushes().filter((p) => p.reason === 'start-blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0].kind).toBe('trouble');
    expect(blocked[0].at - T0).toBeGreaterThanOrEqual(K.SKIP_ALERT_MS);
    expect(s.state.failures).toBe(0); // a skip is still no failure
    s.poll({ claude: 'alive' });
    expect(s.pushes().map((p) => p.reason || p.kind)).toEqual(['start-blocked', 'back']);
    const q = sim(); // a skip now and then is not an outage: 20 minutes of skips and a start that works
    for (let i = 0; i < 20; i++) if (q.poll(DEAD).some((a) => a.type === 'restart')) q.result('skipped');
    q.poll({ claude: 'alive' });
    expect(q.pushes()).toHaveLength(0);
    const r = sim(); // two skips an hour apart (the streak was broken by an alive claude between) never add up
    for (let i = 0; i < 20; i++) if (r.poll(DEAD).some((a) => a.type === 'restart')) r.result('skipped');
    r.run(30, { claude: 'alive' });
    for (let i = 0; i < 20; i++) if (r.poll(DEAD).some((a) => a.type === 'restart')) r.result('skipped');
    expect(r.pushes()).toHaveLength(0);
  });

  test('G7: a stored attempt that is not an object (a corrupt keeper.json) is dropped, never trusted', () => {
    const keeper = require('../scripts/duet-bridge-keeper.js');
    const mk = (attempt) => ({ machine: { ...K.initialState(T0), mode: 'starting', attempt } });
    for (const bad of [7, 'x', true, [], { at: 'now' }, { at: 1, aliveAt: 'x' }]) expect(keeper.restore(mk(bad), T0, '2026-12-21').attempt, JSON.stringify(bad)).toBeNull();
    expect(keeper.restore(mk({ at: 5, aliveAt: null, newThread: false }), T0, '2026-12-21').attempt).toEqual({ at: 5, aliveAt: null, newThread: false });
    const times = { serverDownSince: 'x', unknownSince: {}, skippedSince: '5', lastSeenUpAt: NaN, lastRestartAt: [] };
    const r = keeper.restore({ machine: { ...K.initialState(T0), mode: 'down', ...times } }, T0, '2026-12-21');
    for (const k of Object.keys(times)) expect(r[k], k).toBeNull(); // a time that is no number would make every comparison NaN
    expect(keeper.restore({ machine: { ...K.initialState(T0), mode: 'down', skippedSince: 5, lastSeenUpAt: 7 } }, T0, '2026-12-21')).toMatchObject({ skippedSince: 5, lastSeenUpAt: 7 });
  });
});
