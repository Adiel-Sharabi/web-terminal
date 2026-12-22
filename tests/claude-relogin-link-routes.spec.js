// #797 - the HTTP face of the signed Claude-logins link, on two isolated clustered servers:
//  - the link opens the page, its overview and the restart of a listed renewal, and NOTHING else (edge 7);
//  - it is read from a header, never sets a cookie, and works until the ACTOR that minted it says it is over (edges 9, 11, 12);
//  - the PC that opens it asks the actor, so another machine's link works there and dies with the actor (D4);
//  - it never reaches a log, a push record, an FCM message, or ntfy when ntfy.includeContent is false (edge 8).
const { test, expect, request: pwRequest } = require('@playwright/test');
const { startServer, bearer } = require('./supervisor-rig');
const link = require('../lib/claude-relogin-link');
const claudeAccount = require('../lib/claude-account');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const HOUR = 3600 * 1000;
const NO_CLAUDE = (dir) => JSON.stringify([path.join(dir, 'no-such-dir', 'claude.exe')]);

test.describe('the signed link on two clustered servers', () => {
  test.setTimeout(180000);
  let dirA; let dirB; let A; let B; let ctxA; let ctxB; let secret; let tokenA; let tokenB;
  const mint = (actor, ceilingMs = 3 * HOUR) => link.mint(secret, { actor, now: Date.now(), ceilingAt: Date.now() + ceilingMs }).token;

  test.beforeAll(async () => {
    dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-797a-'));
    dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-797b-'));
    tokenA = crypto.randomBytes(32).toString('hex');
    tokenB = crypto.randomBytes(32).toString('hex');
    const portA = 17700 + Math.floor(Math.random() * 40);
    const portB = portA + 50;
    const baseA = `http://127.0.0.1:${portA}`;
    const baseB = `http://127.0.0.1:${portB}`;
    const tokens = (t) => JSON.stringify({ [t]: { label: '797-spec', created: Date.now(), expires: Date.now() + 3600e3 } });
    // A has a push device (it could act); B has none, and sends its notice to a sink with includeContent off.
    fs.writeFileSync(path.join(dirA, 'config.json'), JSON.stringify({ serverName: 'rig-a', cluster: [{ name: 'rig-b', url: baseB }] }));
    fs.writeFileSync(path.join(dirB, 'config.json'), JSON.stringify({
      serverName: 'rig-b', cluster: [{ name: 'rig-a', url: baseA }], ntfy: { server: 'http://127.0.0.1:9', topic: 't', includeContent: false },
    }));
    fs.writeFileSync(path.join(dirA, 'api-tokens.json'), tokens(tokenA));
    fs.writeFileSync(path.join(dirB, 'api-tokens.json'), tokens(tokenB));
    // each peer holds the other's token, as a cluster does
    fs.writeFileSync(path.join(dirA, 'cluster-tokens.json'), JSON.stringify({ [baseB]: { token: tokenB } }));
    fs.writeFileSync(path.join(dirB, 'cluster-tokens.json'), JSON.stringify({ [baseA]: { token: tokenA } }));
    fs.writeFileSync(path.join(dirA, 'push-devices.json'), JSON.stringify([{ token: 'device-token-797', deviceName: 'phone', platform: 'android', registeredAt: Date.now() }]));
    const env = (dir) => ({ WT_CLAUDE_ACCOUNT_HOME: path.join(dir, 'home'), WT_NTFY_TEST: '1', WT_FCM_TEST: '1', WT_PUSH_PROVIDER: 'both', WT_RELOGIN_COMMAND: NO_CLAUDE(dir) });
    A = await startServer(dirA, portA, '797a', env(dirA));
    B = await startServer(dirB, portB, '797b', env(dirB));
    ctxA = await bearer(A.base, tokenA);
    ctxB = await bearer(B.base, tokenB);
    secret = fs.readFileSync(path.join(ROOT, '.session-secret'), 'utf8').trim();
  });
  test.afterAll(async () => {
    for (const c of [ctxA, ctxB]) if (c) await c.dispose();
    for (const s of [A, B]) if (s) await s.stop();
    for (const d of [dirA, dirB]) if (d) fs.rmSync(d, { recursive: true, force: true });
  });

  const anon = (base) => pwRequest.newContext({ baseURL: base });

  test('the machine view says whether it could send the notice, as booleans only', async () => {
    const a = await (await ctxA.get('/api/claude-account/relogin')).json();
    const b = await (await ctxB.get('/api/claude-account/relogin')).json();
    expect(a).toMatchObject({ canNotify: true, auto: true, frozen: false });
    expect(b).toMatchObject({ canNotify: false, auto: true, frozen: false });
    expect(JSON.stringify(a)).not.toContain('device-token-797');
    const version = await (await ctxA.get('/api/version')).json();
    expect(version.capabilities).toContain('claude-relogin-auto');
  });

  test('edge 2: the overview says why nobody acts', async () => {
    const ov = await (await ctxA.get('/api/claude-account/relogin/overview')).json();
    expect(ov.auto.actor).toBeNull();
    expect(typeof ov.auto.why).toBe('string');
  });

  test('a good link opens the page and the overview, twice, and sets no cookie', async () => {
    const t = mint('rig-a');
    const c = await anon(A.base);
    for (let i = 0; i < 2; i++) {
      const page = await c.get(`/claude-logins?t=${t}`, { maxRedirects: 0 });
      expect(page.status()).toBe(200);
      expect(await page.text()).toContain('Claude logins');
      expect(page.headers()['set-cookie']).toBeUndefined();
      expect(page.headers()['cache-control']).toContain('no-store');
      const ov = await c.get('/api/claude-account/relogin/overview', { headers: { [link.HEADER]: t } });
      expect(ov.status()).toBe(200);
      expect(ov.headers()['set-cookie']).toBeUndefined();
      expect((await ov.json()).self).toBe('rig-a');
    }
    // the link grants no session: the same client, without the header, is still anonymous
    expect((await c.get('/api/claude-account/relogin/overview', { maxRedirects: 0 })).status()).toBe(401);
    await c.dispose();
  });

  test('edge 7: an expired, tampered, wrong-purpose or unknown-actor link gets the plain page: no redirect, no detail', async () => {
    const good = mint('rig-a');
    const [payload, sig] = good.split('.');
    const expired = link.mint(secret, { actor: 'rig-a', now: Date.now() - 20 * HOUR, ceilingAt: Date.now() - 19 * HOUR - 1 }).token;
    const cases = {
      tampered: `${payload}.${sig.slice(0, -3)}${sig.endsWith('AAA') ? 'BBB' : 'AAA'}`, expired, unknownActor: mint('rig-zzz'), garbage: 'abc', empty: '',
      otherSecret: link.mint('another-secret', { actor: 'rig-a', now: Date.now(), ceilingAt: Date.now() + HOUR }).token,
    };
    const c = await anon(A.base);
    for (const [name, t] of Object.entries(cases)) {
      const r = await c.get(`/claude-logins?t=${encodeURIComponent(t)}`, { maxRedirects: 0 });
      expect(r.status(), name).toBe(403);
      expect(r.headers().location, name).toBeUndefined();
      const body = await r.text();
      expect(body, name).toContain('This link has expired');
      expect(body, name).not.toMatch(/rig-a|signature|tamper|purpose|actor|secret/i);
      const api = await c.get('/api/claude-account/relogin/overview', { headers: { [link.HEADER]: t }, maxRedirects: 0 });
      expect(api.status(), name).toBe(401);
    }
    await c.dispose();
  });

  test('edge 7: the link is refused on EVERY other route, by header, by query and as a bearer', async () => {
    const t = mint('rig-a');
    const c = await anon(A.base);
    const routes = [
      ['get', '/api/sessions'], ['post', '/api/exec'], ['post', '/api/sessions'], ['get', '/api/claude-account/relogin'],
      ['get', '/api/claude-account'], ['post', '/api/claude-account/switch'], ['post', '/api/claude-account/relogin/start'],
      ['post', '/api/claude-account/relogin/renew'], ['post', '/api/claude-account/relogin/cancel'], ['post', '/api/claude-account/relogin/deliver'],
      ['post', '/api/claude-account/relogin/alert-check'], ['post', '/api/claude-account/relogin/link'], ['post', '/api/claude-account/relogin/link/verify'],
      ['get', '/api/usage-freeze'], ['post', '/api/usage-freeze'], ['get', '/api/version'], ['get', '/api/cluster/sessions'], ['get', '/'], ['get', '/app'],
      ['get', '/claude-logins/'], ['get', '/CLAUDE-LOGINS'],
    ];
    for (const [method, url] of routes) {
      const variants = [
        { url, headers: { [link.HEADER]: t } },
        { url: `${url}${url.includes('?') ? '&' : '?'}t=${t}`, headers: {} },
        { url: `${url}${url.includes('?') ? '&' : '?'}token=${t}`, headers: {} },
        { url, headers: { Authorization: `Bearer ${t}` } },
      ];
      for (const v of variants) {
        const r = await c[method](v.url, { headers: v.headers, data: method === 'post' ? {} : undefined, maxRedirects: 0 });
        expect([401, 302], `${method} ${v.url.slice(0, 60)} answered ${r.status()}`).toContain(r.status());
        expect(r.headers()['set-cookie']).toBeUndefined();
      }
    }
    // a link is not a way past the restart's own list either: the other write route of the family is shut
    const restartNoHeader = await c.post('/api/claude-account/relogin/link-restart', { data: { machine: 'rig-a', email: 'a@example.com' }, maxRedirects: 0 });
    expect(restartNoHeader.status()).toBe(401); // CSRF: the token is never read from a cookie or the query
    const restartQuery = await c.post(`/api/claude-account/relogin/link-restart?t=${t}`, { data: { machine: 'rig-a', email: 'a@example.com' }, maxRedirects: 0 });
    expect(restartQuery.status()).toBe(401);
    await c.dispose();
  });

  test('edge 9: a restart under the link is checked against the overview list', async () => {
    const t = mint('rig-a');
    const c = await anon(A.base);
    const post = (data) => c.post('/api/claude-account/relogin/link-restart', { headers: { [link.HEADER]: t }, data, maxRedirects: 0 });
    expect((await post({ machine: 'rig-a', email: 'nobody@example.com' })).status()).toBe(409); // not listed
    expect((await post({ machine: 'rig-b', email: 'nobody@example.com' })).status()).toBe(409); // another machine, not listed
    expect((await post({ machine: 5, email: 'x' })).status()).toBe(400);
    expect((await post({})).status()).toBe(400);
    await c.dispose();
  });

  // Dropping the route's \`target\` would restart the HOST login of the same email: here only the bridge's renewal
  // may be restarted, so without it the answer is "not listed".
  test('a restart under the link carries the target: the bridge row, not the host of the same email', async () => {
    const store = claudeAccount.paths(path.join(dirA, 'home')).store;
    const seed = (name, state) => {
      fs.mkdirSync(path.join(store, name), { recursive: true });
      fs.writeFileSync(path.join(store, name, 'state.json'), JSON.stringify({ v: 1, email: 'dual@example.com', attempt: 1, createdAt: Date.now() - 1000, finishedAt: Date.now() - 500, ...state }));
    };
    seed('relogin-spec-host', { target: 'host', phase: 'installed' });
    seed('relogin-spec-bridge', { target: 'bridge', phase: 'expired' });
    const t = mint('rig-a');
    const c = await anon(A.base);
    const post = async (data) => {
      const r = await c.post('/api/claude-account/relogin/link-restart', { headers: { [link.HEADER]: t }, data, maxRedirects: 0 });
      return { status: r.status(), error: (await r.json()).error };
    };
    expect(await post({ machine: 'rig-a', email: 'dual@example.com' })).toEqual({ status: 409, error: 'that renewal is not listed' });
    const bridge = await post({ machine: 'rig-a', email: 'dual@example.com', target: 'bridge' });
    expect(bridge.status).toBe(409); // it got to the start, which this rig cannot do (no claude command)
    expect(bridge.error).not.toBe('that renewal is not listed');
    expect((await post({ machine: 'rig-a', email: 'dual@example.com', target: 'nonsense' })).status).toBe(400);
    fs.rmSync(path.join(store, 'relogin-spec-host'), { recursive: true, force: true });
    fs.rmSync(path.join(store, 'relogin-spec-bridge'), { recursive: true, force: true });
    await c.dispose();
  });

  test('a "could not start" notice (nothing waiting) is sent without a link', async () => {
    await ctxA.get('/api/push/ntfy-test-sink'); await ctxA.get('/api/push/test-sink'); // drain
    expect((await ctxA.post('/api/test/relogin-notify', { data: { ceilingAt: 0 } })).status()).toBe(200);
    const ntfy = (await (await ctxA.get('/api/push/ntfy-test-sink')).json()).items.filter((i) => i.kind === 'claude-relogin');
    expect(ntfy).toHaveLength(1);
    expect(ntfy[0].click).toBeFalsy();
  });

  test('the actor mints for a signed-in client only when a renewal waits, and judges a link for the PC that opened it', async () => {
    const none = await ctxA.post('/api/claude-account/relogin/link', { data: {} });
    expect(none.status()).toBe(409); // nobody can act here (no renewal-capable machine) / nothing waits
    const t = mint('rig-a');
    expect(await (await ctxA.post('/api/claude-account/relogin/link/verify', { data: { token: t } })).json()).toMatchObject({ ok: true });
    expect(await (await ctxA.post('/api/claude-account/relogin/link/verify', { data: { token: mint('rig-b') } })).json()).toEqual({ ok: false });
    expect(await (await ctxA.post('/api/claude-account/relogin/link/verify', { data: { token: 'x' } })).json()).toEqual({ ok: false });
    expect(await (await ctxA.post('/api/claude-account/relogin/link/verify', { data: {} })).json()).toEqual({ ok: false });
  });

  test('edge 8: the notice carries the link in ntfy only, never in FCM, and no link when ntfy.includeContent is false', async () => {
    const ceilingAt = Date.now() + 3 * HOUR;
    await ctxA.get('/api/push/ntfy-test-sink'); await ctxA.get('/api/push/test-sink'); // drain
    const sent = await ctxA.post('/api/test/relogin-notify', { data: { ceilingAt } });
    expect(sent.status()).toBe(200);
    const ntfy = (await (await ctxA.get('/api/push/ntfy-test-sink')).json()).items.filter((i) => i.kind === 'claude-relogin');
    expect(ntfy).toHaveLength(1);
    expect(ntfy[0].click).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${new URL(A.base).port}/claude-logins\\?t=`));
    const tok = new URL(ntfy[0].click).searchParams.get('t');
    const v = link.verify(secret, tok, { now: Date.now(), actor: 'rig-a' });
    expect(v.ok).toBe(true);
    expect(v.expiresAt).toBe(ceilingAt);
    const fcm = (await (await ctxA.get('/api/push/test-sink')).json()).items;
    expect(fcm).toHaveLength(1);
    expect(fcm[0].data.kind).toBe('claude-relogin');
    expect(fcm[0].data.deepLink).toBe('');
    expect(JSON.stringify(fcm)).not.toContain(tok);
    // includeContent off: no link, and the words name nobody (B has no device, so the ntfy sink alone carries it)
    await ctxB.get('/api/push/ntfy-test-sink');
    const off = await ctxB.post('/api/test/relogin-notify', { data: { ceilingAt } });
    expect(off.status()).toBe(200);
    const offItems = (await (await ctxB.get('/api/push/ntfy-test-sink')).json()).items.filter((i) => i.kind === 'claude-relogin');
    expect(offItems).toHaveLength(1);
    expect(offItems[0].click).toBeUndefined();
    expect(JSON.stringify(offItems)).not.toContain('claude-logins?t=');
    // the server's own log never saw a token
    expect(A.log()).not.toContain(tok);
    expect(A.log()).not.toMatch(/claude-logins\?t=/);
  });

  test('D4/edge 11/12: another machine opens the link by asking the actor, and it ends when the actor does not answer', async () => {
    const t = mint('rig-a');
    const c = await anon(B.base);
    // B did not mint it and holds no secret of its own for it: it asks rig-a
    const page = await c.get(`/claude-logins?t=${t}`, { maxRedirects: 0 });
    expect(page.status()).toBe(200);
    expect(page.headers()['set-cookie']).toBeUndefined();
    const ov = await c.get('/api/claude-account/relogin/overview', { headers: { [link.HEADER]: t } });
    expect(ov.status()).toBe(200);
    expect((await ov.json()).self).toBe('rig-b'); // the overview of the PC that opened it, which binds ITS relay
    // a link the actor cannot vouch for (tampered, or for an actor B does not know) is the plain page
    expect((await c.get(`/claude-logins?t=${mint('rig-zzz')}`, { maxRedirects: 0 })).status()).toBe(403);
    expect((await c.get(`/claude-logins?t=${t.slice(0, -3)}AAA`, { maxRedirects: 0 })).status()).toBe(403);
    // the link is not B's own to judge: it is the actor's word, so with the actor gone B cannot say yes
    await A.stop();
    await new Promise((r) => setTimeout(r, 11000)); // past B's few-second memory of the actor's answer
    const gone = await c.get(`/claude-logins?t=${t}`, { maxRedirects: 0 });
    expect(gone.status()).toBe(403);
    expect(await gone.text()).toContain('This link has expired');
    await c.dispose();
  });
});

test.describe('source gates (#797)', () => {
  const SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  test('edge 11: a peer verification never compares the token\'s expiry with this machine\'s clock', () => {
    const fn = SRC.slice(SRC.indexOf('async function reloginLinkVerify'), SRC.indexOf('const reloginLinkUrl'));
    expect(fn.length).toBeGreaterThan(200);
    const peerPart = fn.slice(fn.indexOf('const peer ='));
    expect(peerPart).not.toMatch(/\.exp\b|expiresAt\s*[<>]|Date\.now\(\)\s*[<>]\s*\w*exp/);
    expect(fn).toContain("claimedActor(token)"); // only the NAME is read from an unverified token
  });
  test('edge 8: no log line prints a request address with the link in it', () => {
    // the gate and the link routes are the only readers of the token; none of them logs a URL
    const gate = SRC.slice(SRC.indexOf('const RELOGIN_LINK_ROUTES'), SRC.indexOf('// --- Auth middleware ---'));
    expect(gate).not.toMatch(/console\.(log|warn|error)/);
    const routes = SRC.slice(SRC.indexOf("app.post('/api/claude-account/relogin/link'"), SRC.indexOf("app.get('/claude-logins'"));
    expect(routes).not.toMatch(/console\.(log|warn|error)[^\n]*(token|originalUrl|req\.url)/);
  });
  test('the auth middleware lets through only what the gate marked', () => {
    expect((SRC.match(/req\._reloginLink/g) || []).length).toBe(2); // set once by the gate, tested once by the auth middleware: nowhere else
  });
});
