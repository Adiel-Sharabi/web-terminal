// #764 - the HTTP face of the Claude login renewal: /api/claude-account/relogin* and the page
// /claude-logins. The renewal itself (the login process, the callback, the test request, the
// install) is proven with a fake claude in claude-relogin.spec.js and the relay and the cluster
// rules in claude-relogin-relay-cluster.spec.js; this file proves what only a running server can:
//  - every route sits behind auth, and the capability is advertised;
//  - a bad request is a 400, a refusal a 409, and nothing a caller names reaches another host;
//  - no response, and no push, carries a token;
//  - the daily notice reaches the ONE ntfy path, once a day.
// Nothing here starts a real `claude auth login`: the suite server is only sent requests that are
// refused before a login would start, and the isolated server is pointed at a claude that does
// not exist.
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx } = require('./test-helpers');
const { startServer, bearer } = require('./supervisor-rig');
const { slugFor } = require('../lib/claude-relogin');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DAY = 24 * 3600 * 1000;
const ACCOUNT = (k, days) => ({
  oauth: { accessToken: `access-${k}-secret`, refreshToken: `refresh-${k}-secret`, expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + days * DAY, subscriptionType: 'max' },
  account: { accountUuid: `uuid-${k}`, organizationUuid: `org-${k}`, emailAddress: `${k}@example.com`, organizationName: `${k} org` },
});
const A = ACCOUNT('a', 20);
const B = ACCOUNT('b', 3.5);

/** [A] is logged in on this home and [B] is a saved login: the two shapes a machine holds. */
function seedHome(home) {
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ mcpOAuth: { x: 1 }, claudeAiOauth: A.oauth }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 1, oauthAccount: A.account }, null, 2) + '\n');
  const store = path.join(home, '.config', 'web-terminal', 'claude-accounts');
  fs.mkdirSync(path.join(store, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(store, 'b@example.com.json'),
    JSON.stringify({ savedAt: new Date().toISOString(), claudeAiOauth: B.oauth, oauthAccount: B.account }));
  return store;
}
const reloginDirs = (store) => fs.readdirSync(store).filter((n) => n.startsWith('relogin-'));

const CODE = 'abcdefgh12345678';
const STATE = 'stateXYZ-98765';

// ---- the suite's own server ----------------------------------------------------------------

