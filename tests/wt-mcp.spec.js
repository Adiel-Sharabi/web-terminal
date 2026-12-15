// @ts-check
// scripts/wt-mcp.js as a real stdio process: the MCP handshake, its token choice, that it only
// ever sends GETs, and wt_wait's lifecycle (a server hiccup is not "gone", a cancelled call gets
// no answer and stops polling, stdin closing ends the process). A stub server plays the
// web-terminal API so each case is exact; the last block runs against the real test server.
const { test, expect, request: pwRequest } = require('@playwright/test');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const CLI = path.join(__dirname, '..', 'scripts', 'wt-mcp.js');
const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const SELF = 'eeeeeeee-5555-4555-8555-555555555555';

/** A child speaking JSON-RPC over stdio; `ask` sends a request and resolves with its response. */
function startMcp(env) {
  const child = spawn(process.execPath, [CLI], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const waiters = new Map();
  const seen = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!l.trim()) continue;
      const m = JSON.parse(l);
      seen.push(m);
      const w = waiters.get(m.id);
      if (w) { waiters.delete(m.id); w(m); }
    }
  });
  let next = 1;
  const write = (o) => child.stdin.write(JSON.stringify(o) + '\n');
  const ask = (method, params) => { const id = next++; const p = new Promise((r) => waiters.set(id, r)); write({ jsonrpc: '2.0', id, method, params }); return { id, p }; };
  const call = async (name, args) => (await ask('tools/call', { name, arguments: args }).p).result;
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  return { child, ask, call, write, seen, exited };
}

