// @ts-check
// #686 - scripts/wt-gateway.js, the public connector's MCP endpoint: what it refuses before
// anything is read, that a token is judged by web-terminal and not by the gateway, what it
// forwards, and what it writes down. A stub plays web-terminal so each case is exact; the
// last block runs against the real test server.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createGateway, createCounter, MCP_PATH, BODY_MAX, FAIL_MAX, FAIL_GLOBAL_MAX, PROBE_MAX } = require('../scripts/wt-gateway');
const rt = require('../lib/scoped-tokens');
const T = require('../lib/wt-mcp-tools');
const { authCtx, BASE } = require('./test-helpers');

const ROOT = path.join(__dirname, '..');
/** The whole program: what is deployed, with no npm module and no token store. */
const GATEWAY_FILES = ['lib/ansi.js', 'lib/wt-grants.js', 'lib/wt-mcp-server.js', 'lib/wt-mcp-tools.js', 'scripts/wt-gateway.js'];
const newToken = () => `wts_${crypto.randomBytes(32).toString('base64url')}`;
const GOOD = newToken();
const NOTHING_GRANTED = newToken();
const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const row = (over = {}) => ({ id: ID_A, name: 'secret-session-name', status: 'working', server: 'Stub', serverUrl: null, reason: { kind: 'working', text: '' }, ...over });