test.describe('/api/claude-account/relogin on the suite server', () => {
  const home = process.env.WT_CLAUDE_ACCOUNT_HOME;
  let ctx;
  test.beforeAll(async () => { ctx = await authCtx(); });
  test.afterAll(async () => { await ctx.dispose(); });
  test.beforeEach(() => {
    expect(home, 'playwright.config.js sets WT_CLAUDE_ACCOUNT_HOME').toBeTruthy();
    seedHome(home);
  });

  test('every route and the page need auth, and the capability is advertised', async () => {
    const anon = await pwRequest.newContext({ baseURL: BASE });
    const routes = [
      ['get', '/api/claude-account/relogin'],
      ['get', '/api/claude-account/relogin/overview'],
      ['post', '/api/claude-account/relogin/start'],
      ['post', '/api/claude-account/relogin/deliver'],
      ['post', '/api/claude-account/relogin/cancel'],
      ['post', '/api/claude-account/relogin/renew'],
      ['post', '/api/claude-account/relogin/alert-check'],
      ['get', '/claude-logins'],
    ];
    for (const [method, url] of routes) {
      const r = await anon[method](url, { data: method === 'post' ? { email: 'a@example.com' } : undefined, maxRedirects: 0 });
      expect([401, 302], `${method} ${url} answered ${r.status()}`).toContain(r.status());
    }
    await anon.dispose();
    const version = await (await ctx.get('/api/version')).json();
    expect(version.capabilities).toContain('claude-relogin');
  });

  test('the machine view lists the logins with their deadlines and never a token', async () => {
    const bodies = [];
    const r = await ctx.get('/api/claude-account/relogin');
    expect(r.status()).toBe(200);
    expect(r.headers()['cache-control']).toContain('no-store');
    bodies.push(await r.text());
    const v = JSON.parse(bodies[0]);
    expect(typeof v.machine).toBe('string');
    expect(typeof v.support.ok).toBe('boolean');
    expect(v.relogins).toEqual([]);
    // #817: under WT_TEST only WT_BRIDGE_HOME names a bridge - never this machine's real one.
    expect(v.bridgeLogins).toEqual([]);
    expect(v.config).toHaveProperty('alert', false);
    expect(v.logins.map((l) => [l.email, l.active])).toEqual([['a@example.com', true], ['b@example.com', false]]);
    const b = v.logins.find((l) => l.email === 'b@example.com');
    expect(b.daysLeft).toBeGreaterThan(3.3);
    expect(b.daysLeft).toBeLessThan(3.6);
    expect(typeof b.refreshExpiresAt).toBe('number');

    const ov = await ctx.get('/api/claude-account/relogin/overview');
    expect(ov.status()).toBe(200);
    bodies.push(await ov.text());
    const o = JSON.parse(bodies[1]);
    expect(o.machines[0]).toMatchObject({ name: o.self, reachable: true });
    expect(o.machines[0].logins.map((l) => l.email)).toEqual(['a@example.com', 'b@example.com']);
    expect(o.relay).toEqual([]);
    for (const text of bodies) expect(text).not.toMatch(/secret|refresh-|access-/);
  });

  test('the page is served, without a cache', async () => {
    const r = await ctx.get('/claude-logins');
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain('text/html');
    expect(r.headers()['cache-control']).toContain('no-store');
    expect(await r.text()).toContain('/api/claude-account/relogin/');
  });

  test('a request that is not well formed is a 400, and nothing is started', async () => {
    const store = path.join(home, '.config', 'web-terminal', 'claude-accounts');
    const post = (route, data) => ctx.post(`/api/claude-account/relogin/${route}`, { data });
    const cases = [
      ['start', {}], ['start', { email: 'not an address' }], ['start', { email: 'a@example.com; calc.exe' }],
      ['start', { email: 'a'.repeat(300) + '@example.com' }], ['start', { email: ['a@example.com'] }],
      ['start', { email: 'a@example.com', restart: 'yes' }],
      ['deliver', { email: 'a@example.com' }],
      ['deliver', { email: 'a@example.com', code: 'short', state: STATE }],
      ['deliver', { email: 'a@example.com', code: CODE, state: 'has space and ?&=' }],
      ['deliver', { email: 'a@example.com', code: CODE + '/../../x', state: STATE }],
      ['deliver', { email: 'bad', code: CODE, state: STATE }],
      ['cancel', { email: 'bad' }], ['cancel', { email: 'a@example.com', machine: 7 }], ['cancel', { email: 'a@example.com', machine: '' }],
      ['renew', { only: 'a@example.com' }], ['renew', { only: [1] }], ['renew', { only: [{ machine: 5 }] }],
      ['renew', { only: [{ email: 7 }] }], ['renew', { force: 'yes' }], ['renew', { only: Array(51).fill({}) }],
    ];
    for (const [route, data] of cases) {
      const r = await post(route, data);
      expect(r.status(), `${route} ${JSON.stringify(data).slice(0, 80)}`).toBe(400);
      expect((await r.json()).error).toEqual(expect.any(String));
    }
    expect(reloginDirs(store)).toEqual([]);
  });

  test('a login nobody started is refused with a 409, and extra keys change nothing', async () => {
    // A listener on a port nothing recorded: if the server named it, it would be asked.
    let asked = 0;
    const bait = http.createServer((q, s) => { asked += 1; s.end('x'); });
    await new Promise((res) => bait.listen(0, '127.0.0.1', res));
    const port = bait.address().port;
    try {
      const plain = await ctx.post('/api/claude-account/relogin/deliver', { data: { email: 'a@example.com', code: CODE, state: STATE } });
      const sneaky = await ctx.post('/api/claude-account/relogin/deliver', {
        data: { email: 'a@example.com', code: CODE, state: STATE, port, host: '127.0.0.1', path: '/callback', url: `http://127.0.0.1:${port}/` },
      });
      expect(plain.status()).toBe(409);
      expect(sneaky.status()).toBe(409);
      expect((await sneaky.json()).error).toBe((await plain.json()).error);
      expect(asked).toBe(0);
      const c = await ctx.post('/api/claude-account/relogin/cancel', { data: { email: 'a@example.com' } });
      expect(c.status()).toBe(200); // nothing in progress: nothing to cancel, said plainly
      expect(await c.json()).toBeNull();
    } finally { bait.close(); }
  });

  test('cancel of a machine that is not in the cluster is a 404, not a server error', async () => {
    const r = await ctx.post('/api/claude-account/relogin/cancel', { data: { email: 'a@example.com', machine: 'no-such-machine' } });
    expect(r.status()).toBe(404);
    expect((await r.json()).error).toBe('no such machine');
  });
});

