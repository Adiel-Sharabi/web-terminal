// @ts-check
// #1034 - each Claude account's week over time and where its pace leads (lib/account-usage.js), and
// GET /api/account-usage over two real isolated servers. The numbers are the shapes seen on the
// fleet on 2026-12-30: two accounts, windows ending at different moments of the week, sessions
// that re-render an old percentage, and sessions that still report the account before a switch.
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib/account-usage');
const { startServer, bearer } = require('./supervisor-rig');

const { HOUR, WEEK } = lib;
const NOW = Date.UTC(2026, 11, 30, 10, 0, 0);
const RESET_A = Date.UTC(2027, 0, 5, 14, 0, 0);
const RESET_B = Date.UTC(2027, 0, 3, 2, 0, 0);
const p = (hoursAgo, pct, reset = RESET_A, account) => ({ at: NOW - hoursAgo * HOUR, reset, pct, ...(account ? { account } : {}) });
const machine = (over) => ({ name: 'M', state: 'ok', account: null, saved: [], points: [], seen: [], ...over });
const view = (machines, now = NOW) => lib.buildView({ machines: machines.map(machine), now });
const of = (v, key) => v.accounts.find((a) => a.key === key);
const pace = (a, h) => a.paces.find((x) => (h === 'week' ? x.week : x.hours === h && !x.week));

