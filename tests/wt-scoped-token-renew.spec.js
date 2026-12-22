// @ts-check
// #763 - a `bridge` token renews by itself, on a real server: a use with under 30 days left gives it its own life again, in what the
// server says and on disk; a use refused at the door, and a token that does not renew, change nothing. And the owner is told of one
// nobody used. The rules themselves are pure: tests/wt-scoped-token.spec.js.
const { test, expect } = require('@playwright/test');
const http = require('http');
const path = require('path');
const fs = require('fs');
const rt = require('../lib/scoped-tokens');
const { bootRig } = require('./mc-request-rig');
const { bearer, until } = require('./supervisor-rig');

test.describe.serial('#763 a bridge token renews by itself', () => {
  test.setTimeout(60000);
  /** @type {any} */ let X; /** @type {any} */ let ntfy; const pushed = [];
  test.beforeAll(async () => {
    ntfy = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { pushed.push(b); r.end('{}'); }); });
    await new Promise((r) => ntfy.listen(0, '127.0.0.1', () => r(null)));
    X = await bootRig('cren', 19500, { env: { WT_SCOPED_NOTICE_MS: '700', WT_FCM_TEST: '1', WT_PUSH_PROVIDER: 'both' }, config: { ntfy: { enabled: true, server: `http://127.0.0.1:${ntfy.address().port}`, topic: 't' } } });
  });
  test.afterAll(async () => { if (X) await X.stop(); if (ntfy) await new Promise((r) => ntfy.close(() => r(null))); });

  /** Give the rig's token [name] [left] days of its 90. */
  const near = (left, ...names) => {
    const file = path.join(X.dir, 'scoped-tokens.json');
    const t = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const n of names) Object.assign(t[rt.hashOf(X.tok[n])], { created: Date.now() - (90 - left) * rt.DAY_MS, expires: Date.now() + left * rt.DAY_MS });
    rt.createStore(file).save(t);
  };
  const daysOf = (end) => Math.round((end - Date.now()) / rt.DAY_MS);
  const onDisk = (n) => daysOf(rt.createStore(path.join(X.dir, 'scoped-tokens.json')).load()[rt.hashOf(X.tok[n])].expires);
  const self = async (n) => daysOf((await (await X.c[n].get('/api/scoped-token/self')).json()).expires);

  test('a use renews it, once; a refused use and a read token do not', async () => {
    const reg = await X.c.owner.post('/api/push/devices', { data: { fcmToken: 'device-token', deviceName: 'phone', platform: 'android' } });
    expect(reg.status(), await reg.text()).toBe(200);
    near(20, 'bridge', 'read');
    expect((await X.c.bridge.get('/api/config')).status(), 'refused at the door').toBe(403);
    expect(onDisk('bridge')).toBe(20);
    expect(await self('bridge')).toBe(90);
    expect(onDisk('bridge')).toBe(90);
    expect(await self('read')).toBe(20);
    expect(X.S.log()).toMatch(/scoped token [0-9a-f]{12} "duet-bridge" renewed until \d{4}-\d\d-\d\d/);
    expect(X.S.log()).not.toContain(X.tok.bridge);
  });

  test('it holds after a restart, and an ended token stays ended', async () => {
    await X.restart();
    X.c.bridge = await bearer(X.S.base, X.tok.bridge); X.c.bridge2 = await bearer(X.S.base, X.tok.bridge2);
    expect(await self('bridge')).toBe(90);
    near(-1, 'bridge2');
    for (let i = 0; i < 2; i += 1) expect((await X.c.bridge2.get('/api/scoped-token/self')).status()).toBe(401);
  });

  test('the owner is told, once, of the one that ended unused; never of the one that renewed', async () => {
    await until(async () => pushed.some((b) => b.includes('ended on')), 'the notice');
    await new Promise((r) => setTimeout(r, 1700));
    const about = pushed.filter((b) => b.includes('The access key'));
    expect(about).toHaveLength(1);
    expect(JSON.parse(about[0]).message).toContain('The access key "duet-bridge" on alpha ended on');
    // The phone gets no words, so the kind has to say what it is: as an `owner-wait` it would read "a request waits for your Approve".
    const { items } = await (await X.c.owner.get('/api/push/test-sink')).json();
    expect(items.filter((m) => m.data.sessionId === '').map((m) => m.data.kind)).toEqual(['access-key']);
    expect(JSON.stringify(items)).not.toContain('duet-bridge');
  });
});
