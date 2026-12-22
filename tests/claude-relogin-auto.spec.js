// @ts-check
// #797 - Claude login renewal starts by itself: the actor rule, the auto-start rules, the notice, the signed link.
// Pure rules and the orchestrator driven with fake machines (no server). The HTTP face is in
// claude-relogin-link-routes.spec.js. Edge-case numbers are those of the #797 brief.
const { test, expect } = require('@playwright/test');
const link = require('../lib/claude-relogin-link');
const {
  pickActor, noActorReason, autoPlan, noticeDecision, createOrchestrator, planRenewal, dayKey, NotListed, WRONG_ACCOUNT_PER_DAY, MORNING_HOUR,
} = require('../lib/claude-relogin-cluster');
const { createPeerReads } = require('../lib/peer-reads');

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const SECRET = 'unit-secret';

const L = (email, daysLeft, extra) => ({
  label: email, email, organization: null, active: false, refreshExpiresAt: NOW + daysLeft * DAY, daysLeft, ...extra,
});
const R = (email, phase, extra) => ({ email, phase, attempt: 1, createdAt: NOW - HOUR, ceilingAt: NOW + 7 * HOUR, ...extra });
const M = (name, logins, relogins, extra) => ({
  name, reachable: true, supported: true, canNotify: true, auto: true, frozen: false, logins, relogins: relogins || [], ...extra,
});

// ------------------------------------------------------------------------------------------ the link
test.describe('the signed link (lib/claude-relogin-link.js)', () => {
  test('a minted token verifies on the actor and names the actor', () => {
    const m = link.mint(SECRET, { actor: 'Home', now: NOW, ceilingAt: NOW + 3 * HOUR });
    expect(link.claimedActor(m.token)).toBe('Home');
    expect(link.verify(SECRET, m.token, { now: NOW + HOUR, actor: 'Home' })).toEqual({ ok: true, expiresAt: NOW + 3 * HOUR, actor: 'Home' });
  });

  test('edge 7: ends at the latest waiting ceiling and never later than 12 h after minting', () => {
    expect(link.mint(SECRET, { actor: 'a', now: NOW, ceilingAt: NOW + 3 * HOUR }).expiresAt).toBe(NOW + 3 * HOUR);
    expect(link.mint(SECRET, { actor: 'a', now: NOW, ceilingAt: NOW + 40 * HOUR }).expiresAt).toBe(NOW + 12 * HOUR);
    expect(() => link.mint(SECRET, { actor: 'a', now: NOW, ceilingAt: NOW - 1 })).toThrow();
    const m = link.mint(SECRET, { actor: 'a', now: NOW, ceilingAt: NOW + 3 * HOUR });
    expect(link.verify(SECRET, m.token, { now: NOW + 3 * HOUR - 1 }).ok).toBe(true);
    expect(link.verify(SECRET, m.token, { now: NOW + 3 * HOUR }).ok).toBe(false); // expired
  });

  test('edge 7: tampered, wrong-secret, wrong-purpose, wrong-actor and malformed tokens are one plain refusal', () => {
    const m = link.mint(SECRET, { actor: 'Home', now: NOW, ceilingAt: NOW + 3 * HOUR });
    const [payload, sig] = m.token.split('.');
    const forged = Buffer.from(JSON.stringify({ p: 'claude-relogin', a: 'Home', exp: NOW + 11 * HOUR, n: 'x' })).toString('base64url');
    const otherPurpose = Buffer.from(JSON.stringify({ p: 'something-else', a: 'Home', exp: NOW + HOUR, n: 'x' })).toString('base64url');
    const cases = [
      `${forged}.${sig}`, `${payload}.${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`, `${payload}.`, `.${sig}`, payload, `${payload}.${sig}.extra`,
      `${otherPurpose}.${sig}`, '', 'not a token', 'x'.repeat(2000), null, undefined, 42, {},
    ];
    for (const t of cases) expect(link.verify(SECRET, /** @type {any} */ (t), { now: NOW + 1 }), String(t).slice(0, 30)).toEqual({ ok: false });
    expect(link.verify('another-secret', m.token, { now: NOW + 1 })).toEqual({ ok: false });
    expect(link.verify(SECRET, m.token, { now: NOW + 1, actor: 'Office' })).toEqual({ ok: false });
    // a token signed for the session secret as a bare HMAC (another purpose's way of signing) does not verify
    const crypto = require('crypto');
    const naked = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
    expect(link.verify(SECRET, `${payload}.${naked}`, { now: NOW + 1 })).toEqual({ ok: false });
    expect(link.claimedActor(otherPurpose + '.x')).toBeNull();
    expect(link.claimedActor('x'.repeat(2000))).toBeNull();
  });

  test('a token claiming more than 12 h of life is refused even if the signature is genuine', () => {
    const crypto = require('crypto');
    const payload = Buffer.from(JSON.stringify({ p: 'claude-relogin', a: 'Home', exp: NOW + 30 * HOUR, n: 'x' })).toString('base64url');
    const key = crypto.createHmac('sha256', SECRET).update('claude-relogin-link-v1').digest();
    const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
    expect(link.verify(SECRET, `${payload}.${sig}`, { now: NOW })).toEqual({ ok: false });
  });

  test('edge 8: redactUrl strips the token from any line that would log a request', () => {
    expect(link.redactUrl('/claude-logins?t=abc.def&x=1')).toBe('/claude-logins?t=REDACTED&x=1');
    expect(link.redactUrl('/claude-logins?x=1&t=abc.def')).toBe('/claude-logins?x=1&t=REDACTED');
    expect(link.redactUrl('/api/x')).toBe('/api/x');
  });
});