test.describe('account usage rules (#1034)', () => {
  test('the recorder keeps a rise and a first proof of the account, never a re-render or a lower number', () => {
    const r = lib.createRecorder([], NOW);
    expect(r.note(p(5, 10))).toMatchObject({ pct: 10 });
    expect(r.note(p(4, 10))).toBeNull();
    expect(r.note(p(3, 7))).toBeNull();
    expect(r.note(p(2, 10, RESET_A, 'a@x.test'))).toMatchObject({ account: 'a@x.test' });
    expect(r.note(p(1, 10, RESET_A, 'a@x.test'))).toBeNull();
    expect(r.note(p(1, 11))).toMatchObject({ pct: 11 });
    expect(r.points().map((x) => x.pct)).toEqual([10, 10, 11]);
    expect(r.seen(), 'a reading that stores nothing still says when the window was last seen').toEqual([{ reset: RESET_A, at: NOW - HOUR }]);
    // Another account's window beside it is judged by itself.
    expect(r.note(p(1, 3, RESET_B))).toMatchObject({ pct: 3 });
  });

  test('what is not a reading is refused: no number, over 100, a window already over or more than a week away', () => {
    for (const bad of [null, 'x', {}, { ...p(1, 10), pct: '10' }, p(1, 101), p(1, -1), p(1, 5, NOW - 2 * HOUR), p(1, 5, NOW + 9 * 24 * HOUR), { ...p(1, 5), at: NaN }]) {
      expect(lib.cleanPoint(bad)).toBeNull();
    }
    expect(lib.cleanPoint({ ...p(1, 5), account: 'two words <b>', extra: 1 })).toEqual(p(1, 5));
  });

  test('stored points come back the same, and old ones are dropped', () => {
    const r = lib.createRecorder([p(30 * 24, 50, NOW - 29 * 24 * HOUR), p(5, 10), p(2, 12)], NOW);
    expect(r.points().map((x) => x.pct)).toEqual([10, 12]);
    expect(r.note(p(1, 12))).toBeNull();
  });

  test('#974 a session still reporting the account before a switch is counted for THAT account', () => {
    // M moved to a@x.test; one of its sessions goes on reporting b@x.test's window, with fresh times.
    const v = view([{ account: 'a@x.test', saved: ['a@x.test', 'b@x.test'],
      points: [p(20, 40, RESET_B, 'b@x.test'), p(3, 12, RESET_A, 'a@x.test'), p(0.1, 43, RESET_B)] }]);
    expect(of(v, 'a@x.test')).toMatchObject({ used: 12, reset: RESET_A, on: ['M'] });
    expect(of(v, 'b@x.test')).toMatchObject({ used: 43, reset: RESET_B, on: [] });
  });

  test('machines are merged: the running maximum wins over a late, lower number', () => {
    const v = view([{ name: 'M1', points: [p(3, 13, RESET_A, 'a@x.test')] }, { name: 'M2', points: [p(6, 9), p(0.5, 12)] }]);
    expect(of(v, 'a@x.test')).toMatchObject({ used: 13, series: [[NOW - 6 * HOUR, 9], [NOW - 3 * HOUR, 13]] });
  });

  test('a window nobody proved is the account whose weeks end at the same moment; else it is unidentified', () => {
    const lastWeek = RESET_A - WEEK;
    const v = view([{ points: [p(24, 94, lastWeek), p(2, 13, RESET_A, 'a@x.test'), p(1, 43, RESET_B)] }]);
    expect(of(v, 'a@x.test').last).toEqual({ used: 94, reset: lastWeek });
    const other = v.accounts.find((a) => a.account === null);
    expect(other).toMatchObject({ used: 43, reset: RESET_B });
    expect(v.advice.use, 'an unidentified account is never advised').toBeNull();
  });

  test('one machine that files a window wrongly is outvoted', () => {
    const good = { points: [p(2, 13, RESET_A, 'a@x.test')] };
    expect(view([{ name: 'M1', points: [p(5, 9, RESET_A, 'b@x.test')] }, { ...good, name: 'M2' }, { ...good, name: 'M3' }]).accounts.map((a) => a.key)).toEqual(['a@x.test']);
  });

  test('the first proof of a moment of the week stands: a session left on the old account never takes its window', () => {
    // A login changed outside the server: a session still on A "proves" A's window for B.
    const r = lib.createRecorder([], NOW);
    r.note(p(9, 40, RESET_A, 'a@x.test'));
    expect(r.note(p(1, 41, RESET_A, 'b@x.test'))).toEqual(p(1, 41));
    // ...and A's NEXT window, after its week turned over.
    expect(r.note({ at: RESET_A + HOUR, reset: RESET_A + WEEK, pct: 4, account: 'b@x.test' }).account).toBeUndefined();
    // A file or a peer that holds both: between equals the earlier proof.
    const wrong = { name: 'M1', points: [p(1, 41, RESET_A, 'b@x.test'), p(5, 7, RESET_B, 'b@x.test')] };
    const v = view([wrong, { name: 'M2', points: [p(9, 40, RESET_A, 'a@x.test')] }]);
    expect(of(v, 'a@x.test')).toMatchObject({ used: 41, reset: RESET_A });
    expect(of(v, 'b@x.test')).toMatchObject({ used: 7, reset: RESET_B });
  });

  test('a point from a clock that runs ahead is not a reading of now', () => {
    const v = view([{ points: [p(2, 13, RESET_A, 'a@x.test'), { at: NOW + 4 * 24 * HOUR, reset: RESET_A + WEEK, pct: 1, account: 'a@x.test' }] }]);
    expect(of(v, 'a@x.test')).toMatchObject({ used: 13, reset: RESET_A });
  });

  test('"last week" is the week before the one shown, never an older one', () => {
    const v = view([{ points: [{ at: RESET_A - 2 * WEEK - HOUR, reset: RESET_A - 2 * WEEK, pct: 88, account: 'a@x.test' }, p(2, 13)] }]);
    expect(of(v, 'a@x.test').last).toBeNull();
  });

  test('a pace is what was used in the last hours; the forecast says when it runs out, or what is left', () => {
    // 24 h into the window: 10 at 6 h ago, 20 now. 100 h to go.
    const reset = NOW + 100 * HOUR;
    const a = of(view([{ points: [p(20, 8, reset, 'b@x.test'), p(6, 8, reset, 'b@x.test'), ...[9, 10, 11, 12, 13, 14, 15, 16].map((v, i) => p(5.5 - i * 0.2, v, reset)), ...[17, 18, 19, 20].map((v, i) => p(0.9 - i * 0.2, v, reset))] }]), 'b@x.test');
    expect(a.needPerHour).toBe(0.8);
    expect(pace(a, 1)).toMatchObject({ gained: 4, perHour: 4, verdict: 'out', emptyAt: NOW + 20 * HOUR, rough: false });
    expect(pace(a, 6)).toMatchObject({ gained: 12, perHour: 2, verdict: 'out', emptyAt: NOW + 40 * HOUR });
    expect(pace(a, 24), 'the readings do not reach back 24 h: unknown, never a guess').toMatchObject({ gained: null, verdict: null, emptyAt: null });
    expect(pace(a, 'week'), 'the whole week so far is always known').toMatchObject({ gained: 20, hours: 68, verdict: 'spare' });
    // Nothing used in the last 2 hours is a pace of zero: all that is left goes unused.
    const idle = of(view([{ points: [p(20, 8, reset, 'a@x.test'), p(5, 20, reset)] }]), 'a@x.test');
    expect(pace(idle, 2)).toMatchObject({ gained: 0, perHour: 0, atReset: 20, emptyAt: null, verdict: 'spare', rough: true });
  });

  test('a jump of several points is spread over the gap nobody reported in, not charged to the moment it was seen', () => {
    const reset = NOW + 100 * HOUR;
    // 34 at 16 h ago, then silence, 42 an hour ago (Office-Tests, 2026-12-30).
    const a = of(view([{ points: [p(16, 34, reset, 'a@x.test'), p(1, 42, reset)] }]), 'a@x.test');
    expect(pace(a, 3).gained).toBeCloseTo(1.1, 1);
    expect(pace(a, 6).perHour).toBeCloseTo(0.45, 1);
    // Single steps are what was seen, and stay where they were seen.
    const live = of(view([{ points: [p(16, 41, reset, 'a@x.test'), p(1, 42, reset)] }]), 'a@x.test');
    expect(pace(live, 3).gained).toBe(1);
  });

  test('a window younger than the pace is measured from its start', () => {
    const reset = NOW + WEEK - 4 * HOUR;
    const a = of(view([{ points: [p(3.9, 1, reset, 'a@x.test'), p(1, 8, reset)] }]), 'a@x.test');
    expect(pace(a, 24)).toMatchObject({ gained: 8, perHour: 2, verdict: 'out' });
  });

  test('forecast edges: spent now, exactly full, and just under the spare line', () => {
    const f = (used, perHour) => lib.forecast({ used, reset: NOW + 10 * HOUR, now: NOW, perHour });
    expect(f(100, 0)).toMatchObject({ verdict: 'out', emptyAt: NOW });
    expect(f(50, 5)).toMatchObject({ verdict: 'out', emptyAt: NOW + 10 * HOUR, atReset: 100 });
    expect(f(50, 4.5)).toMatchObject({ verdict: 'even', emptyAt: null, atReset: 95 });
    expect(f(50, 1)).toMatchObject({ verdict: 'spare', atReset: 60 });
  });

  test('a week that turned over with nothing run since: nothing used, the next reset assumed and said so', () => {
    const v = view([{ saved: ['a@x.test'], points: [{ at: RESET_B - HOUR, reset: RESET_B, pct: 88, account: 'a@x.test' }] }], RESET_B + 3 * HOUR);
    expect(of(v, 'a@x.test')).toMatchObject({ used: 0, assumed: true, reset: RESET_B + WEEK, readAt: null, paces: [], last: { used: 88 } });
  });

  test('a saved account never seen is listed with no reading, never as 0%', () => {
    expect(of(view([{ saved: ['c@x.test'] }]), 'c@x.test')).toMatchObject({ used: null, reset: null, paces: [] });
  });

  test('new work goes to the account that must be used fastest; one that runs out first is named', () => {
    // B: 57 left over 88 h, nothing used for 30 h. A: 94 left over 148 h. B's is lost sooner.
    let v = view([{ points: [p(19, 6, RESET_A, 'a@x.test'), p(30, 43, RESET_B, 'b@x.test')] }]);
    expect(v.advice).toEqual({ use: 'b@x.test', ease: [], spent: [] });
    // B now burns 24 points a day: it runs out first, so the work goes to A.
    v = view([{ points: [p(19, 1, RESET_A, 'a@x.test'), p(26, 43, RESET_B, 'b@x.test'), p(1, 67, RESET_B)] }]);
    expect(v.advice).toEqual({ use: 'a@x.test', ease: ['b@x.test'], spent: [] });
    // The first point of a new week is a high pace of 1%: no reason to leave an account that is 99% free.
    const fresh = NOW + WEEK - HOUR / 3;
    v = view([{ points: [p(0.1, 1, fresh, 'a@x.test'), p(30, 43, RESET_B, 'b@x.test')] }]);
    expect(pace(of(v, 'a@x.test'), 24)).toMatchObject({ verdict: 'out', rough: true });
    expect(v.advice).toMatchObject({ ease: [], spent: [] });
    // Hardly anything left is its own word: it need not be running out.
    v = view([{ points: [p(30, 96, RESET_B, 'b@x.test'), p(19, 6, RESET_A, 'a@x.test')] }]);
    expect(v.advice).toEqual({ use: 'a@x.test', ease: [], spent: ['b@x.test'] });
    // One account alone: nothing to choose.
    expect(view([{ points: [p(30, 43, RESET_B, 'b@x.test')] }]).advice.use).toBeNull();
  });
});

