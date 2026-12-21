// @ts-check
// #793 - a hot reload must not darken a server for 30 s, and a Mission Control refresh must not
// download ~850 KB of plain JSON.
//
// 1. monitor.js: the crash backoff grew on every unclean exit and reset only on a clean one, so a
//    long-lived server.js killed by a hot reload waited the 30 s maximum (Office, 2026-12-21: 502 for
//    half a minute). lib/restart-backoff.js resets it after a healthy run; both exit handlers use it.
// 2. server.js: a JSON answer of 1 KB or more goes out gzipped to a client that asks (lib/json-gzip.js),
//    plain to one that does not (the cluster proxy's peer reads, node:http scripts, curl).
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { nextRestartDelay } = require('../lib/restart-backoff');
const { acceptsGzip, MIN_BYTES } = require('../lib/json-gzip');

const BASE = 'http://127.0.0.1:17681';
const P = { initial: 2000, max: 30000, mult: 2, healthyMs: 60000 };

test.describe('#793 restart backoff', () => {
  test('a run that lived past the healthy mark restarts after the initial wait, whatever the backoff had grown to', () => {
    // The incident: backoff at the max, the server had run 15854 s.
    expect(nextRestartDelay({ ...P, backoffDelay: 30000, uptimeMs: 15854 * 1000 })).toEqual({ delay: 2000, nextBackoff: 4000 });
    expect(nextRestartDelay({ ...P, backoffDelay: 30000, uptimeMs: 60000 })).toEqual({ delay: 2000, nextBackoff: 4000 });
  });

  test('a crash loop (short runs) still backs off up to the max', () => {
    let b = P.initial;
    const delays = [];
    for (let i = 0; i < 6; i++) {
      const r = nextRestartDelay({ ...P, backoffDelay: b, uptimeMs: 59999 });
      delays.push(r.delay);
      b = r.nextBackoff;
    }
    expect(delays).toEqual([2000, 4000, 8000, 16000, 30000, 30000]);
  });

  test('both monitor.js exit handlers take their wait from the one rule', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'monitor.js'), 'utf8');
    expect(src).toMatch(/restartDelay\(worker, uptime\)/);
    expect(src).toMatch(/restartDelay\(web, uptime\)/);
    // No second copy of the growth rule.
    expect(src).not.toMatch(/backoffDelay \* BACKOFF_MULTIPLIER/);
  });
});

test.describe('#793 gzip JSON', () => {
  test('acceptsGzip reads the header, q=0 included', () => {
    expect(acceptsGzip('gzip, deflate, br')).toBe(true);
    expect(acceptsGzip('br;q=1.0, gzip;q=0.8')).toBe(true);
    expect(acceptsGzip('*')).toBe(true);
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip('*, gzip;q=0')).toBe(false);
    expect(acceptsGzip('identity')).toBe(false);
    expect(acceptsGzip('')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });

  /** A raw GET (node:http adds no Accept-Encoding of its own) with the session cookie. */
  function rawGet(p, cookie, acceptEncoding) {
    return new Promise((resolve, reject) => {
      const headers = { Cookie: cookie };
      if (acceptEncoding) headers['Accept-Encoding'] = acceptEncoding;
      http.get(BASE + p, { headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
  }

  test('a JSON answer goes out gzipped only to a client that asks, and says so', async () => {
    const ctx = await pwRequest.newContext({ baseURL: BASE });
    const login = await ctx.post('/login', { form: { user: 'testuser', password: 'testpass:colon' }, maxRedirects: 0 });
    const cookie = String(login.headers()['set-cookie']).split(';')[0];
    await ctx.dispose();

    const plain = await rawGet('/api/agents', cookie, null);
    expect(plain.status).toBe(200);
    // The predicate needs a body over the threshold, or "not gzipped" would pass for the wrong reason.
    expect(plain.body.length).toBeGreaterThanOrEqual(MIN_BYTES);
    expect(plain.headers['content-encoding']).toBeUndefined();
    const json = JSON.parse(plain.body.toString('utf8'));

    const gz = await rawGet('/api/agents', cookie, 'gzip, deflate');
    expect(gz.status).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers['content-type']).toMatch(/^application\/json/);
    expect(gz.headers['vary']).toMatch(/Accept-Encoding/i);
    expect(gz.body.length).toBeLessThan(plain.body.length);
    expect(JSON.parse(zlib.gunzipSync(gz.body).toString('utf8'))).toEqual(json);

    const refused = await rawGet('/api/agents', cookie, 'gzip;q=0');
    expect(refused.headers['content-encoding']).toBeUndefined();

    // A page is not JSON: never touched.
    const page = await rawGet('/login', '', 'gzip');
    expect(page.headers['content-encoding']).toBeUndefined();
  });
});
