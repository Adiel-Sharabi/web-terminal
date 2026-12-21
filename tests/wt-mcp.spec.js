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
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    reqs.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: text ? JSON.parse(text) : undefined });
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (state.http) { const done = state.http(req, text ? JSON.parse(text) : undefined, json); if (done) return; }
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
    expect(list.tools.map((t) => t.name)).toEqual(['wt_sessions', 'wt_session', 'wt_read', 'wt_wait', 'wt_start', 'wt_send', 'wt_close']);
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

  test('a timeout names where the session is NOW, not where it was at the start (until idle, working -> waiting)', async () => {
    let n = 0;
    state.local = () => { n++; return [n <= 2 ? row(ID_A, 'working', 'working') : { ...row(ID_A, 'waiting', 'you'), waitingFor: 'permission' }]; };
    const r = await mcp.call('wt_wait', { ids: [ID_A], until: 'idle', timeoutSec: 10 });
    const text = r.content[0].text;
    expect(text).toContain('timeout after 10 s');
    expect(text).toContain('aaaaaaaa "n-aaaa" waiting/permission');
    expect(text).not.toContain('aaaaaaaa "n-aaaa" working');
  });

  // A server without the #678 proxy fix drops the query: it answers the HEAD of the scrollback (offset 0) to a caller
  // that asked for the tail, and the old client labelled that page the tail.
  test('wt_read terminal refuses a page that does not start where it asked, and reads one that does', async () => {
    let honest = false;
    state.http = (req, body, json) => {
      const m = req.url.match(/^\/api\/sessions\/[0-9a-f-]{36}\/scrollback\?offset=(\d+)&limit=(\d+)$/);
      if (!m) return false;
      const total = 100000;   // over the 4x read window, so the tail does not start at 0
      const start = honest ? Math.min(Number(m[1]), total) : 0;
      return json(200, { data: (honest ? 'NEWEST' : 'OLDEST') + ' terminal line\n', total, offset: start, limit: 20 }) || true;
    };
    const refused = await mcp.call('wt_read', { id: ID_B, what: 'terminal' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/offset/);
    expect(refused.content[0].text).not.toContain('OLDEST');
    honest = true;
    const ok = await mcp.call('wt_read', { id: ID_B, what: 'terminal' });
    expect(ok.isError).toBeFalsy();
    expect(ok.content[0].text).toContain('NEWEST terminal line');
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

// #739: wt_start files ONE start request (POST) and polls it. The stub plays the Mission Control
// authority (or a peer that names it); nothing here starts a session: only the owner's Approve does.
test.describe('wt_start over stdio (stub authority)', () => {
  const REQ = '0a1b2c3d';
  const ASK = { project: 'web-terminal', machine: 'Home', task: 'Fix the login page spacing', waitSec: 20 };
  const OFFICE = 'https://office.example';
  const VIA = '/cluster/' + encodeURIComponent(OFFICE);
  let stub; let mcp; let state; let statuses;
  const posts = () => stub.reqs.filter((q) => q.method === 'POST');
  const spawnMcp = (env = {}) => {
    const tokens = tokenFile({ mine: { label: 'client:wt-mcp', created: new Date().toISOString(), expires: future(24) } });
    mcp = startMcp({ WT_API_TOKENS_FILE: tokens, WT_SESSION_PORT: String(stub.port), WT_MCP_START_POLL_MS: '40', WT_SESSION_ID: SELF, ...env });
  };
  test.beforeEach(async () => {
    statuses = [{ id: REQ, server: 'Home', project: 'web-terminal', status: 'pending', expiresAt: Date.now() + 3600000 }];
    state = {
      cluster: () => [], local: () => [],
      // This server IS the authority unless a test says otherwise.
      http: (req, body, json) => {
        if (req.method === 'POST' && req.url === '/api/mc/start-request') return json(202, { id: REQ, status: 'pending', expiresAt: Date.now() + 3600000, server: 'Home', project: 'web-terminal' }) || true;
        if (req.url === '/api/mc/start-request/' + REQ) { const st = statuses.length > 1 ? statuses.shift() : statuses[0]; return json(200, st) || true; }
        if (req.url === '/api/mc/projects') return json(200, { projects: [{ id: 'web-terminal', name: 'Web Terminal' }, { id: 'am8', name: 'Amadeus' }] }) || true;
        return false;
      },
    };
    stub = await startStub(state);
  });
  test.afterEach(async () => { try { mcp.child.kill(); } catch {} await stub.close(); });

  test('files ONE request with the asking session, waits for the answer, and reports the started session', async () => {
    spawnMcp();
    statuses.push({ id: REQ, server: 'Home', project: 'web-terminal', status: 'started', session: { sessionId: ID_A, server: 'Home', name: 'Fix the login page' } });
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/APPROVED and STARTED/);
    expect(r.content[0].text).toContain(ID_A.slice(0, 8));
    expect(posts()).toHaveLength(1);
    expect(posts()[0].url).toBe('/api/mc/start-request');
    expect(posts()[0].body).toEqual({ project: 'web-terminal', server: 'Home', task: 'Fix the login page spacing', from: SELF });
    expect(posts()[0].auth).toBe('Bearer mine');
    expect(stub.reqs.filter((q) => q.url === '/api/mc/start-request/' + REQ).length).toBeGreaterThan(1);
  });

  test('unanswered: returns WAITING with the id to check, and never files a second request', async () => {
    spawnMcp();
    const r = await mcp.call('wt_start', { ...ASK, waitSec: 0 });
    expect(r.content[0].text).toMatch(/WAITING for the owner.*Nothing is running/);
    expect(r.content[0].text).toContain('wt_start request=' + REQ);
    expect(posts()).toHaveLength(1);
    // Checking later is a GET only, never a new request.
    const again = await mcp.call('wt_start', { request: REQ, waitSec: 0 });
    expect(again.content[0].text).toMatch(/WAITING/);
    expect(posts()).toHaveLength(1);
  });

  test('the owner dismissing it is reported as nothing started', async () => {
    spawnMcp();
    statuses.splice(0, 1, { id: REQ, server: 'Home', project: 'web-terminal', status: 'dismissed' });
    const r = await mcp.call('wt_start', ASK);
    expect(r.content[0].text).toMatch(/DISMISSED.*Nothing started/);
  });

  test('a server that is only a peer of the authority is asked through its cluster proxy, for the POST and every read', async () => {
    const was = state.http;
    state.http = (req, body, json) => {
      if (!req.url.startsWith(VIA)) {
        if (req.url.startsWith('/api/mc/')) return json(409, { role: 'peer', authority: { name: 'Office', url: OFFICE } }) || true;
        return false;
      }
      const inner = req.url.slice(VIA.length);
      return was({ ...req, url: inner, method: req.method }, body, json);
    };
    spawnMcp();
    statuses.push({ id: REQ, server: 'Home', project: 'web-terminal', status: 'started', session: null });
    const r = await mcp.call('wt_start', ASK);
    expect(r.content[0].text).toMatch(/APPROVED and STARTED/);
    expect(posts().map((q) => q.url)).toEqual(['/api/mc/start-request', VIA + '/api/mc/start-request']);
    const reads = stub.reqs.filter((q) => q.method === 'GET').map((q) => q.url);
    expect(reads.every((u) => u.startsWith(VIA + '/api/mc/start-request/') || u.startsWith('/api/mc/start-request/'))).toBe(true);
    expect(reads.some((u) => u.startsWith(VIA + '/api/mc/start-request/' + REQ))).toBe(true);
  });

  test('a refused project says so, names the projects, and nothing is left pending', async () => {
    state.http = (req, body, json) => {
      if (req.method === 'POST') return json(400, { error: 'no project "nope": add it under Projects in Settings first' }) || true;
      if (req.url === '/api/mc/projects') return json(200, { projects: [{ id: 'web-terminal', name: 'Web Terminal' }] }) || true;
      return false;
    };
    spawnMcp();
    const r = await mcp.call('wt_start', { ...ASK, project: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/NOT filed \(HTTP 400\).*no project "nope"/);
    expect(r.content[0].text).toContain('projects: web-terminal (Web Terminal)');
  });

  test('too many pending (429) is reported, not retried', async () => {
    state.http = (req, body, json) => (req.method === 'POST' ? json(429, { error: '3 start requests already wait for the owner: wait for an answer first' }) || true : false);
    spawnMcp();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/NOT filed \(HTTP 429\)/);
    expect(posts()).toHaveLength(1);
  });

  test('a session that was not started by web-terminal cannot ask: no POST at all', async () => {
    spawnMcp({ WT_SESSION_ID: '' });
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/WT_SESSION_ID/);
    expect(posts()).toHaveLength(0);
  });

  test('without an unexpired client:wt-mcp token nothing is filed, even when another token is live (the owner could never approve it)', async () => {
    for (const entries of [
      { other: { label: 'client:companion', created: new Date().toISOString(), expires: future(24) } },
      { mine: { label: 'client:wt-mcp', created: new Date().toISOString(), expires: future(-1) }, other: { label: 'client:companion', created: new Date().toISOString(), expires: future(24) } },
    ]) {
      mcp = startMcp({ WT_API_TOKENS_FILE: tokenFile(entries), WT_SESSION_PORT: String(stub.port), WT_MCP_START_POLL_MS: '40', WT_SESSION_ID: SELF });
      const r = await mcp.call('wt_start', ASK);
      expect(r.isError, JSON.stringify(Object.keys(entries))).toBe(true);
      expect(r.content[0].text).toMatch(/client:wt-mcp/);
      expect(stub.reqs).toHaveLength(0);
      mcp.child.kill();
    }
  });

  test('an UNCERTAIN request reads as one: the session may exist, look before asking again', async () => {
    statuses = [{ id: REQ, server: 'Home', project: 'web-terminal', status: 'uncertain' }];
    spawnMcp();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/UNCERTAIN.*may exist/);
    expect(posts()).toHaveLength(1);
  });

  test('bad arguments are refused before any request leaves', async () => {
    spawnMcp();
    for (const bad of [{ ...ASK, task: '' }, { ...ASK, project: undefined }, { request: 'zz' }, { ...ASK, request: REQ }]) {
      const r = await mcp.call('wt_start', bad);
      expect(r.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(stub.reqs).toHaveLength(0);
  });

  test('a status read that fails after filing says the request WAS filed and how to check it', async () => {
    const was = state.http;
    state.http = (req, body, json) => (req.url === '/api/mc/start-request/' + REQ ? json(500, { error: 'boom' }) || true : was(req, body, json));
    spawnMcp();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('was filed');
    expect(r.content[0].text).toContain('wt_start request=' + REQ);
    expect(posts()).toHaveLength(1);
  });
});

// #756: wt_send files ONE message request (POST) and polls it, as wt_start does; nothing here types into a session.
test.describe('wt_send over stdio (stub authority)', () => {
  const REQ = '0a1b2c3d';
  let stub; let mcp; let statuses; let filing;
  const posts = () => stub.reqs.filter((q) => q.method === 'POST');
  const st = (status, extra = {}) => ({ id: REQ, server: 'Office', session: { sessionId: ID_A, name: 'parser' }, status, expiresAt: Date.now() + 3600000, ...extra });
  test.beforeEach(async () => {
    statuses = [st('pending')];
    filing = [202, st('pending')];
    const row = { id: ID_A, name: 'parser', status: 'idle', server: 'Office' };
    stub = await startStub({ cluster: () => [row], local: () => [row], http: (req, body, json) => {
      if (req.method === 'POST' && req.url === '/api/mc/message-request') return json(...filing) || true;
      if (req.url === '/api/mc/message-request/' + REQ) return json(200, statuses.length > 1 ? statuses.shift() : statuses[0]) || true;
      return false;
    } });
    const tokens = tokenFile({ mine: { label: 'client:wt-mcp', created: new Date().toISOString(), expires: future(24) } });
    mcp = startMcp({ WT_API_TOKENS_FILE: tokens, WT_SESSION_PORT: String(stub.port), WT_MCP_START_POLL_MS: '40', WT_SESSION_ID: SELF });
  });
  test.afterEach(async () => { try { mcp.child.kill(); } catch {} await stub.close(); });

  test('a prefix is resolved to the full id, ONE request is filed, and the answer is waited for', async () => {
    statuses.push(st('sent', { edited: false }));
    const r = await mcp.call('wt_send', { id: ID_A.slice(0, 8), text: 'run the tests', waitSec: 20 });
    expect(r.isError, r.content[0].text).toBeFalsy();
    expect(r.content[0].text).toMatch(/APPROVED and SENT/);
    expect(posts().map((q) => q.url)).toEqual(['/api/mc/message-request']);
    expect(posts()[0].body).toEqual({ session: ID_A, text: 'run the tests', from: SELF });
  });
  test('unanswered: WAITING with the id; checking it later files nothing', async () => {
    const r = await mcp.call('wt_send', { id: ID_A, text: 'run the tests', waitSec: 0 });
    expect(r.content[0].text).toContain('wt_send request=' + REQ);
    await mcp.call('wt_send', { request: REQ, waitSec: 0 });
    expect(posts()).toHaveLength(1);
  });
  test('an unknown session is refused before anything is filed, and a refusal of the server is said', async () => {
    const none = await mcp.call('wt_send', { id: 'ffffffff', text: 'x', waitSec: 0 });
    expect(none.isError).toBe(true);
    expect(posts()).toHaveLength(0);
    filing = [429, { error: '5 message requests already wait for the owner: wait for an answer first' }];
    const full = await mcp.call('wt_send', { id: ID_A, text: 'x', waitSec: 0 });
    expect(full.isError).toBe(true);
    expect(full.content[0].text).toMatch(/message request was NOT filed \(HTTP 429\).*already wait/);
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
