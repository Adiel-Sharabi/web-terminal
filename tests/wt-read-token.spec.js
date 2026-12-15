// @ts-check
// #686 - a read-only token can fetch the wt-mcp routes and NOTHING else.
//
// The danger this gates: api-tokens.json keys are full-power bearers, signing keys for
// direct-terminal tokens (`/ws/:id?dt=`) and valid `?token=` logins for every WebSocket.
// A read-only token must therefore live in a store of its own that only the auth gate
// reads (lib/read-tokens.js). Every test below that says "refused" has a positive control
// beside it (the same request with a full token, or an allowed route, succeeds), so a
// refusal is never an artefact of a broken request.
const { test, expect } = require('@playwright/test');
const WebSocket = require('ws');
const fs = require('fs');
const http = require('http');
const path = require('path');
const rt = require('../lib/read-tokens');
const routes = require('../lib/wt-read-routes');
const { mintDirectToken } = require('../lib/cluster-token');
const { AUTH, authCtx } = require('./test-helpers');

const ROOT = path.join(__dirname, '..');
const UUID = '0123abcd-4567-89ab-cdef-0123456789ab';

test.describe('#686 lib/read-tokens: the store', () => {
  test('a token verifies; only its hash is stored; a copy of the file is not a credential', () => {
    const store = {};
    const token = rt.mint(store, 'gateway', 1000);
    expect(token).toMatch(rt.TOKEN_SHAPE);
    expect(rt.verify(store, token, 1001)).toMatchObject({ label: 'gateway' });
    expect(JSON.stringify(store)).not.toContain(token);
    expect(Object.keys(store)).toEqual([rt.hashOf(token)]);
    // the stored key is NOT itself accepted as a token
    expect(rt.verify(store, rt.hashOf(token), 1001)).toBeNull();
  });
  test('expired, malformed, unknown and entry-without-expiry tokens are refused', () => {
    const store = {};
    const token = rt.mint(store, 'g', 1000);
    expect(rt.verify(store, token, 1000 + rt.LIFETIME_MS + 1)).toBeNull();
    expect(rt.verify(store, token.slice(0, -1), 1001)).toBeNull();
    expect(rt.verify(store, 'x'.repeat(47), 1001)).toBeNull();
    expect(rt.verify(store, `${rt.PREFIX}${'A'.repeat(43)}`, 1001)).toBeNull();
    expect(rt.verify(store, undefined, 1001)).toBeNull();
    delete store[rt.hashOf(token)].expires; // unlike api-tokens.json, no expiry is NOT immortal
    expect(rt.verify(store, token, 1001)).toBeNull();
  });
  test('labels are validated; revoke removes by label; list shows no token or hash', () => {
    const store = {};
    expect(() => rt.mint(store, 'bad\nlabel')).toThrow();
    expect(() => rt.mint(store, '')).toThrow();
    const a = rt.mint(store, 'one'); rt.mint(store, 'two');
    expect(rt.revoke(store, 'one')).toBe(1);
    expect(rt.verify(store, a)).toBeNull();
    expect(JSON.stringify(rt.list(store))).not.toMatch(/wtr_|[0-9a-f]{64}/);
  });
  test('a missing, corrupt or non-object store file fails CLOSED (empty), never throws', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wt-rt-'));
    try {
      const f = path.join(dir, 'read-tokens.json');
      const s = rt.createStore(f);
      expect(s.load()).toEqual({});
      fs.writeFileSync(f, '{not json'); expect(s.load()).toEqual({});
      fs.writeFileSync(f, '[1,2]'); expect(s.load()).toEqual({});
      const store = {}; const token = rt.mint(store, 'g'); s.save(store);
      expect(rt.verify(s.load(), token)).not.toBeNull();
      expect(rt.revoke(store, 'g')).toBe(1); s.save(store);
      expect(rt.verify(s.load(), token)).toBeNull(); // takes effect without a restart
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test.describe('#686 lib/wt-read-routes: the door', () => {
  const ok = [
    '/api/cluster/sessions', '/api/usage-freeze', '/api/sessions', '/cluster/Office/api/sessions',
    `/api/sessions/${UUID}/recap`, `/cluster/Office-Tests/api/sessions/${UUID}/transcript?limit=12`,
    `/api/sessions/${UUID}/scrollback?offset=0&limit=4000`,
  ];
  const refused = [
    '/api/exec', '/api/hostname', '/api/config', '/api/sessions/abc', `/api/sessions/${UUID}`, `/api/sessions/${UUID}/prompt`,
    `/api/sessions/${UUID}/transcript?limit=1&evil=1`, '/api/sessions?x=1', '/api/auth/token', '/', '/login', '/ws/' + UUID,
    '/cluster/../api/sessions', '/cluster/%2e%2e/api/sessions', '/cluster/%2E%2E/api/sessions', '/cluster/a%2Fb/api/sessions',
    '/cluster/a%5Cb/api/sessions', '/cluster/./api/sessions', '/api//sessions', `/cluster/x/api/exec`, '/cluster/x/api/sessions/../exec',
    '/api/sessions%2F..%2Fexec', '/cluster/%zz/api/sessions',
  ];
  for (const p of ok) test(`GET ${p} is allowed`, () => expect(routes.isReadAllowed('GET', p)).toBe(true));
  for (const p of refused) test(`GET ${p} is refused`, () => expect(routes.isReadAllowed('GET', p)).toBe(false));
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'get', undefined]) {
    test(`${m} on an allowed route is refused`, () => expect(routes.isReadAllowed(m, '/api/sessions')).toBe(false));
  }
  test('lib/wt-mcp-tools re-exports the same list (one owner)', () => {
    const T = require('../lib/wt-mcp-tools');
    expect(T.isAllowedGet).toBe(routes.isAllowedGet);
    expect(fs.readFileSync(path.join(ROOT, 'lib', 'wt-mcp-tools.js'), 'utf8')).not.toMatch(/ALLOWED_GETS\s*=\s*Object\.freeze/);
  });
});

/** Raw GET: the path is sent exactly as given (a WHATWG URL would fold `%2e%2e`). */
function rawRequest(method, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 17681, path: rawPath, method, headers }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.setTimeout(8000, () => req.destroy(new Error('timeout'))); req.end();
  });
}