// ------------------------------------------------------------------------------------------ the actor (D1)
test.describe('who acts (D1)', () => {
  test('the first by name, case-insensitive, among reachable renewal-capable machines with a push device', () => {
    const ms = [M('office', []), M('Home', []), M('xps', [], [], { canNotify: false })];
    expect(pickActor(ms)).toBe('Home');
    expect(pickActor([M('b', []), M('A', [])])).toBe('A');
  });

  test('edge 2: an unreachable actor, or one with no push device, hands over to the next by name', () => {
    expect(pickActor([M('Home', [], [], { reachable: false }), M('Office', [])])).toBe('Office');
    expect(pickActor([M('Home', [], [], { canNotify: false }), M('Office', [])])).toBe('Office');
    expect(pickActor([M('Home', [], [], { supported: false }), M('Office', [])])).toBe('Office');
    expect(pickActor([M('Home', [], [], { auto: false }), M('Office', [])])).toBe('Office'); // relogin.auto off = not a candidate
  });

  test('edge 2: no machine has a push device: nobody acts, and the words say why', () => {
    const ms = [M('Home', [], [], { canNotify: false }), M('Office', [], [], { canNotify: false })];
    expect(pickActor(ms)).toBeNull();
    expect(noActorReason(ms)).toMatch(/no machine has a registered push device/);
    expect(noActorReason([M('Home', [], [], { auto: false })])).toMatch(/relogin\.auto/);
  });

  test('an older peer that says nothing is never the actor', () => {
    expect(pickActor([{ name: 'Old', reachable: true, supported: true, logins: [], relogins: [] }, M('Zed', [])])).toBe('Zed');
  });
});