/** A stub web-terminal: [state] decides each answer; every request is recorded. */
async function startStub(state) {
  const reqs = [];
  const server = http.createServer((req, res) => {
    reqs.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/api/cluster/sessions') return json(200, { sessions: state.cluster(), servers: [{ name: 'Stub', url: null, online: true, version: '9.9.9 (x)' }] });
    if (req.url === '/api/usage-freeze') return json(200, { frozen: false });
    if (req.url === '/api/sessions') { const v = state.local(); return v === 500 ? json(500, { error: 'worker' }) : json(200, v); }
    return json(404, { error: 'no' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = /** @type {any} */ (server.address()).port;
  return { server, port, reqs, close: () => new Promise((r) => server.close(r)) };
}

function tokenFile(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mcp-'));
  const f = path.join(dir, 'api-tokens.json');
  fs.writeFileSync(f, JSON.stringify(entries));
  return f;
}

const future = (h) => new Date(Date.now() + h * 3600000).toISOString();
const row = (id, status, kind = 'done') => ({ id, name: 'n-' + id.slice(0, 4), status, server: 'Stub', serverUrl: null, reason: { kind, text: '' } });

test.describe('wt-mcp over stdio (stub server)', () => {
  let stub; let mcp; let state;
  test.beforeEach(async () => {
    state = { cluster: () => [row(ID_A, 'working', 'working'), row(ID_B, 'idle')], local: () => [row(ID_A, 'working', 'working'), row(ID_B, 'idle')] };
    stub = await startStub(state);
    const tokens = tokenFile({
      newestOther: { label: 'client:companion', created: new Date().toISOString(), expires: future(48) },
      mine: { label: 'client:wt-mcp', created: new Date().toISOString(), expires: future(24) },
    });
    mcp = startMcp({ WT_API_TOKENS_FILE: tokens, WT_SESSION_PORT: String(stub.port), WT_MCP_POLL_MS: '40', WT_SESSION_ID: SELF });
  });
  test.afterEach(async () => { try { mcp.child.kill(); } catch {} await stub.close(); });

  test('initialize echoes a supported version, else offers the newest; tools are static', async () => {
    const a = (await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }).p).result;
    expect(a.protocolVersion).toBe('2025-06-18');
    expect(a.capabilities.tools.listChanged).toBe(false);
    expect(a.instructions).toMatch(/wt_wait/);
    const b = (await mcp.ask('initialize', { protocolVersion: '1999-01-01' }).p).result;
    expect(b.protocolVersion).toBe(require('../lib/wt-mcp-tools').PROTOCOL_VERSIONS[0]);
    const list = (await mcp.ask('tools/list', {}).p).result;
    expect(list.tools.map((t) => t.name)).toEqual(['wt_sessions', 'wt_session', 'wt_read', 'wt_wait']);
  });

  test('one version: serverInfo.version and the first line of wt_sessions both read WT_MCP_VERSION', async () => {
    const T = require('../lib/wt-mcp-tools');
    expect(T.WT_MCP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    const info = (await mcp.ask('initialize', { protocolVersion: '2025-06-18' }).p).result.serverInfo;
    expect(info.version).toBe(T.WT_MCP_VERSION);
    const text = (await mcp.call('wt_sessions', {})).content[0].text;
    expect(text.split('\n')[0]).toBe(`wt-mcp ${info.version}`);
  });

  test('notifications get no answer; unknown methods and tools are protocol errors', async () => {
    mcp.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect((await mcp.ask('bogus', {}).p).error.code).toBe(-32601);
    expect((await mcp.ask('tools/call', { name: 'wt_exec', arguments: {} }).p).error.code).toBe(-32602);
    expect(mcp.seen.every((m) => m.id !== undefined)).toBe(true);
  });

  test('uses its own client:wt-mcp token, and only ever sends GETs', async () => {
    const r = await mcp.call('wt_sessions', {});
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('Stub(up 9.9.9)');
    await mcp.call('wt_wait', { ids: [ID_B], until: 'idle' });
    expect(stub.reqs.length).toBeGreaterThan(0);
    expect(stub.reqs.every((q) => q.method === 'GET')).toBe(true);
    expect(stub.reqs.every((q) => q.auth === 'Bearer mine')).toBe(true);
  });

  test('wt_wait returns the change, and a worker hiccup (500) is not "gone"', async () => {
    let n = 0;
    state.local = () => { n++; if (n <= 3) return 500; if (n <= 5) return [row(ID_A, 'working', 'working')]; return [row(ID_A, 'idle', 'you')]; };
    const r = await mcp.call('wt_wait', { ids: [ID_A], until: 'change', timeoutSec: 30 });
    expect(r.content[0].text).toMatch(/aaaaaaaa "n-aaaa": working -> idle \(you: \) \[changed\]/);
    expect(r.content[0].text).not.toContain('gone');
  });

  test('gone only after two answers in a row without it', async () => {
    let n = 0;
    state.local = () => { n++; if (n === 1) return []; if (n === 2) return [row(ID_A, 'working', 'working')]; return []; };
    const r = await mcp.call('wt_wait', { ids: [ID_A], until: 'gone', timeoutSec: 30 });
    expect(r.content[0].text).toContain('gone (closed)');
    expect(n).toBeGreaterThanOrEqual(4);
  });

  test('an ambiguous or unknown id is a tool error naming the problem', async () => {
    const r = await mcp.call('wt_session', { id: 'ffff' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/no session ffff/);
  });

  test('a cancelled wait gets no answer and stops polling', async () => {
    state.local = () => [row(ID_A, 'working', 'working')];
    const { id } = mcp.ask('tools/call', { name: 'wt_wait', arguments: { ids: [ID_A], timeoutSec: 60 } });
    await new Promise((r) => setTimeout(r, 300));
    mcp.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'test' } });
    await new Promise((r) => setTimeout(r, 300));
    const polls = stub.reqs.filter((q) => q.url === '/api/sessions').length;
    await new Promise((r) => setTimeout(r, 500));
    expect(stub.reqs.filter((q) => q.url === '/api/sessions').length).toBe(polls);
    expect((await mcp.ask('ping', {}).p).result).toEqual({});
    expect(mcp.seen.some((m) => m.id === id)).toBe(false);
  });

  test('stdin closing still lets a running read answer', async () => {
    const { id, p } = mcp.ask('tools/call', { name: 'wt_sessions', arguments: {} });
    mcp.child.stdin.end();
    const res = await Promise.race([p, new Promise((r) => setTimeout(() => r(null), 3000))]);
    expect(res && res.id).toBe(id);
    expect(res.result.content[0].text).toContain('Stub(up 9.9.9)');
    expect(await mcp.exited).toBe(0);
  });

  test('until gone on a FULL id no machine lists answers "already gone" (a prefix stays an error)', async () => {
    const gone = 'dddddddd-4444-4444-8444-444444444444';
    const r = await mcp.call('wt_wait', { ids: [gone], until: 'gone' });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('dddddddd: already gone');
    const p = await mcp.call('wt_wait', { ids: ['dddd'], until: 'gone' });
    expect(p.isError).toBe(true);
  });

  test('stdin closing ends the process, even mid-wait', async () => {
    mcp.ask('tools/call', { name: 'wt_wait', arguments: { ids: [ID_A], timeoutSec: 60 } });
    await new Promise((r) => setTimeout(r, 200));
    mcp.child.stdin.end();
    const code = await Promise.race([mcp.exited, new Promise((r) => setTimeout(() => r('still running'), 3000))]);
    expect(code).toBe(0);
  });
});

test.describe('wt-mcp against the real test server', () => {
  const BASE = 'http://127.0.0.1:17681';
  let ctx; let token; let sessionId; let mcp;

  test.beforeAll(async () => {
    const login = await (await pwRequest.newContext({ baseURL: BASE })).post('/login', { form: { user: 'testuser', password: 'testpass:colon' }, maxRedirects: 0 });
    ctx = await pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { Cookie: login.headers()['set-cookie'].split(';')[0] } });
    token = (await (await ctx.post('/api/cluster/client-token', { data: { label: 'wt-mcp' } })).json()).token;
    sessionId = (await (await ctx.post('/api/sessions', { data: { name: `WtMcp-${Date.now()}` } })).json()).id;
    mcp = startMcp({ WT_API_TOKENS_FILE: tokenFile({ [token]: { label: 'client:wt-mcp', expires: future(24) } }), WT_SESSION_PORT: '17681', WT_MCP_POLL_MS: '200', WT_SESSION_ID: sessionId });
  });
  test.afterAll(async () => {
    try { mcp.child.kill(); } catch {}
    if (sessionId) await ctx.delete(`/api/sessions/${sessionId}`).catch(() => {});
  });

  test('lists, shows and reads a real session, then sees it gone', async () => {
    const list = await mcp.call('wt_sessions', {});
    expect(list.isError).toBeFalsy();
    expect(list.content[0].text).toContain(sessionId.slice(0, 8));
    const one = await mcp.call('wt_session', { id: 'me' });
    expect(one.isError).toBeFalsy();
    expect(one.content[0].text).toContain(`session ${sessionId}`);
    const term = await mcp.call('wt_read', { id: sessionId.slice(0, 8), what: 'terminal', limit: 500 });
    expect(term.isError).toBeFalsy();
    expect(term.content[0].text).toMatch(/^terminal tail/);
    const waiting = mcp.call('wt_wait', { ids: [sessionId], until: 'gone', timeoutSec: 30 });
    await new Promise((r) => setTimeout(r, 400));
    expect((await ctx.delete(`/api/sessions/${sessionId}`)).ok()).toBe(true);
    const gone = await waiting;
    expect(gone.content[0].text).toContain('gone (closed)');
    sessionId = null;
  });
});