// ---- an isolated server: a claude that does not exist, a push sink, a home of its own --------

test.describe('/api/claude-account/relogin on an isolated server', () => {
  test.setTimeout(120000);
  let dir; let home; let store; let srv; let ctx;

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-764-'));
    home = path.join(dir, 'home');
    store = seedHome(home);
    // #817: a user profile that HOLDS a bridge login at the default place, which a test server must not read.
    const profile = path.join(dir, 'profile');
    const realLike = path.join(profile, '.wt-bridge', 'claude-home');
    fs.mkdirSync(realLike, { recursive: true });
    fs.writeFileSync(path.join(realLike, '.credentials.json'), JSON.stringify({ claudeAiOauth: A.oauth }));
    fs.writeFileSync(path.join(realLike, '.claude.json'), JSON.stringify({ oauthAccount: A.account }));
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'rig-764', relogin: { alert: true } }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: '764-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    srv = await startServer(dir, 17900 + Math.floor(Math.random() * 50), '764', {
      WT_CLAUDE_ACCOUNT_HOME: home, WT_NTFY_TEST: '1', USERPROFILE: profile, HOME: profile, WT_BRIDGE_HOME: '',
      WT_RELOGIN_ALERT_FILE: path.join(dir, 'alert-day.json'),
      // A path that does not exist: the machine "has no claude", so no login can ever start here.
      WT_RELOGIN_COMMAND: JSON.stringify([path.join(dir, 'no-such-dir', 'claude.exe')]),
    });
    ctx = await bearer(srv.base, token);
  });
  test.afterAll(async () => {
    if (ctx) await ctx.dispose();
    if (srv) await srv.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a machine that cannot renew says why: start is a 409 and renew starts nothing', async () => {
    const view = await (await ctx.get('/api/claude-account/relogin')).json();
    expect(view.machine).toBe('rig-764');
    expect(view.support.ok).toBe(false);
    expect(view.support.reason).toEqual(expect.any(String));
    expect(view.config.alert).toBe(true);
    expect(view.bridgeLogins).toEqual([]); // no WT_BRIDGE_HOME under WT_TEST = no bridge, whatever the profile holds

    const start = await ctx.post('/api/claude-account/relogin/start', { data: { email: 'b@example.com' } });
    expect(start.status()).toBe(409);
    expect((await start.json()).error).toBe(view.support.reason);

    // B is within the window: it would be planned, were this machine able to renew it.
    const renew = await ctx.post('/api/claude-account/relogin/renew', { data: { force: true } });
    expect(renew.status()).toBe(200);
    expect(await renew.json()).toMatchObject({ started: [] });
    expect(reloginDirs(store)).toEqual([]);

    const ov = await (await ctx.get('/api/claude-account/relogin/overview')).json();
    expect(ov.machines).toHaveLength(1);
    expect(ov.machines[0]).toMatchObject({ name: 'rig-764', reachable: true, supported: false });
    expect(ov.relay).toEqual([]);
  });

  test('the daily notice goes out once, to the one push path, and carries no token', async () => {
    const sink = async () => (await (await ctx.get('/api/push/ntfy-test-sink')).json()).items.filter((i) => i.kind === 'claude-relogin');
    expect(await sink()).toEqual([]);

    const first = await ctx.post('/api/claude-account/relogin/alert-check');
    expect(first.status()).toBe(200);
    expect(await first.json()).toMatchObject({ sent: true, due: 1 });
    const pushed = await sink();
    expect(pushed).toHaveLength(1);
    expect(pushed[0].title).toBe('Claude logins need renewing');
    expect(pushed[0].message).toContain('rig-764: b@example.com in 3 days');
    expect(pushed[0].message).not.toContain('a@example.com'); // 20 days out: not due
    expect(JSON.stringify(pushed)).not.toMatch(/secret|refresh-|access-/);

    const second = await ctx.post('/api/claude-account/relogin/alert-check');
    expect(await second.json()).toEqual({ sent: false, due: 1 });
    expect(await sink()).toEqual([]);
  });

  // #848: the daily notice may go to the server's own ntfy block or to the relogin's own; either one off names nobody.
  for (const [what, config] of [
    ['the server\'s ntfy block', { ntfy: { includeContent: false }, relogin: { alert: true } }],
    ['the relogin\'s own ntfy block', { relogin: { alert: true, ntfy: { server: 'http://127.0.0.1:9', topic: 't', includeContent: false } } }],
  ]) {
    test(`with includeContent off in ${what} the daily notice names no machine or account`, async () => {
      const file = path.join(dir, 'config.json');
      const before = fs.readFileSync(file, 'utf8');
      try {
        fs.writeFileSync(file, JSON.stringify({ serverName: 'rig-764', ...config }));
        await new Promise((r) => setTimeout(r, 3000)); // the live config is re-read after its short cache
        fs.rmSync(path.join(dir, 'alert-day.json'), { force: true }); // one notice a day: this case starts a new one
        await ctx.get('/api/push/ntfy-test-sink'); // drain
        expect(await (await ctx.post('/api/claude-account/relogin/alert-check')).json()).toMatchObject({ sent: true, due: 1 });
        const pushed = (await (await ctx.get('/api/push/ntfy-test-sink')).json()).items.filter((i) => i.kind === 'claude-relogin');
        expect(pushed).toHaveLength(1);
        expect(pushed[0].title).toBe('Claude logins need renewing');
        expect(JSON.stringify(pushed)).not.toMatch(/rig-764|example\.com/);
      } finally {
        fs.writeFileSync(file, before);
        await new Promise((r) => setTimeout(r, 3000));
      }
    });
  }

  test('a delivery goes to the port the login recorded, never one the request names', async () => {
    const email = 'b@example.com';
    const got = { real: [], other: [] };
    const listen = (bucket) => new Promise((res) => {
      const s = http.createServer((q, r) => { bucket.push({ url: q.url, host: q.headers.host }); r.end('ok'); });
      s.listen(0, '127.0.0.1', () => res(s));
    });
    const real = await listen(got.real);
    const other = await listen(got.other);
    const dirOf = path.join(store, slugFor(email));
    try {
      // The state a login that shows its page leaves: waiting, with the port its address returns to.
      fs.mkdirSync(path.join(dirOf, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(dirOf, 'state.json'), JSON.stringify({
        v: 1, email, phase: 'waiting', createdAt: Date.now(), ceilingAt: Date.now() + 3600e3, attempt: 1,
        url: `https://claude.example/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A${real.address().port}%2Fcallback&state=${STATE}`,
        port: real.address().port, verify: { tries: 0, note: null },
      }));
      const r = await ctx.post('/api/claude-account/relogin/deliver', {
        data: { email, code: CODE, state: STATE, port: other.address().port, host: 'example.com', path: '/steal', url: `http://127.0.0.1:${other.address().port}/x`, redirect_uri: 'http://evil.example/' },
      });
      expect(r.status(), await r.text()).toBe(200);
      const body = await r.json();
      expect(body.ok).toBe(true);
      expect(body.state.phase).toBe('delivered');
      expect(got.other).toEqual([]);
      expect(got.real).toEqual([{ url: `/callback?code=${CODE}&state=${STATE}`, host: `localhost:${real.address().port}` }]);
      // Nothing the caller added is kept in the login's record either.
      const kept = JSON.parse(fs.readFileSync(path.join(dirOf, 'state.json'), 'utf8'));
      expect(kept.port).toBe(real.address().port);
      expect(JSON.stringify(kept)).not.toMatch(new RegExp(`evil|steal|${other.address().port}`));
      // An approval with another state than the login's own authorize address is refused: it never reaches claude (review S6).
      fs.writeFileSync(path.join(dirOf, 'state.json'), JSON.stringify({ ...kept, phase: 'waiting', url: kept.url || `https://claude.example/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A${real.address().port}%2Fcallback&state=${STATE}` }));
      const wrong = await ctx.post('/api/claude-account/relogin/deliver', { data: { email, code: CODE, state: 'otherState-12345' } });
      expect(wrong.status()).toBe(409);
      expect(got.real).toHaveLength(1); // still only the first, correct delivery
      // An account with no login in progress is refused, whatever port the request names.
      const none = await ctx.post('/api/claude-account/relogin/deliver', { data: { email: 'zzz@example.com', code: CODE, state: STATE, port: other.address().port } });
      expect(none.status()).toBe(409);
      expect(got.other).toEqual([]);
    } finally {
      real.close(); other.close();
    }
  });
});