// express-ws accepts the handshake BEFORE auth runs, so a refusal is a close right after open.
function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    let settled = false; let grace = null;
    ws.on('open', () => { if (!settled) grace = setTimeout(() => { if (!settled) { settled = true; resolve({ ws, code: null }); } }, 600); });
    ws.on('close', (code) => { if (!settled) { settled = true; if (grace) clearTimeout(grace); resolve({ ws: null, code }); } });
    ws.on('error', () => {});
    setTimeout(() => { if (!settled) { settled = true; try { ws.terminate(); } catch {} reject(new Error('timeout')); } }, 6000);
  });
}

test.describe('#686 the server door, on the real test server', () => {
  test.describe.configure({ mode: 'serial' });
  const STORE_FILE = process.env.WT_READ_TOKENS_FILE || '';
  let store; let tokens; let readTok; let expiredTok; let full; let sid; let cookie;

  test.beforeAll(async () => {
    // Never mint into the production store: the suite redirects it (playwright.config.js).
    expect(path.basename(STORE_FILE)).toBe('read-tokens.test.json');
    store = rt.createStore(STORE_FILE);
    tokens = store.load();
    readTok = rt.mint(tokens, 'spec-read');
    expiredTok = rt.mint(tokens, 'spec-expired');
    tokens[rt.hashOf(expiredTok)].expires = Date.now() - 1000;
    store.save(tokens);
    cookie = await authCtx();
    const r = await cookie.post('/api/auth/token', { data: { user: AUTH.user, password: AUTH.password, label: 'spec-686-full' } });
    expect(r.status()).toBe(200);
    full = (await r.json()).token;
    const s = await cookie.post('/api/sessions', { data: { cwd: process.env.TEMP || 'C:\\Windows\\Temp', name: `rt686-${process.pid}-${Date.now()}` } });
    expect(s.status()).toBe(200);
    sid = (await s.json()).id;
  });
  test.afterAll(async () => {
    try { await cookie.delete(`/api/sessions/${sid}`); } catch {}
    try { await cookie.delete(`/api/auth/tokens/${full}`); } catch {}
    try { const t = store.load(); rt.revoke(t, 'spec-read'); rt.revoke(t, 'spec-expired'); store.save(t); } catch {}
    try { await cookie.dispose(); } catch {}
  });

  const bearer = (t) => ({ Authorization: `Bearer ${t}` });

  test('allowed routes answer; the same token is refused (403) on everything else, with no side effect', async () => {
    for (const p of ['/api/sessions', '/api/cluster/sessions', '/api/usage-freeze', `/api/sessions/${sid}/recap`]) {
      const r = await rawRequest('GET', p, bearer(readTok));
      expect(r.status, p).toBe(200);
    }
    const before = (await (await cookie.get('/api/sessions')).json());
    const n = (x) => (Array.isArray(x) ? x : x.sessions || []).length;
    const refused = [
      ['POST', '/api/sessions'], ['GET', '/api/hostname'], ['GET', '/api/config'], ['PUT', '/api/config'],
      ['DELETE', `/api/sessions/${sid}`], ['POST', `/api/sessions/${sid}/prompt`], ['POST', '/api/exec'], ['GET', '/api/exec'],
      ['GET', '/api/auth/tokens'], ['POST', '/api/cluster/register'],
    ];
    for (const [m, p] of refused) {
      const r = await rawRequest(m, p, { ...bearer(readTok), 'Content-Type': 'application/json' });
      expect(r.status, `${m} ${p}`).toBe(403);
    }
    const after = (await (await cookie.get('/api/sessions')).json());
    expect(n(after)).toBe(n(before)); // the refused POST created nothing, the refused DELETE closed nothing
    // POST /api/auth/token sits ABOVE the gate and wants user+password in the body: a bearer, any bearer, buys nothing there
    const mint = await rawRequest('POST', '/api/auth/token', { ...bearer(readTok), 'Content-Type': 'application/json' });
    expect(mint.status).toBe(401);
    // positive control: the SAME refused requests with a full token are not 403
    const control = await rawRequest('GET', '/api/hostname', bearer(full));
    expect(control.status).toBe(200);
  });

  test('dot segments and encoded slashes are refused at the door; an allowed shape passes it', async () => {
    for (const p of ['/cluster/%2e%2e/api/sessions', '/cluster/a%2Fb/api/sessions', '/cluster/../api/sessions', '/api/sessions%2F..%2Fexec']) {
      const r = await rawRequest('GET', p, bearer(readTok));
      expect(r.status, p).toBe(403);
    }
    const r = await rawRequest('GET', '/cluster/NoSuchPeer/api/sessions', bearer(readTok));
    // past the door: the cluster proxy answers (it has no token for a peer that does not exist, so it says 401 in ITS words)
    expect(r.status).not.toBe(403);
    expect(r.body).not.toBe(JSON.stringify({ error: 'Unauthorized' })); // the gate's own 401 body
  });

  test('401 for no token, a query-string token, an unknown, an expired, a revoked and a malformed one', async () => {
    expect((await rawRequest('GET', '/api/sessions')).status).toBe(401);
    expect((await rawRequest('GET', `/api/sessions?token=${readTok}`)).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(`${rt.PREFIX}${'A'.repeat(43)}`))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(expiredTok))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(readTok.slice(0, -2)))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(rt.hashOf(readTok)))).status).toBe(401); // the stored hash is no credential
    const t = store.load(); const extra = rt.mint(t, 'spec-revoked'); store.save(t);
    expect((await rawRequest('GET', '/api/sessions', bearer(extra))).status).toBe(200);
    rt.revoke(t, 'spec-revoked'); store.save(t);
    expect((await rawRequest('GET', '/api/sessions', bearer(extra))).status).toBe(401);
  });

  test('the read token is NOT a WebSocket login (?token=), and cannot sign a direct-terminal token (dt)', async () => {
    const enc = encodeURIComponent;
    // positive controls first: a full token and a dt signed with it DO connect
    const okTok = await openWs(`ws://127.0.0.1:17681/ws/${enc(sid)}?token=${enc(full)}`);
    expect(okTok.ws).toBeTruthy(); okTok.ws.close();
    const okDt = await openWs(`ws://127.0.0.1:17681/ws/${enc(sid)}?dt=${enc(mintDirectToken(full, { sid, user: AUTH.user, ttlMs: 30000 }))}`);
    expect(okDt.ws).toBeTruthy(); okDt.ws.close();
    // the same two requests with the read token are refused
    const badTok = await openWs(`ws://127.0.0.1:17681/ws/${enc(sid)}?token=${enc(readTok)}`);
    expect(badTok.ws).toBeNull();
    const forged = await openWs(`ws://127.0.0.1:17681/ws/${enc(sid)}?dt=${enc(mintDirectToken(readTok, { sid, user: AUTH.user, ttlMs: 30000 }))}`);
    expect(forged.ws).toBeNull();
    // and the hash, which is what a stolen copy of the store file would hold, forges nothing either
    const forgedHash = await openWs(`ws://127.0.0.1:17681/ws/${enc(sid)}?dt=${enc(mintDirectToken(rt.hashOf(readTok), { sid, user: AUTH.user, ttlMs: 30000 }))}`);
    expect(forgedHash.ws).toBeNull();
  });
});