// ------------------------------------------------------------------------------------------ what starts (D2)
test.describe('autoPlan (D2, edges 3-6)', () => {
  test('starts every login in the window once one is within alertDays (one sitting a month)', () => {
    const ms = [M('Home', [L('a@x.com', 4), L('b@x.com', 20)]), M('Office', [L('a@x.com', 22), L('c@x.com', 40)])];
    const p = autoPlan({ machines: ms, now: NOW });
    expect(p.start.map((s) => `${s.machine}:${s.email}`).sort()).toEqual(['Home:a@x.com', 'Home:b@x.com', 'Office:a@x.com']);
  });

  test('nothing starts while no login is within alertDays', () => {
    expect(autoPlan({ machines: [M('Home', [L('a@x.com', 12), L('b@x.com', 20)])], now: NOW }).start).toEqual([]);
  });

  test('edge 5: a login past its deadline counts as due', () => {
    expect(autoPlan({ machines: [M('Home', [L('a@x.com', -2)])], now: NOW }).start).toHaveLength(1);
  });

  test('edge 5: an unreachable machine is named and never waited on', () => {
    const p = autoPlan({ machines: [M('Home', [L('a@x.com', 2)]), M('Office', [], [], { reachable: false })], now: NOW });
    expect(p.unreachable).toEqual(['Office']);
    expect(p.start).toHaveLength(1);
  });

  test('edge 3: a renewal waiting or verifying is not restarted', () => {
    for (const phase of ['starting', 'waiting', 'delivered', 'verifying']) {
      expect(autoPlan({ machines: [M('Home', [L('a@x.com', 2)], [R('a@x.com', phase)])], now: NOW }).start, phase).toEqual([]);
    }
  });

  test('edge 3: one that ended expired is held for the rest of that day, and restarted the next day', () => {
    const ended = (phase, at) => M('Home', [L('a@x.com', 2)], [R('a@x.com', phase, { finishedAt: at })]);
    const same = autoPlan({ machines: [ended('expired', NOW - HOUR)], now: NOW });
    expect(same.start).toEqual([]);
    expect(same.held[0].why).toMatch(/expired today/);
    expect(autoPlan({ machines: [ended('expired', NOW - HOUR)], now: NOW + DAY }).start).toHaveLength(1);
    // refused / failed / cancelled: no retry loop, once a day at most
    for (const phase of ['refused', 'failed', 'cancelled']) {
      expect(autoPlan({ machines: [ended(phase, NOW - HOUR)], now: NOW }).start, phase).toEqual([]);
      expect(autoPlan({ machines: [ended(phase, NOW - HOUR)], now: NOW + DAY }).start, phase).toHaveLength(1);
    }
  });

  test('edge 4: wrong-account restarts at once, at most twice per login per day; the page then waits for the next day', () => {
    const wrongNow = M('Home', [L('a@x.com', 2)], [R('a@x.com', 'wrong-account', { finishedAt: NOW - 60000 })]);
    const first = autoPlan({ machines: [wrongNow], now: NOW, wrong: {} });
    expect(first.start).toHaveLength(1);
    expect(first.start[0].wrong).toBe(true);
    const once = { 'Home|a@x.com': { day: dayKey(NOW), count: 1 } };
    expect(autoPlan({ machines: [wrongNow], now: NOW, wrong: once }).start).toHaveLength(1);
    const twice = { 'Home|a@x.com': { day: dayKey(NOW), count: WRONG_ACCOUNT_PER_DAY } };
    expect(autoPlan({ machines: [wrongNow], now: NOW, wrong: twice }).start).toEqual([]);
    expect(autoPlan({ machines: [wrongNow], now: NOW + DAY, wrong: twice }).start).toHaveLength(1); // a new day, a new count
    // yesterday's count does not carry
    expect(autoPlan({ machines: [wrongNow], now: NOW, wrong: { 'Home|a@x.com': { day: dayKey(NOW - DAY), count: 2 } } }).start).toHaveLength(1);
  });

  test('edge 6: a machine under a usage freeze is skipped and named; the others start', () => {
    const p = autoPlan({ machines: [M('Home', [L('a@x.com', 2)], [], { frozen: true }), M('Office', [L('b@x.com', 2)])], now: NOW });
    expect(p.frozen).toEqual(['Home']);
    expect(p.start.map((s) => s.machine)).toEqual(['Office']);
  });

  test('planRenewal itself is unchanged: a login renewed within recentDays is not planned', () => {
    const m = M('Home', [L('a@x.com', 2)], [R('a@x.com', 'installed', { finishedAt: NOW - HOUR })]);
    expect(planRenewal([m], { now: NOW }).planned).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------ the notice (D3)
test.describe('noticeDecision (D3)', () => {
  const waitingM = (name, email, ceil) => M(name, [L(email, 2)], [R(email, 'waiting', { ceilingAt: ceil })]);

  test('names the accounts and machines, once a day, and nothing without a waiting renewal', () => {
    const n = noticeDecision({ machines: [waitingM('Home', 'a@x.com', NOW + 5 * HOUR), waitingM('Office', 'A@x.com', NOW + 7 * HOUR)], now: NOW });
    expect(n.send).toBe(true);
    expect(n.message).toContain('a@x.com (Home, Office)');
    expect(n.message).toMatch(/Open Claude logins on your PC/);
    expect(n.ceilingAt).toBe(NOW + 7 * HOUR);
    expect(noticeDecision({ machines: [waitingM('Home', 'a@x.com', NOW + HOUR)], now: NOW, lastNoticeDay: dayKey(NOW) }).send).toBe(false);
    expect(noticeDecision({ machines: [waitingM('Home', 'a@x.com', NOW + HOUR)], now: NOW + DAY, lastNoticeDay: dayKey(NOW) }).send).toBe(true);
    expect(noticeDecision({ machines: [M('Home', [L('a@x.com', 2)])], now: NOW }).send).toBe(false);
  });

  test('edge 5/6: says which machines were not reachable or under a usage freeze, "not started"', () => {
    const n = noticeDecision({ machines: [waitingM('Home', 'a@x.com', NOW + HOUR), M('Off', [], [], { reachable: false }), M('Fz', [], [], { frozen: true })], now: NOW });
    expect(n.message).toContain('Not reachable, not started: Off.');
    expect(n.message).toContain('Usage freeze, not started: Fz.');
  });

  test('edge 8: with includeContent off no account or machine name is in the words', () => {
    const n = noticeDecision({ machines: [waitingM('Home', 'a@x.com', NOW + HOUR)], now: NOW, includeContent: false });
    expect(n.send).toBe(true);
    expect(n.message).not.toMatch(/a@x\.com|Home/);
  });
});

// ------------------------------------------------------------------------------------------ the orchestrator, several machines
/**
 * A fake cluster: each machine holds its own logins and renewals and answers the per-machine routes.
 * `start` is like the real owner: a renewal in flight is returned as it is, never started twice.
 */
function cluster(spec) {
  const state = {};
  const starts = [];
  const relayCalls = [];
  const logs = [];
  for (const [name, s] of Object.entries(spec)) {
    state[name] = { name, logins: s.logins, relogins: s.relogins || [], canNotify: s.canNotify !== false, auto: s.auto !== false, frozen: !!s.frozen, down: !!s.down, refuse: s.refuse || null, ntfy: [] };
  }
  const clock = { now: NOW };
  const view = (name) => ({
    machine: name, support: { ok: true }, logins: state[name].logins, relogins: state[name].relogins.map((r) => ({ ...r })),
    canNotify: state[name].canNotify, auto: state[name].auto, frozen: state[name].frozen,
  });
  const start = (name, email) => {
    const st = state[name];
    const live = st.relogins.find((r) => r.email.toLowerCase() === email.toLowerCase() && ['starting', 'waiting', 'delivered', 'verifying'].includes(r.phase));
    if (live) return live;
    if (st.refuse) throw new Error(st.refuse);
    starts.push({ machine: name, email, at: clock.now });
    st.relogins = st.relogins.filter((r) => r.email.toLowerCase() !== email.toLowerCase());
    const r = { email, phase: 'waiting', attempt: 1, createdAt: clock.now, ceilingAt: clock.now + 8 * HOUR, port: 4000 + starts.length, url: 'https://claude.com/x' };
    st.relogins.push(r);
    return r;
  };
  const orchs = {};
  const notices = [];
  const autoStates = {};
  for (const name of Object.keys(state)) {
    const peers = Object.keys(state).filter((n) => n !== name).map((n) => ({ name: n, url: `http://${n}` }));
    autoStates[name] = {};
    orchs[name] = createOrchestrator({
      self: { name },
      local: { view: async () => view(name), start: async (email) => ({ state: start(name, email) }.state), deliver: async () => ({}), cancel: async () => ({}) },
      peers: () => peers,
      callPeer: async (peer, method, route, body) => {
        if (state[peer.name].down) throw new Error('ECONNREFUSED');
        if (method === 'GET') return { ok: true, status: 200, json: view(peer.name) };
        if (route.endsWith('/start')) return { ok: true, status: 200, json: { state: start(peer.name, body.email) } };
        return { ok: true, status: 200, json: {} };
      },
      relay: { ensure: async (targets) => { relayCalls.push(targets); return []; }, status: () => [] },
      now: () => clock.now, reads: createPeerReads(), log: (m) => logs.push(m),
      autoEnabled: () => state[name].auto,
      quiet: () => !!clock.quiet,
      includeContent: () => true,
      autoState: { load: () => autoStates[name], save: (o) => { autoStates[name] = JSON.parse(JSON.stringify(o)); } },
      notify: async (n) => { notices.push({ by: name, at: clock.now, ...n }); },
    });
  }
  return { orchs, state, starts, notices, clock, autoStates, relayCalls, logs };
}

test.describe('autoTick (the actor)', () => {
  test('only the actor acts: it starts every login in the window and sends ONE notice', async () => {
    const c = cluster({
      Home: { logins: [L('a@x.com', 3)] },
      Office: { logins: [L('a@x.com', 10), L('b@x.com', 20)] },
      Xps: { logins: [L('c@x.com', 2)], canNotify: false },
    });
    const notActor = await c.orchs.Office.autoTick();
    expect(notActor).toMatchObject({ acted: false, why: 'Home acts' });
    expect(c.starts).toEqual([]);
    const r = await c.orchs.Home.autoTick();
    expect(r.acted).toBe(true);
    expect(c.starts.map((s) => `${s.machine}:${s.email}`).sort()).toEqual(['Home:a@x.com', 'Office:a@x.com', 'Office:b@x.com', 'Xps:c@x.com']);
    expect(c.notices).toHaveLength(1);
    expect(c.notices[0].by).toBe('Home');
    expect(c.notices[0].message).toContain('a@x.com (Home, Office)');
    expect(c.notices[0].ceilingAt).toBe(NOW + 8 * HOUR);
    expect(r.notice).toEqual({ sent: true });
  });

  test('edge 1: two machines that both think they act start nothing twice; at worst two notices', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 3)] }, Office: { logins: [L('a@x.com', 3)] } });
    // a split network: each machine sees only itself, so each is the actor of its own view
    c.state.Home.down = true; c.state.Office.down = true;
    await Promise.all([c.orchs.Home.autoTick(), c.orchs.Office.autoTick(), c.orchs.Home.autoTick(), c.orchs.Office.autoTick()]);
    const per = c.starts.map((s) => `${s.machine}:${s.email}`).sort();
    expect(per).toEqual(['Home:a@x.com', 'Office:a@x.com']); // once per machine and email, never twice
    // the network heals: the second tick of the same machine adds no start and no second notice that day
    c.state.Home.down = false; c.state.Office.down = false;
    await c.orchs.Home.autoTick();
    expect(c.starts).toHaveLength(2);
    // documented: the split sent one notice per side (two), acceptable; overlapping ticks of ONE machine add none
    expect(c.notices.length).toBe(2);
  });

  test('edge 2: the actor is unreachable (or has no push device): the next machine by name acts', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 3)], down: true }, Office: { logins: [L('b@x.com', 3)] } });
    const r = await c.orchs.Office.autoTick();
    expect(r.acted).toBe(true);
    expect(c.starts.map((s) => s.machine)).toEqual(['Office']);
    expect(r.unreachable).toEqual(['Home']);
    expect(c.notices[0].message).toContain('Not reachable, not started: Home.');
    const d = cluster({ Home: { logins: [L('a@x.com', 3)], canNotify: false }, Office: { logins: [L('b@x.com', 3)] } });
    expect(await d.orchs.Home.autoTick()).toMatchObject({ acted: false, why: 'Office acts' });
    expect((await d.orchs.Office.autoTick()).acted).toBe(true);
    expect(d.starts.map((s) => s.machine).sort()).toEqual(['Home', 'Office']);
  });

  test('edge 2: no push device anywhere: no auto-start, and the overview says why', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)], canNotify: false }, Office: { logins: [L('b@x.com', 1)], canNotify: false } });
    const r = await c.orchs.Home.autoTick();
    expect(r.acted).toBe(false);
    expect(r.why).toMatch(/no machine has a registered push device/);
    expect(c.starts).toEqual([]);
    const ov = await c.orchs.Home.overview();
    expect(ov.auto.actor).toBeNull();
    expect(ov.auto.why).toMatch(/push device/);
  });

  test('relogin.auto off on the machine: it never acts (the next one does)', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)], auto: false }, Office: { logins: [L('b@x.com', 1)] } });
    expect(await c.orchs.Home.autoTick()).toMatchObject({ acted: false });
    expect((await c.orchs.Office.autoTick()).acted).toBe(true);
  });

  test('D2: never during quiet hours: nothing starts and no notice; the first tick after them starts', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] } });
    c.clock.quiet = true;
    expect(await c.orchs.Home.autoTick()).toMatchObject({ acted: false, why: 'quiet hours' });
    expect(c.starts).toEqual([]);
    expect(c.notices).toEqual([]);
    c.clock.quiet = false;
    expect((await c.orchs.Home.autoTick()).acted).toBe(true);
    expect(c.starts).toHaveLength(1);
    expect(c.notices).toHaveLength(1);
  });

  test('edge 3: ticks while waiting start nothing and send no second notice that day', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] } });
    await c.orchs.Home.autoTick();
    c.clock.now += HOUR; await c.orchs.Home.autoTick();
    c.clock.now += HOUR; await c.orchs.Home.autoTick();
    expect(c.starts).toHaveLength(1);
    expect(c.notices).toHaveLength(1);
  });

  test('edge 3: a renewal that expired unclicked is restarted on the NEXT day, and the notice goes out again', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] } });
    await c.orchs.Home.autoTick();
    // nobody clicks: it ends expired at its ceiling
    c.clock.now += 8 * HOUR;
    c.state.Home.relogins = c.state.Home.relogins.map((r) => ({ ...r, phase: 'expired', finishedAt: c.clock.now }));
    await c.orchs.Home.autoTick();
    expect(c.starts).toHaveLength(1); // same day: held
    // the next calendar day
    c.clock.now = new Date(2026, 5, 16, 9, 0, 0).getTime();
    await c.orchs.Home.autoTick();
    expect(c.starts).toHaveLength(2);
    expect(c.notices).toHaveLength(2);
  });

  test('edge 4: wrong-account is restarted at once, twice a day at most; a third time waits for the next day', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] } });
    await c.orchs.Home.autoTick();
    const wrong = () => { c.state.Home.relogins = c.state.Home.relogins.map((r) => ({ ...r, phase: 'wrong-account', finishedAt: c.clock.now, error: 'approved as hilash' })); };
    for (let i = 0; i < 3; i++) { c.clock.now += 5 * 60 * 1000; wrong(); await c.orchs.Home.autoTick(); }
    expect(c.starts).toHaveLength(1 + WRONG_ACCOUNT_PER_DAY);
    // the third wrong-account of the day stays put; it is retried the next day
    c.clock.now = new Date(2026, 5, 16, 9, 0, 0).getTime();
    await c.orchs.Home.autoTick();
    expect(c.starts).toHaveLength(2 + WRONG_ACCOUNT_PER_DAY);
    // the notice is not repeated for a wrong-account restart on the same day
    expect(c.notices).toHaveLength(2);
  });

  test('edge 4: the wrong-account count survives a restart of the server (it is in the persisted state)', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] } });
    await c.orchs.Home.autoTick();
    c.clock.now += 60000;
    c.state.Home.relogins = c.state.Home.relogins.map((r) => ({ ...r, phase: 'wrong-account', finishedAt: c.clock.now }));
    await c.orchs.Home.autoTick();
    expect(c.autoStates.Home.wrong['Home|a@x.com']).toEqual({ day: dayKey(NOW), count: 1 });
    expect(c.autoStates.Home.noticeDay).toBe(dayKey(NOW));
  });

  test('edge 6: a machine under a usage freeze is not started; the notice says so; a manual renew still starts it', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] }, Office: { logins: [L('b@x.com', 1)], frozen: true } });
    await c.orchs.Home.autoTick();
    expect(c.starts.map((s) => s.machine)).toEqual(['Home']);
    expect(c.notices[0].message).toContain('Usage freeze, not started: Office.');
    const manual = await c.orchs.Home.renew({ force: true });
    expect(manual.started.map((s) => s.machine)).toContain('Office');
    expect(c.starts.map((s) => s.machine)).toContain('Office');
  });

  test('a notice that could not be sent is retried on the next tick (the day is not recorded)', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] } });
    let fail = true;
    const sent = [];
    const orch = createOrchestrator({
      self: { name: 'Home' }, local: { view: async () => ({ machine: 'Home', support: { ok: true }, logins: c.state.Home.logins, relogins: c.state.Home.relogins, canNotify: true, auto: true, frozen: false }), start: async (e) => ({ email: e }), deliver: async () => ({}), cancel: async () => ({}) },
      peers: () => [], callPeer: async () => ({ ok: true, status: 200, json: {} }), relay: { ensure: async () => [], status: () => [] },
      now: () => NOW, reads: createPeerReads(), log: () => {},
      autoState: { load: () => c.autoStates.Home, save: (o) => { c.autoStates.Home = o; } },
      notify: async (n) => { if (fail) throw new Error('no push device'); sent.push(n); },
    });
    c.state.Home.relogins = [R('a@x.com', 'waiting')];
    expect((await orch.autoTick()).notice.sent).toBe(false);
    expect(c.autoStates.Home.noticeDay).toBeUndefined();
    fail = false;
    expect((await orch.autoTick()).notice.sent).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------------------ restartListed (D5, edge 9)