test.describe('GET /api/account-usage (#1034)', () => {
  test.setTimeout(90000);
  const login = (home, email) => {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'at', refreshToken: `rt-${email}`, expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + 30 * 24 * 3600e3 } }));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: `u-${email}`, emailAddress: email, organizationUuid: `o-${email}`, organizationName: 'Org' } }));
  };
  const status = (sid, apiMs, pct, resetMs) => ({ data: {
    session_id: sid, model: { id: 'claude-x', display_name: 'X' }, cost: { total_cost_usd: 1, total_api_duration_ms: apiMs },
    rate_limits: { seven_day: { used_percentage: pct, resets_at: Math.floor(resetMs / 1000) } },
  } });
  const setUp = (name, peers, email) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wt-1034-${name}-`));
    const home = path.join(dir, 'home');
    login(home, email);
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: name, cluster: peers.map((x) => ({ name: `${x.name} (as we call it)`, url: x.url })), claudeAccountAutoSwitch: { enabled: true, switchAtPct: 100 } }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: '1034', created: Date.now(), expires: Date.now() + 3600e3 } }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify(Object.fromEntries(peers.map((x) => [x.url, { token: x.token, name: x.name, authenticated: Date.now() }]))));
    fs.writeFileSync(path.join(dir, 'autoswitch.json'), JSON.stringify({ activeKey: `${email}|Org`, switchedAt: Date.now() - 3600e3 }));
    return { dir, token, env: { WT_CLAUDE_ACCOUNT_HOME: home, WT_ACCOUNT_SWITCH_FILE: path.join(dir, 'autoswitch.json'), WT_ACCOUNT_USAGE_TTL_MS: '500', WT_RETRO_DIR: path.join(dir, 'retro') } };
  };

  test('two servers: readings are merged by account, a peer that stops keeps its history, a restart keeps this one\'s, and no token leaves', async () => {
    const hour = Math.ceil(Date.now() / 3600e3) * 3600e3;
    const resetA = hour + 100 * 3600e3, resetB = hour + 40 * 3600e3;
    const portB = 18060 + Math.floor(Math.random() * 40), portA = portB + 50;
    const b = setUp('Beta', [], 'b@x.test');
    const a = setUp('Alpha', [{ name: 'Beta', url: `http://127.0.0.1:${portB}`, token: b.token }], 'a@x.test');
    // Beta's first run: the readings it still remembers start the history.
    fs.writeFileSync(path.join(b.dir, 'metrics.json'), JSON.stringify({ old: { sevenD: 30, sevenDResetAt: resetB, ts: Date.now() - 7 * 3600e3 }, older: { sevenD: 50, sevenDResetAt: resetB - WEEK, ts: resetB - WEEK - 10 * 3600e3 } }));
    const [sb, sa] = await Promise.all([startServer(b.dir, portB, '1034b', b.env), startServer(a.dir, portA, '1034a', a.env)]);
    let again = null;
    try {
      const cb = await bearer(sb.base, b.token), ca = await bearer(sa.base, a.token);
      expect((await (await ca.get('/api/version')).json()).capabilities).toContain('account-usage');
      for (const [ctx, sid, pct, reset] of [[cb, 'sb', 43, resetB], [ca, 'sa', 13, resetA]]) {
        await ctx.post('/api/claude-status', status(sid, 1000, pct, reset));
        await ctx.post('/api/claude-status', status(sid, 1100, pct, reset)); // its counter grew: proves the login
      }
      await ca.post('/api/claude-status', status('late', 5, 41, resetB)); // Alpha's session still on Beta's account
      const v = await (await ca.get('/api/account-usage')).json();
      expect(v.accounts.map((x) => [x.key, x.used, x.on])).toEqual([['a@x.test', 13, ['Alpha']], ['b@x.test', 43, ['Beta']]]);
      expect(v.accounts[1].series.map((s) => s[1]), 'the remembered reading starts the graph; a late lower one adds nothing').toEqual([30, 43]);
      expect(v.accounts[1].paces.find((x) => x.hours === 6 && !x.week).gained, '13 points spread over the 7 h between two readings').toBeCloseTo(11.1, 0);
      // #1021: building a retrospective first records the hours, from every machine's points - all of them,
      // also with a log that already reaches this hour (the peer may not have answered when it was written)
      fs.writeFileSync(path.join(a.dir, 'account-week.jsonl'), `${JSON.stringify({ t: hour - 3600e3, account: 'a@x.test', used: 1, reset: resetA })}\n`);
      await ca.post('/api/usage/retro/run');
      const hours = fs.readFileSync(path.join(a.dir, 'account-week.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(hours.filter((r) => r.account === 'b@x.test').length, 'the peer\'s 7 h old reading fills the hours since').toBeGreaterThanOrEqual(6);
      expect(hours.filter((r) => r.account === 'b@x.test' && r.used === 50).length, 'a week that ended five days ago is worked out too').toBeGreaterThan(0);
      expect(hours.every((r) => r.t % 3600e3 === 0 && r.t <= Date.now())).toBe(true);
      expect(v.machines).toEqual([{ name: 'Alpha', state: 'ok', account: 'a@x.test' }, { name: 'Beta', state: 'ok', account: 'b@x.test' }]);
      expect(Array.isArray(v.share)).toBe(true);
      expect(JSON.stringify(v)).not.toMatch(/accessToken|refreshToken|rt-/);
      const anon = await bearer(sa.base, 'nope');
      for (const u of ['/api/account-usage', '/api/account-usage/local']) expect((await anon.get(u)).status()).toBe(401);

      await sb.stop();
      await new Promise((r) => setTimeout(r, 600)); // the view's own cache
      const down = await (await ca.get('/api/account-usage')).json();
      expect(down.machines[1]).toMatchObject({ name: 'Beta', state: 'down' });
      expect(down.accounts[1]).toMatchObject({ key: 'b@x.test', used: 43 });

      await sa.stop();
      again = await startServer(a.dir, portA, '1034a2', a.env);
      const local = await (await (await bearer(again.base, a.token)).get('/api/account-usage/local')).json();
      expect(local.points.some((x) => x.pct === 13 && x.account === 'a@x.test')).toBe(true);
    } finally {
      await Promise.all([sb.stop(), sa.stop(), again && again.stop()]);
      for (const d of [a.dir, b.dir]) fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

test.describe('the hourly rows and a week\'s points (#1021)', () => {
  const at = (hoursAgo) => NOW - hoursAgo * HOUR;
  const points = [p(5, 10, RESET_A, 'a@x.test'), p(3, 14), p(1, 15), p(2, 40, RESET_B)];

  test('one row an hour for a proven window: the highest reading as of that hour, none before the first', () => {
    const rows = lib.hourlyRows({ machines: [machine({ points })], from: at(7), to: NOW });
    expect(rows.map((r) => [(NOW - r.t) / HOUR, r.account, r.used])).toEqual(
      [[5, 'a@x.test', 10], [4, 'a@x.test', 10], [3, 'a@x.test', 14], [2, 'a@x.test', 14], [1, 'a@x.test', 15], [0, 'a@x.test', 15]]);
    expect(rows.every((r) => r.reset === RESET_A), 'a window nobody proved has no row').toBe(true);
    expect(lib.hourlyRows({ machines: [machine({ points })], from: at(1), to: NOW }).map((r) => r.t)).toEqual([NOW]);
  });

  test('a window\'s last hour and the week\'s last hour are counted', () => {
    const reset = at(2), ends = [p(5, 60, reset, 'a@x.test'), { at: reset - 60e3, reset, pct: 80 }];
    const rows = lib.hourlyRows({ machines: [machine({ points: ends })], from: at(7), to: NOW });
    expect(rows.map((r) => [(NOW - r.t) / HOUR, r.used]), 'the hour of the reset carries what it ended at, and none after').toEqual([[5, 60], [4, 60], [3, 60], [2, 80]]);
    // a window that began with the week and ends with it: its only row is the one at the week's end
    const from = reset - 3 * 24 * HOUR, to = from + WEEK;
    expect(lib.weekGains([{ t: to, account: 'a@x.test', used: 25, reset: to }], from, to), 'the row at the week\'s end is in the week').toEqual([{ account: 'a@x.test', gained: 25, used: 25 }]);
  });

  test('a window that ended inside the week says nothing of where the account stood at its end', () => {
    const from = at(10 * 24), to = from + WEEK, old = from + 2 * 24 * HOUR;
    const rows = [{ t: from, account: 'a@x.test', used: 40, reset: old }, { t: old, account: 'a@x.test', used: 55, reset: old }];
    expect(lib.weekGains(rows, from, to)).toEqual([{ account: 'a@x.test', gained: 15, used: null }]);
  });

  test('a log that begins after the week did gives no figure for a window begun inside it', () => {
    const from = at(10 * 24), to = from + WEEK, next = from + 9 * 24 * HOUR;
    const rows = [{ t: from + 3 * 24 * HOUR, account: 'a@x.test', used: 12, reset: next }];
    expect(lib.weekGains(rows, from, to)).toEqual([{ account: 'a@x.test', gained: null, used: 12 }]);
    expect(lib.weekGains([{ t: from, account: 'b@x.test', used: 3, reset: from + 24 * HOUR }, ...rows], from, to)[0].gained, 'recorded from the start: the whole of it').toBe(12);
  });

  test('a week counts each window from where it stood when the week began', () => {
    const from = at(10 * 24), to = from + WEEK, old = from + 2 * 24 * HOUR, next = old + WEEK;
    const row = (t, used, reset, account = 'a@x.test') => ({ t, account, used, reset });
    const rows = [row(from - HOUR, 60, old), row(from, 62, old), row(from + HOUR, 70, old), row(old + HOUR, 3, next), row(old + 2 * HOUR, 9, next)];
    expect(lib.weekGains(rows, from, to)).toEqual([{ account: 'a@x.test', gained: 17, used: 9 }]);
    expect(lib.weekGains(rows.slice(2), from, to), 'what it stood at is not recorded: no figure, not a part of one')
      .toEqual([{ account: 'a@x.test', gained: null, used: 9 }]);
    expect(lib.weekGains([row(from + HOUR, 1, old), row(from + 2 * HOUR, 5, old)], from, to)[0].gained).toBe(5);
    expect(lib.weekGains([row(from - HOUR, 60, from - 1), row(to + HOUR, 5, to + 2 * WEEK)], from, to), 'neither window touches the week').toEqual([]);
  });
});

test.describe('working the hours over again (#1021)', () => {
  const row = (t, used, account = 'a@x.test') => ({ t, account, used, reset: RESET_A });

  test('only a new hour or a higher number is written again', () => {
    const had = [row(NOW - HOUR, 10), row(NOW - HOUR, 12)];
    expect(lib.newRows(had, [row(NOW - HOUR, 11), row(NOW - HOUR, 12), row(NOW - HOUR, 13), row(NOW, 9)])).toEqual([row(NOW - HOUR, 13), row(NOW, 9)]);
  });
});