test.describe('#686 one reader: nothing but the auth gate opens the read-token store', () => {
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test-results', 'playwright-report', 'ai-terminal'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out); else if (/\.(js|ps1|vbs)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  test('server.js reads the store in exactly one place, and no other source names it', () => {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    expect(server.split('readTokenStore.load(').length - 1).toBe(1);
    expect(server.split('readTokensLib.verify(').length - 1).toBe(1);
    const allowed = new Set(['server.js', 'lib/read-tokens.js', 'scripts/wt-read-token.js', 'scripts/reset-test-run-files.js', 'playwright.config.js', 'tests/wt-read-token.spec.js']);
    const hits = walk(ROOT).map((f) => path.relative(ROOT, f).replace(/\\/g, '/')).filter((rel) => {
      if (allowed.has(rel)) return false;
      // code only: a comment may NAME lib/read-tokens.js; nothing else may require it or read the store
      return /require\([^)]*read-tokens|readTokensLib|readTokenStore|WT_READ_TOKENS_FILE/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    });
    expect(hits).toEqual([]);
  });
  test('the dt candidate list and verifyApiToken never see the read store', () => {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const i = server.indexOf('function verifyApiToken(');
    expect(server.slice(i, i + 400)).not.toMatch(/read/i);
    const j = server.indexOf('const candidates = Object.keys(apiTokens)');
    expect(j).toBeGreaterThan(0);
    expect(server.slice(j, j + 200)).not.toMatch(/read/i);
  });
});