test.describe('restartListed: the only write a link may do', () => {
  test('restarts a listed renewal with restart:false (an approved login is never wiped); another machine or email is refused', async () => {
    const calls = [];
    const orch = createOrchestrator({
      self: { name: 'Home' },
      local: {
        view: async () => ({ machine: 'Home', support: { ok: true }, logins: [L('a@x.com', 2)], relogins: [R('a@x.com', 'wrong-account')] }),
        start: async (email, opts) => { calls.push({ email, ...opts }); return { email, phase: 'waiting' }; }, deliver: async () => ({}), cancel: async () => ({}),
      },
      peers: () => [{ name: 'Office', url: 'http://office' }],
      callPeer: async () => ({ ok: true, status: 200, json: { support: { ok: true }, logins: [L('b@x.com', 2)], relogins: [R('b@x.com', 'expired')] } }),
      relay: { ensure: async () => [], status: () => [] }, now: () => NOW, reads: createPeerReads(), log: () => {},
    });
    await orch.restartListed({ machine: 'Home', email: 'A@x.com' });
    expect(calls).toEqual([{ email: 'A@x.com', restart: false }]);
    await expect(orch.restartListed({ machine: 'Home', email: 'zzz@x.com' })).rejects.toBeInstanceOf(NotListed);
    await expect(orch.restartListed({ machine: 'Nowhere', email: 'a@x.com' })).rejects.toBeInstanceOf(NotListed);
    await expect(orch.restartListed({ machine: 'Office', email: 'a@x.com' })).rejects.toBeInstanceOf(NotListed); // listed on Home, not Office
    await expect(orch.restartListed({ machine: 'Home' })).rejects.toBeInstanceOf(NotListed);
    expect(calls).toHaveLength(1);
  });

  test('review: a renewal still in flight or already installed is refused (a link cannot wipe an approved login)', async () => {
    for (const phase of ['waiting', 'delivered', 'verifying', 'installed']) {
      const calls = [];
      const orch = createOrchestrator({
        self: { name: 'Home' },
        local: {
          view: async () => ({ machine: 'Home', support: { ok: true }, logins: [L('a@x.com', 2)], relogins: [R('a@x.com', phase)] }),
          start: async (email, opts) => { calls.push({ email, ...opts }); return { email, phase: 'waiting' }; }, deliver: async () => ({}), cancel: async () => ({}),
        },
        peers: () => [], callPeer: async () => ({ ok: false, status: 500, json: {} }),
        relay: { ensure: async () => [], status: () => [] }, now: () => NOW, reads: createPeerReads(), log: () => {},
      });
      await expect(orch.restartListed({ machine: 'Home', email: 'a@x.com' }), phase).rejects.toBeInstanceOf(NotListed);
      expect(calls, phase).toHaveLength(0);
    }
  });
});