/** A stub web-terminal: knows two tokens, records every request. */
async function startStub() {
  const reqs = [];
  const state = { rows: [row()], down: false, selfDelayMs: 0 };
  const grantsOf = { [`Bearer ${GOOD}`]: ['read'], [`Bearer ${NOTHING_GRANTED}`]: ['somethingelse'] };
  const server = http.createServer((req, res) => {
    reqs.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const grants = grantsOf[String(req.headers.authorization)];
    if (state.down) return send(500, { error: 'down' });
    if (!grants) return send(401, { error: 'Unauthorized' });
    if (req.url === '/api/scoped-token/self') return void setTimeout(() => send(200, { label: 'stub-label', grants, expires: Date.now() + 1000 }), state.selfDelayMs);
    if (req.url === '/api/cluster/sessions') return send(200, { sessions: state.rows, servers: [{ name: 'Stub', url: null, online: true, version: '9' }] });
    if (req.url === '/api/usage-freeze') return send(200, { frozen: false });
    if (req.url === '/api/sessions') return send(200, state.rows);
    return send(404, { error: 'no' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const url = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  return { url, reqs, state, close: () => new Promise((r) => server.close(r)) };
}

async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  return /** @type {any} */ (server.address()).port;
}

/** One request to the gateway. [body]: an object is sent as JSON, a string as it is. */
function send(port, { method = 'POST', url = MCP_PATH, token, headers = {}, body } = {}) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: h }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out, json: out ? JSON.parse(out) : null }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end(text);
  });
}
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const callTool = (name, args = {}) => rpc('tools/call', { name, arguments: args });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.describe('#686 the gateway (stub web-terminal)', () => {
  let stub; let gw; let port; let lines; let clock;

  test.beforeEach(async () => {
    stub = await startStub();
    lines = [];
    clock = { offset: 0 };
    gw = createGateway({ upstream: stub.url, log: (l) => lines.push(l), pollMs: 40, waitCapSec: 1, now: () => Date.now() + clock.offset });
    port = await listen(gw);
  });
  test.afterEach(async () => {
    gw.closeAllConnections();
    await new Promise((r) => gw.close(r));
    stub.state.down = false;
    await stub.close();
  });

  test('only POST /wt/mcp exists; nothing else reaches web-terminal', async () => {
    for (const url of ['/', '/login', '/api/sessions', '/api/exec', '/wt/mcp/x', '/wt/mcp/', '/wt', '/.well-known/oauth-protected-resource']) {
      expect((await send(port, { url, token: GOOD, body: rpc('ping') })).status, url).toBe(404);
    }
    for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS', 'HEAD']) {
      const r = await send(port, { method, token: GOOD });
      expect(r.status, method).toBe(405);
    }
    expect(stub.reqs).toEqual([]);
  });

  test('no token, a wrong shape, a full-token shape and an unknown token are 401; the body is never acted on', async () => {
    const attempts = [undefined, 'x', 'a'.repeat(64), `wts_${'a'.repeat(10)}`, newToken()];
    for (const token of attempts) {
      const r = await send(port, { token, body: callTool('wt_sessions') });
      expect(r.status, String(token)).toBe(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.headers.connection).toBe('close');   // the unread body goes with the connection
      expect(r.body).toBe('');
    }
    // only the well-shaped unknown one was worth asking web-terminal about
    expect(stub.reqs.map((q) => q.url)).toEqual(['/api/scoped-token/self']);
  });

  test('a browser origin that is not allowed is 403; claude.ai and no origin pass', async () => {
    expect((await send(port, { token: GOOD, headers: { Origin: 'https://evil.example' }, body: rpc('ping') })).status).toBe(403);
    expect((await send(port, { token: GOOD, headers: { Origin: 'null' }, body: rpc('ping') })).status).toBe(403);
    expect(stub.reqs).toEqual([]);
    expect((await send(port, { token: GOOD, headers: { Origin: 'https://claude.ai' }, body: rpc('ping') })).status).toBe(200);
    expect((await send(port, { token: GOOD, body: rpc('ping') })).status).toBe(200);
  });

  test('initialize, then exactly the granted tools, with wt_wait cut to the cap', async () => {
    const init = await send(port, { token: GOOD, body: rpc('initialize', { protocolVersion: '2025-06-18' }) });
    expect(init.json.result.protocolVersion).toBe('2025-06-18');
    expect(init.headers['content-type']).toBe('application/json');
    const list = (await send(port, { token: GOOD, body: rpc('tools/list') })).json.result.tools;
    expect(list.map((t) => t.name)).toEqual(T.TOOLS.map((t) => t.name));
    expect(list.find((t) => t.name === 'wt_wait').inputSchema.properties.timeoutSec.maximum).toBe(1);
    // the shared list itself is untouched
    expect(T.TOOLS.find((t) => t.name === 'wt_wait').inputSchema.properties.timeoutSec.maximum).toBe(T.WAIT_MAX_SEC);
  });

  test('a token without the grant sees no tool and can call none', async () => {
    expect((await send(port, { token: NOTHING_GRANTED, body: rpc('tools/list') })).json.result.tools).toEqual([]);
    const r = await send(port, { token: NOTHING_GRANTED, body: callTool('wt_sessions') });
    expect(r.json.error.message).toContain('unknown tool');
    expect(stub.reqs.map((q) => q.url).filter((u) => u !== '/api/scoped-token/self')).toEqual([]);
    expect(lines.some((l) => l.includes('\twt_sessions\trefused\t'))).toBe(true);
  });

  test('a tool call reads through with the caller\'s own token, GET only, and writes one audit line with no content', async () => {
    const r = await send(port, { token: GOOD, body: callTool('wt_sessions') });
    expect(r.json.result.content[0].text).toContain('secret-session-name');
    expect(new Set(stub.reqs.map((q) => q.auth))).toEqual(new Set([`Bearer ${GOOD}`]));
    expect(new Set(stub.reqs.map((q) => q.method))).toEqual(new Set(['GET']));
    const calls = lines.filter((l) => l.includes('wt_sessions'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^\S+\tstub-label\twt_sessions\tok\t\d+ms$/);
    const unknown = await send(port, { token: GOOD, body: callTool('wt_<script>\nforged') });
    expect(unknown.json.error.code).toBe(-32602);
    expect(lines.join('\n')).not.toMatch(/forged|secret-session-name|wts_/);
    expect(lines[lines.length - 1]).toContain('\tunknown\trefused\t');
  });

  test('a notification is 202; a batch, bad JSON, another content type, a huge body and a bad version are refused', async () => {
    expect((await send(port, { token: GOOD, body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status).toBe(202);
    // a tools/call with no id runs nothing, so the audit does not call it cancelled
    expect((await send(port, { token: GOOD, body: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'wt_sessions' } } })).status).toBe(202);
    expect(lines[lines.length - 1]).toContain('\twt_sessions\tignored\t');
    expect((await send(port, { token: GOOD, body: [rpc('ping')] })).status).toBe(400);
    expect((await send(port, { token: GOOD, body: '{nope' })).json.error.code).toBe(-32700);
    expect((await send(port, { token: GOOD, body: 'null' })).status).toBe(400);
    expect((await send(port, { token: GOOD, headers: { 'Content-Type': 'text/plain' }, body: rpc('ping') })).status).toBe(415);
    expect((await send(port, { token: GOOD, body: JSON.stringify(rpc('ping', { pad: 'x'.repeat(BODY_MAX) })) })).status).toBe(413);
    expect((await send(port, { token: GOOD, headers: { 'MCP-Protocol-Version': '1999-01-01' }, body: rpc('ping') })).status).toBe(400);
    expect((await send(port, { token: GOOD, headers: { 'MCP-Protocol-Version': '2025-06-18' }, body: rpc('ping') })).status).toBe(200);
  });

  const from = (ip) => ({ 'X-Forwarded-For': `6.6.6.6, ${ip}` });
  /** [n] refused requests with no token, which cost web-terminal nothing. */
  const fail = async (n, ip) => {
    for (let i = 0; i < n; i++) expect((await send(port, { headers: from(ip(i)), body: rpc('ping') })).status).toBe(401);
  };
  const status = async (ip, token) => (await send(port, { token, headers: from(ip), body: rpc('ping') })).status;

  test('repeated failures from one address are 429; an accepted token is never blocked by them; the window passes', async () => {
    expect(await status('10.0.0.1', GOOD)).toBe(200);
    for (let i = 0; i < FAIL_MAX; i++) expect(await status('10.0.0.1', newToken())).toBe(401);
    const asked = stub.reqs.length;
    const r = await send(port, { headers: from('10.0.0.1'), body: rpc('ping') });
    expect([r.status, r.headers.connection]).toEqual([429, 'close']);
    expect(await status('10.0.0.1', 'x')).toBe(429);
    expect(stub.reqs.length).toBe(asked);   // a blocked address costs web-terminal nothing for these
    expect(await status('10.0.0.1', GOOD)).toBe(200);
    expect(await status('10.0.0.2', newToken())).toBe(401);
    clock.offset = 61000;
    expect(await status('10.0.0.1', 'x')).toBe(401);
  });

  // claude.ai sends every user from the same few addresses, and a gateway just started (or a new
  // token) has accepted nothing yet: junk from such an address must not lock the owner out.
  test('a token not accepted yet is still checked from a blocked address, within one small budget', async () => {
    await fail(FAIL_MAX, () => '10.0.0.9');
    expect(await status('10.0.0.9')).toBe(429);
    expect(await status('10.0.0.9', GOOD)).toBe(200);
    for (let i = 1; i < PROBE_MAX; i++) expect(await status('10.0.0.9', newToken())).toBe(401);
    const asked = stub.reqs.length;
    expect(await status('10.0.0.9', newToken())).toBe(429);
    expect(stub.reqs.length).toBe(asked);
    expect(await status('10.0.0.9', GOOD)).toBe(200);   // accepted by now: outside the budget
  });

  test('many addresses share one budget, past which a new address is held to it too', async () => {
    await fail(FAIL_GLOBAL_MAX, (i) => `10.1.${i % 250}.${Math.floor(i / 250)}`);
    expect(await status('10.2.0.1')).toBe(429);
    expect(await status('10.2.0.1', GOOD)).toBe(200);
    clock.offset = 61000;
    expect(await status('10.2.0.1')).toBe(401);
  });

  test('a block is not lifted by a crowd of other keys, only by its window', () => {
    let t = 0;
    const c = createCounter(2, 60000, () => t);
    c.add('a'); c.add('a');
    for (let i = 0; i < 5000; i++) c.add(`k${i}`);
    expect(c.full('a')).toBe(true);
    t = 61000;
    expect(c.full('a')).toBe(false);
    c.add('b'); c.add('b');
    expect(c.full('b')).toBe(true);   // what expired made room
  });

  test('web-terminal failing is 503, not a refusal of the token', async () => {
    stub.state.down = true;
    expect((await send(port, { token: GOOD, body: rpc('ping') })).status).toBe(503);
  });

  test('a wait is held to the cap', async () => {
    const t0 = Date.now();
    const r = await send(port, { token: GOOD, body: callTool('wt_wait', { ids: [ID_A], timeoutSec: 1800 }) });
    expect(r.json.result.content[0].text).toContain('timeout after 1 s');
    expect(Date.now() - t0).toBeLessThan(10000);
  });

  const waitRequest = (p) => {
    const req = http.request({ host: '127.0.0.1', port: p, path: MCP_PATH, method: 'POST', headers: { Authorization: `Bearer ${GOOD}`, 'Content-Type': 'application/json' } });
    req.on('error', () => {});
    req.end(JSON.stringify(callTool('wt_wait', { ids: [ID_A] })));
    return req;
  };

  test('a caller that hangs up mid-wait cancels it: no more polling, and the audit says so', async () => {
    const slow = createGateway({ upstream: stub.url, log: (l) => lines.push(l), pollMs: 40, waitCapSec: 30 });
    const req = waitRequest(await listen(slow));
    await expect.poll(() => stub.reqs.filter((q) => q.url === '/api/sessions').length).toBeGreaterThan(2);
    req.destroy();
    await expect.poll(() => lines.filter((l) => l.includes('\twt_wait\tcancelled\t')).length).toBe(1);
    const settled = stub.reqs.length;
    await sleep(300);
    expect(stub.reqs.length).toBe(settled);
    slow.closeAllConnections();
    await new Promise((r) => slow.close(r));
  });

  test('a caller that hangs up while its token is being checked never has its call run, and its request ends', async () => {
    let handled = 0;
    const g = createGateway({ upstream: stub.url, log: (l) => lines.push(l), pollMs: 40, onHandled: () => { handled += 1; } });
    const p = await listen(g);
    stub.state.selfDelayMs = 300;
    const req = waitRequest(p);
    await expect.poll(() => stub.reqs.length, { intervals: [10] }).toBe(1);
    req.destroy();
    await expect.poll(() => handled).toBe(1);
    // and one that leaves with its body half sent
    const half = http.request({ host: '127.0.0.1', port: p, path: MCP_PATH, method: 'POST', headers: { Authorization: `Bearer ${GOOD}`, 'Content-Type': 'application/json', 'Content-Length': '1000' } });
    half.on('error', () => {});
    half.write('{"jsonrpc"');
    await expect.poll(() => stub.reqs.length, { intervals: [10] }).toBe(2);
    await sleep(500);
    half.destroy();
    await expect.poll(() => handled).toBe(2);
    expect(stub.reqs.map((q) => q.url)).toEqual(['/api/scoped-token/self', '/api/scoped-token/self']);
    g.closeAllConnections();
    await new Promise((r) => g.close(r));
  });
});

test.describe('#686 the gateway: what it is made of', () => {
  test('it sends a token only to a loopback web-terminal', () => {
    for (const upstream of ['http://peer.example:7681', 'https://127.0.0.1:7681', 'http://127.0.0.1:7681/x', 'http://u:p@127.0.0.1:7681', 'http://127.0.0.1.evil.example']) {
      expect(() => createGateway({ upstream }), upstream).toThrow(/upstream/);
    }
    expect(() => createGateway({ upstream: 'http://127.0.0.1:7681' })).not.toThrow();
  });
  test('it needs these files and nothing else', () => {
    const out = execFileSync(process.execPath, ['-e', 'require(process.argv[1]); console.log(JSON.stringify(Object.keys(require.cache)))', path.join(ROOT, 'scripts', 'wt-gateway.js')], { encoding: 'utf8' });
    const files = JSON.parse(out).map((f) => path.relative(ROOT, f).replace(/\\/g, '/')).sort();
    expect(files).toEqual(GATEWAY_FILES);
  });
  // A second layer under the account it runs as, not a sandbox: it does not limit the network.
  test('under node --permission, given only its own files to read, it serves and can do nothing else', () => {
    test.skip(!process.allowedNodeEnvironmentFlags.has('--permission'), 'this Node has no --permission');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-gw-perm-'));
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, `
      const fs = require('fs'); const http = require('http');
      const [, , gateway, secret] = process.argv;
      const { createGateway } = require(gateway);
      const code = (fn) => { try { fn(); return 'ALLOWED'; } catch (e) { return e.code; } };
      const stub = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end('{"label":"x","grants":["read"]}'); });
      stub.listen(0, '127.0.0.1', () => {
        const gw = createGateway({ upstream: 'http://127.0.0.1:' + stub.address().port });
        gw.listen(0, '127.0.0.1', async () => {
          const r = await fetch('http://127.0.0.1:' + gw.address().port + '/wt/mcp', { method: 'POST', headers: { Authorization: 'Bearer wts_' + 'a'.repeat(43), 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
          console.log(JSON.stringify({ tools: (await r.json()).result.tools.length, read: code(() => fs.readFileSync(secret)), write: code(() => fs.writeFileSync(secret + '.x', 'x')), spawn: code(() => require('child_process').execFileSync(process.execPath, ['-v'])) }));
          process.exit(0);
        });
      });
    `);
    try {
      const allow = [probe, ...GATEWAY_FILES.map((f) => path.join(ROOT, f))].map((f) => `--allow-fs-read=${f}`);
      const out = execFileSync(process.execPath, ['--permission', ...allow, probe, path.join(ROOT, 'scripts', 'wt-gateway.js'), path.join(ROOT, 'package.json')], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
      expect(JSON.parse(out)).toEqual({ tools: T.TOOLS.length, read: 'ERR_ACCESS_DENIED', write: 'ERR_ACCESS_DENIED', spawn: 'ERR_ACCESS_DENIED' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('every tool declares a grant that exists', () => {
    const { GRANT_NAMES } = require('../lib/wt-grants');
    expect(Object.keys(T.TOOL_GRANTS).sort()).toEqual(T.TOOLS.map((t) => t.name).sort());
    for (const g of Object.values(T.TOOL_GRANTS)) expect(GRANT_NAMES).toContain(g);
    expect(T.toolsFor(undefined)).toEqual([]);
    expect(T.toolsFor(['nope'])).toEqual([]);
  });
});

test.describe('#686 the gateway in front of the real test server', () => {
  let cookie; let gw; let port; let store; let token; let sid; let name;
  test.beforeAll(async () => {
    const file = process.env.WT_SCOPED_TOKENS_FILE || '';
    expect(path.basename(file)).toBe('scoped-tokens.test.json');
    store = rt.createStore(file);
    const t = store.load(); token = rt.mint(t, 'spec-gateway', ['read']); store.save(t);
    cookie = await authCtx();
    name = `gw686-${process.pid}-${Date.now()}`;
    const s = await cookie.post('/api/sessions', { data: { cwd: process.env.TEMP || 'C:\\Windows\\Temp', name } });
    expect(s.status()).toBe(200);
    sid = (await s.json()).id;
    gw = createGateway({ upstream: BASE });
    port = await listen(gw);
  });
  test.afterAll(async () => {
    gw.closeAllConnections();
    await new Promise((r) => gw.close(r));
    try { await cookie.delete(`/api/sessions/${sid}`); } catch {}
    try { const t = store.load(); rt.revoke(t, 'spec-gateway'); store.save(t); } catch {}
    try { await cookie.dispose(); } catch {}
  });

  test('a scoped token lists and reads sessions; revoked, the next call is refused', async () => {
    const list = await send(port, { token, body: callTool('wt_sessions', { limit: 200 }) });
    expect(list.status).toBe(200);
    expect(list.json.result.content[0].text).toContain(name);
    const one = await send(port, { token, body: callTool('wt_session', { id: sid }) });
    expect(one.json.result.isError).toBeFalsy();
    expect(one.json.result.content[0].text).toContain(sid);
    const screen = await send(port, { token, body: callTool('wt_read', { id: sid, what: 'terminal' }) });
    expect(screen.json.result.isError).toBeFalsy();
    const t = store.load(); rt.revoke(t, 'spec-gateway'); store.save(t);
    expect((await send(port, { token, body: callTool('wt_sessions') })).status).toBe(401);
  });
});