// ---- an isolated server with NO push path: a notice nobody received is not "sent" (review S5) ----

test.describe('/api/claude-account/relogin/alert-check with nowhere to send', () => {
  test.setTimeout(120000);
  let dir; let srv; let ctx;

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-764n-'));
    const home = path.join(dir, 'home');
    seedHome(home);
    const token = crypto.randomBytes(32).toString('hex');
    // No `ntfy` key and no push sink: postNtfy has no target, so the notice cannot be delivered.
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'rig-764n', relogin: { alert: true } }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: '764-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    srv = await startServer(dir, 17960 + Math.floor(Math.random() * 30), '764n', {
      WT_CLAUDE_ACCOUNT_HOME: home,
      WT_NTFY_TEST: '', // an inherited sink would capture the push and report it delivered
      WT_RELOGIN_COMMAND: JSON.stringify([path.join(dir, 'no-such-dir', 'claude.exe')]),
    });
    ctx = await bearer(srv.base, token);
  });
  test.afterAll(async () => {
    if (ctx) await ctx.dispose();
    if (srv) await srv.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a notice that could not be delivered is a 500, and the day is not recorded', async () => {
    const first = await ctx.post('/api/claude-account/relogin/alert-check');
    expect(first.status(), await first.text()).toBe(500);
    expect((await first.json()).error).toMatch(/could not be sent/);
    // Not recorded as sent: the next tick tries again (a recorded day would answer 200 { sent: false }).
    const second = await ctx.post('/api/claude-account/relogin/alert-check');
    expect(second.status(), await second.text()).toBe(500);
    expect((await second.json()).error).toMatch(/could not be sent/);
  });
});