// ------------------------------------------------------------------------------------------ the Duet bridge (#817 meets #797)
// The bridge usually holds the SAME email as the host: every automatic path must keep the two logins apart.
test.describe("the Duet bridge is its own login to the actor and the link", () => {
  function solo({ logins = [], relogins = [], bridgeLogins = [], bridgeRelogins = [] }) {
    const calls = [];
    const saved = [{}];
    const notices = [];
    const orch = createOrchestrator({
      self: { name: "Home" },
      local: {
        view: async () => ({ machine: "Home", support: { ok: true }, logins, relogins, bridgeLogins, bridgeRelogins, canNotify: true, auto: true }),
        start: async (email, opts) => { calls.push({ email, ...opts }); return { email, phase: "waiting" }; },
        deliver: async () => ({}), cancel: async () => ({}),
      },
      peers: () => [], callPeer: async () => ({ ok: false, status: 500, json: {} }),
      relay: { ensure: async () => [], status: () => [] }, now: () => NOW, reads: createPeerReads(), log: () => {},
      autoState: { load: () => saved[0], save: (o) => { saved[0] = o; } },
      notify: async (n) => { notices.push(n); },
    });
    return { orch, calls, saved, notices };
  }

  test("the tick starts the host and the bridge each under its own target", async () => {
    const c = solo({ logins: [L("a@x.com", 3, { active: true })], bridgeLogins: [L("a@x.com", 3, { active: true })] });
    await c.orch.autoTick();
    expect(c.calls.map((x) => x.target || "host").sort()).toEqual(["bridge", "host"]);
  });

  test("a wrong-account bridge renewal is counted against the bridge, and the host is not restarted for it", async () => {
    const c = solo({
      logins: [L("a@x.com", 3, { active: true })], relogins: [R("a@x.com", "failed", { finishedAt: NOW })],
      bridgeLogins: [L("a@x.com", 3, { active: true })], bridgeRelogins: [R("a@x.com", "wrong-account", { finishedAt: NOW })],
    });
    await c.orch.autoTick();
    expect(c.calls).toEqual([{ email: "a@x.com", restart: false, target: "bridge" }]);
    expect(Object.keys(c.saved[0].wrong)).toEqual(["Home|bridge|a@x.com"]);
  });

  test("a link restart of the bridge row restarts the bridge; without the target it means the host", async () => {
    const c = solo({ relogins: [R("a@x.com", "installed")], bridgeRelogins: [R("a@x.com", "expired")] });
    await expect(c.orch.restartListed({ machine: "Home", email: "a@x.com" })).rejects.toBeInstanceOf(NotListed);
    await c.orch.restartListed({ machine: "Home", email: "a@x.com", target: "bridge" });
    expect(c.calls).toEqual([{ email: "a@x.com", restart: false, target: "bridge" }]);
  });

  test("the notice says which wait is the bridge", () => {
    const n = noticeDecision({ machines: [M("Home", [], [R("a@x.com", "waiting", { target: "bridge" })])], now: NOW });
    expect(n.message).toContain("Duet bridge on Home");
  });
});

