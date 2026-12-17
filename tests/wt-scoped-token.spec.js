// @ts-check
// #686 - a scoped token can do what its grants list (lib/wt-grants.js) and NOTHING else.
//
// The danger this gates: api-tokens.json keys are full-power bearers, signing keys for
// direct-terminal tokens (`/ws/:id?dt=`) and valid `?token=` logins for every WebSocket.
// A scoped token must therefore live in a store of its own that only the auth gate
// reads (lib/scoped-tokens.js). Every test below that says "refused" has a positive control
// beside it (the same request with a full token, or an allowed route, succeeds), so a
// refusal is never an artefact of a broken request.
const { test, expect } = require('@playwright/test');
const WebSocket = require('ws');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const rt = require('../lib/scoped-tokens');
const grants = require('../lib/wt-grants');
const { mintDirectToken } = require('../lib/cluster-token');
const { AUTH, authCtx, BASE, readHookToken, restoreTestConfig } = require('./test-helpers');

const ROOT = path.join(__dirname, '..');
const PORT = Number(new URL(BASE).port);
const UUID = '0123abcd-4567-89ab-cdef-0123456789ab';
const PEER = `/cluster/${encodeURIComponent('https://peer.example:8443')}`;
const readAllowed = (method, p) => grants.isAllowed(['read'], method, p);