// ---- #817: the Duet bridge as a second target ------------------------------------------------

test.describe('/api/claude-account/relogin with a Duet bridge login', () => {
  test.setTimeout(120000);
  const EMAIL = 'a@example.com'; // the host's own email: the two logins differ only by target
  let dir; let home; let store; let srv; let ctx; let claudeHome;

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-817-'));
    home = path.join(dir, 'home');
    store = seedHome(home);
    const bridge = path.join(dir, 'bridge');
    claudeHome = path.join(bridge, 'claude-home');
    fs.mkdirSync(claudeHome, { recursive: true });
    const own = ACCOUNT('a', 9);
    fs.writeFileSync(path.join(claudeHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { ...own.oauth, accessToken: 'bridge-access-secret', refreshToken: 'bridge-refresh-secret' } }));
    fs.writeFileSync(path.join(claudeHome, '.claude.json'), JSON.stringify({ oauthAccount: own.account }));
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'rig-817' }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: '817-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    srv = await startServer(dir, 17850 + Math.floor(Math.random() * 40), '817', {
      WT_CLAUDE_ACCOUNT_HOME: home, WT_BRIDGE_HOME: bridge,
      // a claude that only waits: a login starts, shows no page, and is cancelled by the test that started it
      WT_RELOGIN_COMMAND: JSON.stringify([process.execPath, path.join(dir, 'waiting-claude.js')]),
    });
    fs.writeFileSync(path.join(dir, 'waiting-claude.js'), 'setTimeout(() => {}, 60000);\n');
    ctx = await bearer(srv.base, token);
  });
  test.afterAll(async () => {
    if (ctx) await ctx.dispose();
    if (srv) await srv.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the bridge login is listed apart from the host\'s, with its own deadline and no token', async () => {
    const r = await ctx.get('/api/claude-account/relogin');
    const text = await r.text();
    const v = JSON.parse(text);
    expect(v.logins.map((l) => l.email)).toEqual(['a@example.com', 'b@example.com']);
    expect(v.logins.every((l) => !l.target)).toBe(true);
    expect(v.bridgeLogins).toHaveLength(1);
    expect(v.bridgeLogins[0]).toMatchObject({ email: EMAIL, active: true });
    expect(Math.round(v.bridgeLogins[0].daysLeft)).toBe(9);
    expect(text).not.toMatch(/secret/);
    const over = await (await ctx.get('/api/claude-account/relogin/overview')).json();
    const self = over.machines.find((m) => m.self);
    expect(self.logins.filter((l) => l.email === EMAIL).map((l) => l.target || 'host')).toEqual(['host', 'bridge']);
  });

  test('a target that is neither host nor bridge is a 400 on every route', async () => {
    const bad = [
      ['start', { email: EMAIL, target: 'both' }],
      ['deliver', { email: EMAIL, code: CODE, state: STATE, target: 'both' }],
      ['cancel', { email: EMAIL, target: 'both' }],
      ['cancel', { machine: 'nowhere', email: EMAIL, target: 'both' }],
      ['renew', { only: [{ email: EMAIL, target: 'both' }] }],
    ];
    for (const [route, data] of bad) {
      const r = await ctx.post(`/api/claude-account/relogin/${route}`, { data });
      expect(r.status(), `${route} ${await r.text()}`).toBe(400);
    }
  });

  test('start and renew for the bridge open the bridge\'s login folder, never the host\'s', async () => {
    const view = await (await ctx.get('/api/claude-account/relogin')).json();
    test.skip(!view.support.ok, `this machine cannot renew: ${view.support.reason}`);
    const folder = (t) => path.join(store, slugFor(EMAIL, t));
    for (const [route, data] of [['start', { email: EMAIL, target: 'bridge' }], ['renew', { only: [{ email: EMAIL, target: 'bridge' }], force: true }]]) {
      fs.rmSync(folder('bridge'), { recursive: true, force: true });
      try {
        const r = await ctx.post(`/api/claude-account/relogin/${route}`, { data });
        expect(r.status(), await r.text()).toBe(200);
        expect(JSON.parse(fs.readFileSync(path.join(folder('bridge'), 'state.json'), 'utf8')).target).toBe('bridge');
        expect(fs.existsSync(folder('host')), route).toBe(false);
      } finally {
        await ctx.post('/api/claude-account/relogin/cancel', { data: { email: EMAIL, target: 'bridge' } });
      }
    }
  });

  test('a delivery and a cancel reach the login of their own target only', async () => {
    const got = { host: [], bridge: [] };
    const listen = (bucket) => new Promise((res) => {
      const s = http.createServer((q, a) => { bucket.push(q.url); a.end('ok'); });
      s.listen(0, '127.0.0.1', () => res(s));
    });
    const servers = { host: await listen(got.host), bridge: await listen(got.bridge) };
    const folder = (t) => path.join(store, slugFor(EMAIL, t));
    const phase = (t) => JSON.parse(fs.readFileSync(path.join(folder(t), 'state.json'), 'utf8')).phase;
    try {
      for (const t of ['host', 'bridge']) {
        const { port } = servers[t].address();
        fs.mkdirSync(path.join(folder(t), '.claude'), { recursive: true });
        fs.writeFileSync(path.join(folder(t), 'state.json'), JSON.stringify({
          v: 1, email: EMAIL, target: t, phase: 'waiting', createdAt: Date.now(), ceilingAt: Date.now() + 3600e3, attempt: 1,
          url: `https://claude.example/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A${port}%2Fcallback&state=${STATE}`,
          port, verify: { tries: 0, note: null },
        }));
      }
      const view = await (await ctx.get('/api/claude-account/relogin')).json();
      expect(view.relogins.map((x) => x.target || 'host')).toEqual(['host']);
      expect(view.bridgeRelogins.map((x) => x.target)).toEqual(['bridge']);

      const r = await ctx.post('/api/claude-account/relogin/deliver', { data: { email: EMAIL, code: CODE, state: STATE, target: 'bridge' } });
      expect(r.status(), await r.text()).toBe(200);
      expect(got.bridge).toHaveLength(1);
      expect(got.host).toEqual([]);
      expect(phase('host')).toBe('waiting');

      const c = await ctx.post('/api/claude-account/relogin/cancel', { data: { email: EMAIL, target: 'bridge' } });
      expect(c.status(), await c.text()).toBe(200);
      expect(phase('bridge')).toBe('cancelled');
      expect(phase('host')).toBe('waiting');
    } finally {
      servers.host.close(); servers.bridge.close();
    }
  });
});