// ------------------------------------------------------------------------------------------ the final review's findings (PR #813)
test.describe('the tick, after the final review', () => {
  test('it never binds a relay (a port it cannot bind would restart an attempt approved on another PC)', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 3)] }, Office: { logins: [L('b@x.com', 3)] } });
    await c.orchs.Home.autoTick();
    expect(c.starts).toHaveLength(2);
    expect(c.relayCalls).toEqual([]);
    await c.orchs.Home.overview(); // the page's own read is what binds
    expect(c.relayCalls.length).toBeGreaterThan(0);
  });

  test('an attempt that expired after midnight does not cost the new day: it was yesterday\'s try', async () => {
    const now = new Date(2026, 5, 16, 9, 0, 0, 0).getTime();
    const started = new Date(2026, 5, 15, 17, 0, 0, 0).getTime();
    const c = cluster({ Home: { logins: [L('a@x.com', 3)], relogins: [R('a@x.com', 'expired', { createdAt: started, finishedAt: started + 8 * HOUR })] } });
    c.clock.now = now;
    await c.orchs.Home.autoTick();
    expect(c.starts).toHaveLength(1);
  });

  test('a wrong-account approval is restarted even when that login is not itself within alertDays', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 20)], relogins: [R('a@x.com', 'wrong-account', { finishedAt: NOW - HOUR })] } });
    await c.orchs.Home.autoTick();
    expect(c.starts.map((s) => s.email)).toEqual(['a@x.com']);
  });

  test('nothing starts before the morning hour, whatever the quiet hours say', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 1)] } });
    for (const hour of [0, 7]) {
      c.clock.now = new Date(2026, 5, 16, hour, 30, 0, 0).getTime();
      expect(await c.orchs.Home.autoTick()).toMatchObject({ acted: false, why: 'before the morning hour' });
    }
    expect(c.starts).toEqual([]);
    c.clock.now = new Date(2026, 5, 16, MORNING_HOUR, 0, 0, 0).getTime();
    expect((await c.orchs.Home.autoTick()).acted).toBe(true);
    expect(c.starts).toHaveLength(1);
  });

  test('every start refused: it is logged, and ONE notice says so, without a link', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 3)], refuse: 'the claude command was not found' } });
    await c.orchs.Home.autoTick();
    c.clock.now += 5 * 60 * 1000;
    await c.orchs.Home.autoTick();
    expect(c.logs.filter((m) => /start refused on Home for a@x\.com: the claude command/.test(m)).length).toBeGreaterThan(0);
    expect(c.notices).toHaveLength(1);
    expect(c.notices[0]).toMatchObject({ problem: true, ceilingAt: 0, title: 'Claude logins could not start' });
    expect(c.notices[0].message).toContain('Home: a@x.com (the start was refused)');
    // it did not use up the day's notice: once a start works, the one with the click still goes out
    c.state.Home.refuse = null;
    c.clock.now += 5 * 60 * 1000;
    await c.orchs.Home.autoTick();
    expect(c.notices).toHaveLength(2);
    expect(c.notices[1]).toMatchObject({ problem: false, title: 'Claude logins need your click' });
  });

  test('every due login frozen: a notice goes out; nothing due: none', async () => {
    const c = cluster({ Home: { logins: [L('a@x.com', 3)], frozen: true } });
    await c.orchs.Home.autoTick();
    expect(c.starts).toEqual([]);
    expect(c.notices).toHaveLength(1);
    expect(c.notices[0].message).toContain('Home: a@x.com (usage freeze)');
    const d = cluster({ Home: { logins: [L('a@x.com', 20)], frozen: true } });
    await d.orchs.Home.autoTick();
    expect(d.notices).toEqual([]);
  });

  test('a waiting notice also names what could not start, and includeContent off names nothing', () => {
    const waiting = [M('Home', [], [R('a@x.com', 'waiting')])];
    const problems = [{ machine: 'Office', email: 'b@x.com', why: 'the start was refused' }];
    expect(noticeDecision({ machines: waiting, now: NOW, problems }).message).toContain('Could not start: Office: b@x.com');
    const quiet = noticeDecision({ machines: [M('Home', [])], now: NOW, problems, includeContent: false });
    expect(quiet.send).toBe(true);
    expect(quiet.message).not.toMatch(/b@x\.com|Office/);
  });
});