test.describe('#686 lib/scoped-tokens: the store', () => {
  test('a token verifies; only its hash is stored; a copy of the file is not a credential', () => {
    const store = {};
    const token = rt.mint(store, 'gateway', ['read'], 1000);
    expect(token).toMatch(rt.TOKEN_SHAPE);
    expect(rt.verify(store, token, 1001)).toMatchObject({ label: 'gateway', grants: ['read'] });
    expect(JSON.stringify(store)).not.toContain(token);
    expect(Object.keys(store)).toEqual([rt.hashOf(token)]);
    // the stored key is NOT itself accepted as a token
    expect(rt.verify(store, rt.hashOf(token), 1001)).toBeNull();
  });
  test('expired, malformed, unknown and entry-without-expiry tokens are refused', () => {
    const store = {};
    const token = rt.mint(store, 'g', ['read'], 1000);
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
    expect(() => rt.mint(store, 'bad\nlabel', ['read'])).toThrow();
    expect(() => rt.mint(store, '', ['read'])).toThrow();
    const a = rt.mint(store, 'one', ['read']); rt.mint(store, 'two', ['read']);
    expect(rt.revoke(store, 'one')).toBe(1);
    expect(rt.verify(store, a)).toBeNull();
    expect(JSON.stringify(rt.list(store))).not.toMatch(/wts_|[0-9a-f]{64}/);
  });
  test('a token is minted only with known grants; an entry with none, or unknown ones, may do nothing', () => {
    const store = {};
    for (const bad of [undefined, [], 'read', ['write'], ['read', 'admin'], ['__proto__'], ['constructor']]) {
      expect(() => rt.mint(store, 'g', bad), JSON.stringify(bad)).toThrow(/grants/);
    }
    expect(store).toEqual({});
    const token = rt.mint(store, 'g', ['read', 'read'], 1000);
    expect(store[rt.hashOf(token)].grants).toEqual(['read']);
    for (const g of [undefined, 'read', [], ['write'], ['constructor'], ['__proto__']]) {
      store[rt.hashOf(token)].grants = g;
      const v = rt.verify(store, token, 1001);
      expect(v.grants, JSON.stringify(g)).toEqual([]);
      expect(grants.isAllowed(v.grants, 'GET', '/api/sessions')).toBe(false);
    }
    expect(grants.isAllowed(undefined, 'GET', '/api/sessions')).toBe(false);
    expect(grants.isAllowed('read', 'GET', '/api/sessions')).toBe(false);
  });
  test('a missing, corrupt or non-object store file fails CLOSED (empty), never throws', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wt-rt-'));
    try {
      const f = path.join(dir, 'scoped-tokens.json');
      const s = rt.createStore(f);
      expect(s.load()).toEqual({});
      fs.writeFileSync(f, '{not json'); expect(s.load()).toEqual({});
      fs.writeFileSync(f, '[1,2]'); expect(s.load()).toEqual({});
      const store = {}; const token = rt.mint(store, 'g', ['read']); s.save(store);
      expect(rt.verify(s.load(), token)).not.toBeNull();
      expect(rt.revoke(store, 'g')).toBe(1); s.save(store);
      expect(rt.verify(s.load(), token)).toBeNull(); // takes effect without a restart
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test.describe('#686 lib/wt-grants: the door', () => {
  const ok = [
    '/api/cluster/sessions', '/api/usage-freeze', '/api/sessions', '/api/scoped-token/self', `${PEER}/api/sessions`,
    `/api/sessions/${UUID}/recap`, `${PEER}/api/sessions/${UUID}/transcript?limit=12`, `/api/sessions/${UUID}/transcript`,
    `/api/sessions/${UUID}/transcript?limit=6&before=MTIzNA%3D%3D`, `/api/sessions/${UUID}/scrollback?offset=0&limit=4000`,
  ];
  const refused = [
    '/api/exec', '/api/hostname', '/api/config', '/api/sessions/abc', `/api/sessions/${UUID}`, `/api/sessions/${UUID}/prompt`,
    `/api/sessions/${UUID}/transcript?limit=1&evil=1`, `/api/sessions/${UUID}/scrollback`, `/api/sessions/${UUID}/recap?x=1`,
    '/api/sessions?x=1', '/api/sessions?', '/API/sessions', '/api/sessions/', '/api/sessions#x', '/api/auth/token', '/', '/login', '/ws/' + UUID,
    '/cluster/../api/sessions', '/cluster/%2e%2e/api/sessions', '/cluster/%2E%2E/api/sessions', '/cluster/./api/sessions',
    '/cluster/Office/api/sessions', '/api//sessions', '/api/sessions%2F..%2Fexec', '/cluster/%zz/api/sessions',
    `${PEER}/api/exec`, `${PEER}/api/sessions/../exec`, `${PEER}/api/sessions%2F..%2Fexec`, `${PEER}/api/sessions/%2e%2e/config`,
    // a peer segment is a url of scheme, host and port: no path, user, other scheme or second encoding
    '/cluster/https%3A%2F%2Fpeer.example%2Fapi/api/sessions', '/cluster/https%3A%2F%2Fu%40peer.example/api/sessions',
    '/cluster/file%3A%2F%2Fhost/api/sessions', '/cluster/https%3A%2F%2Fpeer.example%3Fq%3D1/api/sessions',
    '/cluster/https%253A%252F%252Fpeer.example/api/sessions', '/cluster/https%3A%2F%2Fpeer.example%5C/api/sessions',
    // local-only routes are never proxied
    `${PEER}/api/cluster/sessions`, `${PEER}/api/usage-freeze`, `${PEER}/api/scoped-token/self`,
  ];
  for (const p of ok) test(`GET ${p} is allowed`, () => expect(readAllowed('GET', p)).toBe(true));
  for (const p of refused) test(`GET ${p} is refused`, () => expect(readAllowed('GET', p)).toBe(false));
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'get', undefined]) {
    test(`${m} on an allowed route is refused`, () => expect(readAllowed(m, '/api/sessions')).toBe(false));
  }
  for (const u of ['https://peer.example', 'https://peer.example:8443', 'http://10.0.0.5:7681', 'https://peer.example/', 'http://[::1]:7681']) {
    test(`the path the MCP client builds for peer ${u} passes`, () => {
      const T = require('../lib/wt-mcp-tools');
      expect(readAllowed('GET', `${T.routeBase({ serverUrl: u })}/api/sessions`)).toBe(true);
    });
  }
  test('lib/wt-mcp-tools reads the same table (one owner)', () => {
    const T = require('../lib/wt-mcp-tools');
    expect(T.isAllowedGet('/api/sessions')).toBe(true);
    expect(T.isAllowedGet('/api/config')).toBe(false);
    expect(fs.readFileSync(path.join(ROOT, 'lib', 'wt-mcp-tools.js'), 'utf8')).not.toMatch(/\^\\\/api\\\//);
  });
});

// Every route server.js registers, so a route added later - or a grant that widens - is judged
// here without anyone remembering to add it to a list.
function serverRoutes() {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const out = [];
  for (const m of src.matchAll(/^\s*app\.(get|post|put|patch|delete|all|ws)\(\s*(\[[^\]]*\]|'[^']*')/gm)) {
    for (const q of m[2].matchAll(/'([^']*)'/g)) out.push({ verb: m[1], pattern: q[1] });
  }
  return out;
}
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const methodsOf = (verb) => (verb === 'all' ? METHODS : verb === 'ws' ? ['GET'] : [verb.toUpperCase()]);
const concrete = (pattern) => pattern.replace(':serverUrl', encodeURIComponent('https://peer.example'))
  .replace(/:id\b/g, UUID).replace(/:[A-Za-z]+/g, '1').replace('*', 'sessions');
const QUERIES = ['', '?limit=1', '?offset=0&limit=1'];
const passes = (g, method, p) => QUERIES.some((q) => grants.isAllowed([g], method, p + q));

/** What each grant may reach, by route pattern: the whole list, local and through a peer. */
const PEER_READABLE = ['GET /api/sessions', 'GET /api/sessions/:id/recap', 'GET /api/sessions/:id/transcript', 'GET /api/sessions/:id/scrollback'];
const EXPECTED = {
  read: {
    local: ['GET /api/cluster/sessions', 'GET /api/usage-freeze', 'GET /api/scoped-token/self', ...PEER_READABLE],
    peer: PEER_READABLE,
  },
};
/** No grant may ever reach these: they sign in, configure, register peers, run commands or mint and change tokens. */
const NEVER = [
  '/api/auth/token', '/api/auth/tokens', '/api/auth/tokens/:token', '/api/setup', '/login', '/api/config',
  '/api/cluster/register', '/api/cluster/auth', '/api/cluster/auth/:url', '/api/cluster/client-token', '/api/cluster/token',
  '/api/cluster/token/renew', '/api/cluster/peer-tokens/renew', '/api/exec', '/api/restart',
];

test.describe('#686 no grant reaches further than its list', () => {
  const routes = serverRoutes();
  test('the walk sees the server (a broken parser would pass everything vacuously)', () => {
    expect(routes.length).toBeGreaterThan(150);
    for (const p of NEVER) expect(routes.map((r) => r.pattern), p).toContain(p);
    expect(Object.keys(EXPECTED).sort()).toEqual([...grants.GRANT_NAMES].sort());
  });
  for (const g of grants.GRANT_NAMES) {
    test(`grant "${g}" reaches exactly its expected routes, of every route the server has`, () => {
      const local = new Set(); const peer = new Set();
      for (const r of routes) {
        if (r.pattern.startsWith('/cluster/')) continue; // the proxy is judged through `peer` below
        for (const m of methodsOf(r.verb)) {
          if (passes(g, m, concrete(r.pattern))) local.add(`${m} ${r.pattern}`);
          if (passes(g, m, `${PEER}${concrete(r.pattern)}`)) peer.add(`${m} ${r.pattern}`);
        }
      }
      expect([...local].sort()).toEqual([...EXPECTED[g].local].sort());
      expect([...peer].sort()).toEqual([...EXPECTED[g].peer].sort());
    });
    test(`grant "${g}" reaches nothing on the never-list, by any method, local or through a peer`, () => {
      const hits = [];
      for (const pattern of NEVER) {
        for (const m of METHODS) {
          for (const p of [concrete(pattern), `${PEER}${concrete(pattern)}`]) if (passes(g, m, p)) hits.push(`${m} ${p}`);
        }
      }
      expect(hits).toEqual([]);
    });
  }
});

/** Raw GET: the path is sent exactly as given (a WHATWG URL would fold `%2e%2e`). */
function rawRequest(method, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: rawPath, method, headers }, (res) => {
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

// Today's rules are narrow enough to refuse these by themselves, so the path checks are proven
// against a rule with a wide segment: the one a later grant might add.
test('#686 lib/wt-grants: a rule with a wide segment still cannot be walked out of', () => {
  const allowed = grants.makeIsAllowed({ read: [{ method: 'GET', path: /^\/api\/wide\/.+$/, query: /^$/, peer: false }] });
  expect(allowed(['read'], 'GET', '/api/wide/a%20b')).toBe(true);
  for (const p of ['/api/wide/..', '/api/wide/%2e%2e', '/api/wide/a%2F..%2Fexec', '/api/wide//x', '/api/wide/a%5Cb', '/api/wide/%ZZ']) {
    expect(allowed(['read'], 'GET', p), p).toBe(false);
  }
});

test.describe('#686 the server door, on the real test server', () => {
  test.describe.configure({ mode: 'serial' });
  const STORE_FILE = process.env.WT_SCOPED_TOKENS_FILE || '';
  let store; let tokens; let readTok; let expiredTok; let bareTok; let full; let sid; let cookie;

  test.beforeAll(async () => {
    // Never mint into the production store: the suite redirects it (playwright.config.js).
    expect(path.basename(STORE_FILE)).toBe('scoped-tokens.test.json');
    store = rt.createStore(STORE_FILE);
    tokens = store.load();
    readTok = rt.mint(tokens, 'spec-read', ['read']);
    expiredTok = rt.mint(tokens, 'spec-expired', ['read']);
    bareTok = rt.mint(tokens, 'spec-bare', ['read']);
    delete tokens[rt.hashOf(bareTok)].grants;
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
    try { const t = store.load(); rt.revoke(t, 'spec-read'); rt.revoke(t, 'spec-expired'); rt.revoke(t, 'spec-bare'); store.save(t); } catch {}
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
    const r = await rawRequest('GET', `/cluster/${encodeURIComponent('https://no-such-peer.example')}/api/sessions`, bearer(readTok));
    // past the door: the cluster proxy answers (it has no token for a peer that does not exist, so it says 401 in ITS words)
    expect(r.status).toBe(401);
    expect(r.body).toContain('remote server');
  });

  test('the token learns its own grants from the server; nothing else does; a token with no grant may do nothing', async () => {
    const self = await rawRequest('GET', '/api/scoped-token/self', bearer(readTok));
    expect(self.status).toBe(200);
    expect(JSON.parse(self.body)).toEqual({ label: 'spec-read', grants: ['read'], expires: expect.any(Number) });
    expect(self.body).not.toContain(rt.hashOf(readTok));
    expect((await rawRequest('GET', '/api/scoped-token/self', bearer(full))).status).toBe(404);
    for (const p of ['/api/scoped-token/self', '/api/sessions', '/api/cluster/sessions']) {
      expect((await rawRequest('GET', p, bearer(bareTok))).status, p).toBe(403);
    }
  });

  test('401 for no token, a query-string token, an unknown, an expired, a revoked and a malformed one', async () => {
    expect((await rawRequest('GET', '/api/sessions')).status).toBe(401);
    expect((await rawRequest('GET', `/api/sessions?token=${readTok}`)).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(`${rt.PREFIX}${'A'.repeat(43)}`))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(expiredTok))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(readTok.slice(0, -2)))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(rt.hashOf(readTok)))).status).toBe(401); // the stored hash is no credential
    const t = store.load(); const extra = rt.mint(t, 'spec-revoked', ['read']); store.save(t);
    expect((await rawRequest('GET', '/api/sessions', bearer(extra))).status).toBe(200);
    rt.revoke(t, 'spec-revoked'); store.save(t);
    expect((await rawRequest('GET', '/api/sessions', bearer(extra))).status).toBe(401);
  });

  test('the read token is NOT a WebSocket login (?token=), and cannot sign a direct-terminal token (dt)', async () => {
    const enc = encodeURIComponent;
    // positive controls first: a full token and a dt signed with it DO connect
    const okTok = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?token=${enc(full)}`);
    expect(okTok.ws).toBeTruthy(); okTok.ws.close();
    const okDt = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?dt=${enc(mintDirectToken(full, { sid, user: AUTH.user, ttlMs: 30000 }))}`);
    expect(okDt.ws).toBeTruthy(); okDt.ws.close();
    // the same two requests with the read token are refused
    const badTok = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?token=${enc(readTok)}`);
    expect(badTok.ws).toBeNull();
    const forged = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?dt=${enc(mintDirectToken(readTok, { sid, user: AUTH.user, ttlMs: 30000 }))}`);
    expect(forged.ws).toBeNull();
    // and the hash, which is what a stolen copy of the store file would hold, forges nothing either
    const forgedHash = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?dt=${enc(mintDirectToken(rt.hashOf(readTok), { sid, user: AUTH.user, ttlMs: 30000 }))}`);
    expect(forgedHash.ws).toBeNull();
  });
});

// What a granted route ANSWERS matters as much as which routes are granted: the cluster view
// carries a direct-terminal token for a `directConnect` peer (#20), and that token types.
test.describe('#686 through the cluster: a peer, as a scoped token sees it', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(90000);
  const CFG_FILE = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
  const TOK_FILE = process.env.WT_CLUSTER_TOKENS_FILE || path.join(__dirname, '..', 'cluster-tokens.test.json');
  const STORE_FILE = process.env.WT_SCOPED_TOKENS_FILE || '';
  const PEER_TOKEN = crypto.randomBytes(32).toString('hex');
  const PEER_SID = 'cccccccc-3333-4333-8333-333333333333';
  const LIVE_CONFIG_MS = 5600;
  const seen = [];
  let peer; let PEER; let cfgBefore; let store; let readTok; let cookie; let full; let fullAuth;

  test.beforeAll(async () => {
    expect(path.basename(STORE_FILE)).toBe('scoped-tokens.test.json');
    peer = http.createServer((req, res) => {
      seen.push(req.url);
      const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/api/sessions') return send(200, [{ id: PEER_SID, name: 'peer-row', status: 'idle', lastActivity: Date.now() }]);
      if (req.url === '/api/version') return send(200, { version: '0.0.0', hash: 'fake', capabilities: [] });
      return send(200, { ok: true });
    });
    await new Promise((r) => peer.listen(0, '127.0.0.1', () => r(undefined)));
    PEER = `http://127.0.0.1:${/** @type {any} */ (peer.address()).port}`;
    store = rt.createStore(STORE_FILE);
    const t = store.load(); readTok = rt.mint(t, 'spec-cluster', ['read']); store.save(t);
    cookie = await authCtx();
    const r = await cookie.post('/api/auth/token', { data: { user: AUTH.user, password: AUTH.password, label: 'spec-686-cluster' } });
    full = (await r.json()).token;
    fullAuth = { Authorization: `Bearer ${full}` };
    let tokens = {};
    try { tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); } catch { /* first to need it */ }
    tokens[PEER] = { token: PEER_TOKEN, name: 'directpeer', authenticated: Date.now() };
    fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2));
    cfgBefore = fs.existsSync(CFG_FILE) ? fs.readFileSync(CFG_FILE, 'utf8') : null;
    fs.writeFileSync(CFG_FILE, JSON.stringify({ ...(cfgBefore ? JSON.parse(cfgBefore) : {}), cluster: [{ name: 'directpeer', url: PEER, directConnect: true }] }, null, 2));
    await new Promise((res) => setTimeout(res, LIVE_CONFIG_MS));
  });
  test.afterAll(async () => {
    await restoreTestConfig(CFG_FILE, cfgBefore, LIVE_CONFIG_MS);
    try { const tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); delete tokens[PEER]; fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2)); } catch {}
    try { const t = store.load(); rt.revoke(t, 'spec-cluster'); store.save(t); } catch {}
    try { await cookie.delete(`/api/auth/tokens/${full}`); } catch {}
    try { await cookie.dispose(); } catch {}
    await new Promise((r) => peer.close(r));
  });

  const peerRow = async (headers) => {
    const r = await rawRequest('GET', '/api/cluster/sessions', headers);
    expect(r.status).toBe(200);
    return { body: r.body, row: JSON.parse(r.body).sessions.find((s) => s.id === PEER_SID) };
  };

  test('a scoped token gets the peer rows without the direct-terminal token; a full one still has it', async () => {
    const before = await peerRow(fullAuth);
    expect(before.row.directToken).toBeTruthy();   // positive control: this peer does mint
    const scoped = await peerRow({ Authorization: `Bearer ${readTok}` });
    expect(scoped.row.name).toBe('peer-row');
    expect(scoped.row).not.toHaveProperty('directToken');
    expect(scoped.row).not.toHaveProperty('directUrl');
    expect(scoped.body).not.toMatch(/directToken|directUrl|[?&]dt=/);
    // the cached answer is shared: what a scoped caller was not given is still there for a full one
    expect((await peerRow(fullAuth)).row.directToken).toBeTruthy();
  });

  test('no granted route answers with a credential', async () => {
    const enc = encodeURIComponent(PEER);
    const secrets = [PEER_TOKEN, full, readTok, readHookToken()].filter(Boolean);
    expect(secrets.length).toBe(4);
    for (const p of ['/api/cluster/sessions', '/api/usage-freeze', '/api/scoped-token/self', '/api/sessions',
      `/cluster/${enc}/api/sessions`, `/cluster/${enc}/api/sessions/${PEER_SID}/recap`]) {
      const r = await rawRequest('GET', p, { Authorization: `Bearer ${readTok}` });
      expect(r.status, p).toBe(200);
      for (const s of secrets) expect(r.body.includes(s), p).toBe(false);
      expect(r.body, p).not.toMatch(/directToken|directUrl|[?&]dt=/);
    }
  });

  test('the proxy sends a peer the query it was asked with, never our own token in it', async () => {
    const base = `/cluster/${encodeURIComponent(PEER)}/api/sessions/${PEER_SID}`;
    const sent = async (p, headers) => {
      seen.length = 0;
      expect((await rawRequest('GET', p, headers)).status, p).toBe(200);
      return seen.filter((u) => u.startsWith(`/api/sessions/${PEER_SID}`));
    };
    const read = { Authorization: `Bearer ${readTok}` };
    expect(await sent(`${base}/scrollback?offset=5&limit=7`, read)).toEqual([`/api/sessions/${PEER_SID}/scrollback?offset=5&limit=7`]);
    expect(await sent(`${base}/transcript?limit=3&before=ab%3D1`, read)).toEqual([`/api/sessions/${PEER_SID}/transcript?limit=3&before=ab%3D1`]);
    // a full token in the query string authenticates HERE and stops here
    expect(await sent(`${base}/transcript?token=${encodeURIComponent(full)}&limit=3&dt=y`)).toEqual([`/api/sessions/${PEER_SID}/transcript?limit=3`]);
    // the key is judged DECODED, as the peer would read it
    expect(await sent(`${base}/transcript?%74oken=${encodeURIComponent(full)}&limit=3`, fullAuth)).toEqual([`/api/sessions/${PEER_SID}/transcript?limit=3`]);
    expect(await sent(`${base}/transcript?token=${encodeURIComponent(full)}`)).toEqual([`/api/sessions/${PEER_SID}/transcript`]);
    // every spelling the server's own parser reads as `token` or `dt`, not only the plain one
    expect(await sent(`${base}/transcript?[token]=${encodeURIComponent(full)}&limit=3`)).toEqual([`/api/sessions/${PEER_SID}/transcript?limit=3`]);
    for (const key of ['%5Btoken%5D', 'token[]', 'token[0]', '[dt]']) {
      expect(await sent(`${base}/transcript?${key}=x&limit=3`, fullAuth), key).toEqual([`/api/sessions/${PEER_SID}/transcript?limit=3`]);
    }
  });
});

