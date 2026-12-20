// @ts-check
// #678 - the cluster proxy forwards the query string it was asked with, never the caller's own
// credentials in it. Without the query a peer answers its default page: the OLDEST terminal text,
// and a transcript page that ignores `limit` and `before`.
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { AUTH, authCtx, BASE } = require('./test-helpers');

const PORT = Number(new URL(BASE).port);
const TOK_FILE = process.env.WT_CLUSTER_TOKENS_FILE || path.join(__dirname, '..', 'cluster-tokens.test.json');
const LIVE_CONFIG_MS = 5600;
const SID = 'cccccccc-4444-4444-8444-444444444444';

// http.request, not a Playwright context: the query bytes must reach the server as written.
function get(rawPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: rawPath, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.setTimeout(8000, () => req.destroy(new Error('timeout'))); req.end();
  });
}

test.describe('#678 cluster proxy: the query string reaches the peer', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(60000);
  const seen = [];
  let peer; let peerUrl; let cookie; let full;

  test.beforeAll(async () => {
    peer = http.createServer((req, res) => {
      seen.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise((r) => peer.listen(0, '127.0.0.1', () => r(undefined)));
    peerUrl = `http://127.0.0.1:${/** @type {any} */ (peer.address()).port}`;
    cookie = await authCtx();
    const r = await cookie.post('/api/auth/token', { data: { user: AUTH.user, password: AUTH.password, label: 'spec-678-proxy' } });
    full = (await r.json()).token;
    let tokens = {};
    try { tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); } catch { /* first to need it */ }
    tokens[peerUrl] = { token: crypto.randomBytes(32).toString('hex'), name: 'querypeer', authenticated: Date.now() };
    fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2));
    await new Promise((res) => setTimeout(res, LIVE_CONFIG_MS));
  });
  test.afterAll(async () => {
    try { const tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); delete tokens[peerUrl]; fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2)); } catch {}
    try { await cookie.delete(`/api/auth/tokens/${full}`); } catch {}
    try { await cookie.dispose(); } catch {}
    await new Promise((r) => peer.close(r));
  });

  const sent = async (tail) => {
    seen.length = 0;
    const p = `/cluster/${encodeURIComponent(peerUrl)}/api/sessions/${SID}/${tail}`;
    expect(await get(p, { Authorization: `Bearer ${full}` }), tail).toBe(200);
    return seen.filter((u) => u.startsWith(`/api/sessions/${SID}`));
  };
  const to = (tail) => [`/api/sessions/${SID}/${tail}`];

  test('forwarded byte for byte', async () => {
    expect(await sent('scrollback?offset=5&limit=7')).toEqual(to('scrollback?offset=5&limit=7'));
    expect(await sent('transcript?limit=3&before=ab%3D1')).toEqual(to('transcript?limit=3&before=ab%3D1'));
    expect(await sent('transcript')).toEqual(to('transcript'));
  });

  // Every spelling the server's own parser reads as `token` or `dt`, not only the plain one.
  test('a credential in the query stops here', async () => {
    for (const key of ['token', 'dt', '%74oken', '[token]', '%5Btoken%5D', 'token[]', 'token[0]', '[dt]']) {
      expect(await sent(`transcript?${key}=x&limit=3`), key).toEqual(to('transcript?limit=3'));
    }
    expect(await sent('transcript?token=x')).toEqual(to('transcript'));
  });

  // Express decodes the wildcard: `transcript%3Ftoken%3Dx` is the path `transcript?token=x`, which would be glued onto
  // the peer URL as a query - with the caller's token in it, past the filter above.
  test('a ? or # smuggled through the path (encoded) is refused and nothing reaches the peer', async () => {
    for (const enc of ['%3F', '%3f', '%23']) {
      seen.length = 0;
      const p = `/cluster/${encodeURIComponent(peerUrl)}/api/sessions/${SID}/transcript${enc}token%3Dsecret%26limit%3D3`;
      expect(await get(p, { Authorization: `Bearer ${full}` }), enc).toBe(400);
      expect(seen.filter((u) => u.startsWith(`/api/sessions/${SID}`)), enc).toEqual([]);
    }
    // negative: a plain path and an encoded id segment still go through
    expect(await sent('transcript?limit=3')).toEqual(to('transcript?limit=3'));
  });

  // #767 - the wildcard is DECODED and the fetch parses the path again (`new URL` folds dot segments, reads a backslash
  // as `/`, strips tabs and newlines), so the path that was sent was not the path that was built. Refused here, before any
  // connection: the peer stub records EVERY request, and sees none.
  test('#767 a path the fetch would rewrite is refused and nothing reaches the peer', async () => {
    const BS = String.fromCodePoint(92);
    /** @type {Array<[string, string]>} */
    const rows = [
      ['dot segments', 'x/../../other/y'],
      ['%2e%2e', 'x/%2e%2e/%2e%2e/other/y'],
      ['%2E%2E', 'x/%2E%2E/%2E%2E/other/y'],
      ['double-encoded %252e', 'x/%252e%252e/%252e%252e/other/y'],
      ['a dot segment that stays under /api/', 'a/../b'],
      ['a single dot', 'a/./b'],
      ['backslashes', `x${BS}..${BS}..${BS}other${BS}y`],
      ['%5c', 'x%5c..%5c..%5cother%5cy'],
      ['double-encoded %255c', 'x%255c..%255cy'],
      ['a trailing space (stripped by the parser, then folded)', '..%20'],
      ['a trailing space, query fully filtered', '..%20?token=x'],
      ['a tab', 'x/.%09./y'],
      ['a newline', 'x/.%0a./y'],
      ['a carriage return', 'x/..%0d/y'],
      ['a leading // (host-looking)', '/evil/api/x'],
      ['an absolute url', 'http://evil/api/x'],
      ['an absolute url, encoded', 'http%3A%2F%2Fevil%2Fapi%2Fx'],
      ['an empty segment', 'x//y'],
    ];
    for (const [why, tail] of rows) {
      seen.length = 0;
      const p = `/cluster/${encodeURIComponent(peerUrl)}/api/${tail}`;
      expect(await get(p, { Authorization: `Bearer ${full}` }), why).toBe(400);
      expect(seen, why).toEqual([]);
    }
    // negative: the paths real clients send still go through, a trailing slash included
    expect(await sent('transcript?limit=3')).toEqual(to('transcript?limit=3'));
    expect(await sent('transcript/')).toEqual(to('transcript/'));
  });
});
