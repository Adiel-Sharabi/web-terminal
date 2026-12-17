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
const fs = require('fs');
const http = require('http');
const path = require('path');
const rt = require('../lib/scoped-tokens');
const grants = require('../lib/wt-grants');
const { mintDirectToken } = require('../lib/cluster-token');
const { AUTH, authCtx, BASE } = require('./test-helpers');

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