test.describe('#686 one reader: nothing but the auth gate opens the scoped-token store', () => {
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
    expect(server.split('scopedTokenStore.load(').length - 1).toBe(1);
    expect(server.split('scopedTokensLib.verify(').length - 1).toBe(1);
    const allowed = new Set(['server.js', 'lib/scoped-tokens.js', 'scripts/wt-scoped-token.js', 'scripts/reset-test-run-files.js', 'playwright.config.js', 'tests/wt-scoped-token.spec.js', 'tests/wt-gateway.spec.js']);
    const hits = walk(ROOT).map((f) => path.relative(ROOT, f).replace(/\\/g, '/')).filter((rel) => {
      if (allowed.has(rel)) return false;
      // code only: a comment may NAME lib/scoped-tokens.js; nothing else may require it or read the store
      return /require\([^)]*scoped-tokens|scopedTokensLib|scopedTokenStore|WT_SCOPED_TOKENS_FILE/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    });
    expect(hits).toEqual([]);
  });
  test('no server or gateway code mints: only the CLI does', () => {
    expect(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8')).not.toMatch(/scopedTokensLib\.(mint|revoke)|scopedTokenStore\.save/);
  });
  test('the dt candidate list and verifyApiToken never see the scoped store', () => {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const i = server.indexOf('function verifyApiToken(');
    expect(server.slice(i, i + 400)).not.toMatch(/scoped/i);
    const j = server.indexOf('const candidates = Object.keys(apiTokens)');
    expect(j).toBeGreaterThan(0);
    expect(server.slice(j, j + 200)).not.toMatch(/scoped/i);
  });
});
