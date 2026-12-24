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
    if (state.http) { const done = state.http(req, text ? JSON.parse(text) : undefined, json, res); if (done) return; }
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
    expect(list.tools.map((t) => t.name)).toEqual(['wt_sessions', 'wt_session', 'wt_read', 'wt_wait', 'wt_start', 'wt_send', 'wt_close', 'wt_ado', 'wt_restart', 'wt_usage']);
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

  const USE = { source: 'cloud-chat', id: 'chat-example-1', model: 'opus-5-6', input: 1, output: 2, cacheWrite: 3, cacheRead: 4 };
  test('wt_usage posts the totals as given and answers in a word; the server\'s refusal is said', async () => {
    let code = 200;
    state.http = (req, body, json) => (req.url === '/api/usage/external' ? json(code, code === 200 ? { ok: true, changed: body.output !== 3 } : { error: 'output must be a whole number' }) || true : false);
    expect((await mcp.call('wt_usage', USE)).content[0].text).toBe('recorded');
    expect((await mcp.call('wt_usage', { ...USE, output: 3 })).content[0].text).toBe('unchanged');
    expect(stub.reqs[0]).toMatchObject({ method: 'POST', url: '/api/usage/external', body: USE });
    code = 400;
    const bad = await mcp.call('wt_usage', USE);
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('NOT recorded (HTTP 400): output must be');
  });

  test('wt_read final: the whole last answer, over the usual cap, in one recap read; wt_session shows the ledger\'s tokens', async () => {
    const full = `Line one\n\n${'word '.repeat(2000)}END`;
    state.http = (req, body, json) => (req.url.includes('/recap') ? json(200, { reply: { text: 'cut', full: req.url.endsWith('?full=1') ? full : undefined, at: '2026-01-14T11:00:00Z' },
      tokens: { in: 1, out: 12000, cw: 345000, cr: 6700000, usd: 1.5, at: new Date().toISOString() } }) || true : false);
    const r = await mcp.call('wt_read', { id: ID_B, final: true });
    expect(r.content[0].text).toContain(full);
    expect(stub.reqs.filter((q) => q.url.includes(ID_B)).map((q) => q.url)).toEqual([`/api/sessions/${ID_B}/recap?full=1`]);
    expect((await mcp.call('wt_session', { id: ID_B })).content[0].text).toContain('tokens: out 12k, cache write 345k, cache read 6.7M, $1.50');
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

  // #760: a hot reload keeps the server away for about 6 s: neither a wait in progress nor a check of an earlier request ends on it.
  test('a run of failed status reads (as long as a hot reload) does not end the wait', async () => {
    const was = state.http;
    let fails = 0;
    state.http = (req, body, json) => (req.url === '/api/mc/start-request/' + REQ && fails < 5 ? (fails++, json(502, {})) || true : was(req, body, json));
    statuses.splice(0, 1, { id: REQ, server: 'Home', project: 'web-terminal', status: 'dismissed' });
    spawnMcp();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/DISMISSED/);
    expect(fails).toBe(5);
    expect(posts()).toHaveLength(1);
  });

  test('request=<id> while the server is away (no answer at all) is read again; the filing POST never is', async () => {
    const was = state.http;
    let cut = 0;
    state.http = (req, body, json) => {
      if (cut < 3 && (req.method === 'POST' || req.url === '/api/mc/start-request/' + REQ)) { cut++; req.socket.destroy(); return true; }
      return was(req, body, json);
    };
    spawnMcp();
    const r = await mcp.call('wt_start', { request: REQ, waitSec: 0 });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/WAITING/);
    expect(cut).toBe(3);
    cut = 0;
    const filed = await mcp.call('wt_start', { ...ASK, waitSec: 0 });
    expect(filed.isError).toBe(true);
    expect(posts()).toHaveLength(1);
  });

  test('a server that stays away: the call gives up after its tries, with one plain error', async () => {
    let n = 0;
    state.http = (req) => { if (req.url !== '/api/mc/start-request/' + REQ) return false; n++; req.socket.destroy(); return true; };
    spawnMcp();
    const r = await mcp.call('wt_start', { request: REQ, waitSec: 0 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`reading the status of start request ${REQ} failed`);
    expect(r.content[0].text).toContain('Nothing was filed by this call');
    expect(n).toBe(8);
    expect(posts()).toHaveLength(0);
  });

  test('a read that has taken the whole grace time is not tried again', async () => {
    let n = 0;
    state.http = (req) => { if (req.url !== '/api/mc/start-request/' + REQ) return false; n++; setTimeout(() => req.socket.destroy(), 300); return true; };
    spawnMcp({ WT_MCP_STATUS_GRACE_MS: '100' });
    const r = await mcp.call('wt_start', { request: REQ, waitSec: 0 });
    expect(r.isError).toBe(true);
    expect(n).toBe(1);
  });

  test('a cancel while it waits for the next try: no answer and no further read', async () => {
    let n = 0;
    state.http = (req) => { if (req.url !== '/api/mc/start-request/' + REQ) return false; n++; req.socket.destroy(); return true; };
    spawnMcp({ WT_MCP_START_POLL_MS: '1000' });
    const { id } = mcp.ask('tools/call', { name: 'wt_start', arguments: { request: REQ, waitSec: 0 } });
    await expect.poll(() => n).toBe(1);
    mcp.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
    await new Promise((r) => setTimeout(r, 1500));
    expect(n).toBe(1);
    expect(mcp.seen.some((m) => m.id === id)).toBe(false);
  });

  test('a peer that answers 502 for itself while it restarts is asked again, then names the authority', async () => {
    let n = 0;
    state.http = (req, body, json) => {
      if (req.url === '/api/mc/start-request/' + REQ) return (++n < 3 ? json(502, {}) : json(409, { role: 'peer', authority: { url: OFFICE } })) || true;
      if (req.url === VIA + '/api/mc/start-request/' + REQ) return json(200, statuses[0]) || true;
      return false;
    };
    spawnMcp();
    const r = await mcp.call('wt_start', { request: REQ, waitSec: 0 });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/WAITING/);
  });

  test('a 502 or 504 to the filing POST never says "NOT filed": the server behind the proxy may have taken it', async () => {
    for (const code of [502, 504]) {
      state.http = (req, body, json) => (req.method === 'POST' ? json(code, { error: 'peer timeout' }) || true : false);
      spawnMcp();
      const r = await mcp.call('wt_start', ASK);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('may or may not have been filed');
      expect(r.content[0].text).not.toContain('NOT filed');
      mcp.child.kill();
    }
    expect(posts()).toHaveLength(2);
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

// ---------------------------------------------------------------------------------------------------------------------
// #772: remote mode. The stdio process reads ONLY the file WT_MCP_CONFIG names and talks to one or two SCOPED doors (stub
// servers that answer 401 without their own token and 403 on any route outside the bridge grant, as the real server does).
// A local stub with its own api-tokens.json token sits beside them: it must see no request, and no door may see its token.
// ---------------------------------------------------------------------------------------------------------------------
const crypto = require('crypto');
const net = require('net');
const grants = require('../lib/wt-grants');
const T = require('../lib/wt-mcp-tools');

const newToken = () => 'wts_' + crypto.randomBytes(32).toString('base64url');

/** A stub that behaves as a scoped door: 401 without its own token, 403 outside the bridge grant, then [state.hook], then the stub routes. */
async function startDoor(state, token) {
  const gate = (req, body, json, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: 'bad token' }) || true;
    if (!grants.isAllowed(['bridge'], req.method, req.url)) return json(403, { error: 'not in the grant' }) || true;
    return state.hook ? state.hook(req, body, json, res) : false;
  };
  return startStub(new Proxy(state, { get: (t, k) => (k === 'http' ? gate : t[k]) }));
}

/** A port nothing listens on (a connect is refused at once). */
async function deadPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = /** @type {any} */ (s.address()).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** A WT_MCP_CONFIG file for [entries] ({name, port, token}); [extra] = more top-level keys (`authority`). -> its path. */
function remoteConfig(entries, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mcp-remote-'));
  const servers = entries.map((e, i) => {
    const tf = path.join(dir, `token${i}.txt`);
    fs.writeFileSync(tf, e.token + '\n');
    return { name: e.name, url: `http://127.0.0.1:${e.port}`, tokenFile: tf };
  });
  const file = path.join(dir, 'wt-mcp.json');
  fs.writeFileSync(file, JSON.stringify({ servers, ...extra }));
  return file;
}

test.describe('wt-mcp remote mode over stdio (scoped stub doors)', () => {
  const REQ = '0a1b2c3d';
  const TOK_A = newToken();
  const TOK_B = newToken();
  const ROWS = [row(ID_A, 'working', 'working'), row(ID_B, 'idle'), row(SELF, 'working', 'working')];
  let sa; let sb; let sl; let A; let B; let L; let mcp;
  const origin = (s) => `http://127.0.0.1:${s.port}`;
  const posts = (s) => s.reqs.filter((q) => q.method === 'POST');
  const spawnRemote = ({ entries, extra, env } = /** @type {any} */ ({})) => {
    const file = remoteConfig(entries || [{ name: 'Alpha', port: A.port, token: TOK_A }, { name: 'Beta', port: B.port, token: TOK_B }], extra);
    mcp = startMcp({
      WT_MCP_CONFIG: file, WT_SESSION_PORT: String(L.port), WT_MCP_POLL_MS: '40', WT_MCP_START_POLL_MS: '40', WT_SESSION_ID: SELF,
      WT_API_TOKENS_FILE: tokenFile({ localtok: { label: 'client:wt-mcp', created: new Date().toISOString(), expires: future(24) } }), ...env,
    });
    return file;
  };
  /** The owner's inbox on a door: files one [kind] request (202 {id}, its body kept in [posted]) and answers its status from [statuses] (the last repeats). */
  const inbox = (kind, statuses, posted = []) => (req, body, json) => {
    if (req.method === 'POST' && req.url === `/api/mc/${kind}-request`) { posted.push(body); return json(202, { id: REQ, status: 'pending' }) || true; }
    if (req.url === `/api/mc/${kind}-request/${REQ}`) return json(200, statuses.length > 1 ? statuses.shift() : statuses[0]) || true;
    return false;
  };
  /** A door that is only a peer: every Mission Control route answers 409 naming [target] as the authority. */
  const peerOf = (target, name) => (req, body, json) => (req.url.startsWith('/api/mc/')
    ? json(409, { role: 'peer', authority: { name, url: origin(target) } }) || true : false);
  const STARTED = { id: REQ, server: 'Home', project: 'web-terminal', status: 'started', session: { sessionId: ID_B, server: 'Home', name: 'a new one' } };
  const ASK = { project: 'web-terminal', machine: 'Home', task: 'Fix the login page spacing', waitSec: 20 };

  test.beforeEach(async () => {
    sa = { cluster: () => ROWS, local: () => ROWS };
    sb = { cluster: () => ROWS, local: () => ROWS };
    sl = { cluster: () => [], local: () => [] };
    A = await startDoor(sa, TOK_A);
    B = await startDoor(sb, TOK_B);
    L = await startStub(sl);
  });
  test.afterEach(async () => {
    try { mcp.child.kill(); } catch {}
    // Whatever the case: the local server is never asked, and no door ever sees another door's token or the api-tokens.json token.
    expect(L.reqs, 'the local server is never asked in remote mode').toHaveLength(0);
    expect(A.reqs.filter((q) => q.auth === `Bearer ${TOK_B}` || q.auth === 'Bearer localtok'), 'foreign token sent to Alpha').toEqual([]);
    expect(B.reqs.filter((q) => q.auth === `Bearer ${TOK_A}` || q.auth === 'Bearer localtok'), 'foreign token sent to Beta').toEqual([]);
    await A.close(); await B.close(); await L.close();
  });

  test('a missing, empty, unreadable or garbage WT_MCP_CONFIG is one plain refusal, never a fall back to the local server', async () => {
    const garbage = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mcp-bad-')), 'x.json');
    fs.writeFileSync(garbage, 'this is not json');
    const local = tokenFile({ localtok: { label: 'client:wt-mcp', created: new Date().toISOString(), expires: future(24) } });
    for (const [cfg, want] of [['', /WT_MCP_CONFIG is set but names no file/], [path.join(os.tmpdir(), 'wt-mcp-no-such-file.json'), /cannot read the config file/], [garbage, /JSON/]]) {
      mcp = startMcp({ WT_MCP_CONFIG: cfg, WT_SESSION_PORT: String(L.port), WT_API_TOKENS_FILE: local, WT_SESSION_ID: SELF });
      for (const [tool, args] of [['wt_sessions', {}], ['wt_start', ASK]]) {
        const r = await mcp.call(tool, args);
        expect(r.isError, `${cfg} ${tool}`).toBe(true);
        expect(r.content[0].text, `${cfg} ${tool}`).toMatch(want);
        expect(r.content[0].text.split('\n').length).toBe(1);
      }
      mcp.child.kill();
    }
  });

  test('reads go to the first server with its own token; the second is not asked', async () => {
    spawnRemote();
    const text = (await mcp.call('wt_sessions', {})).content[0].text;
    const lines = text.split('\n');
    expect(lines[0]).toBe(`wt-mcp ${T.WT_MCP_VERSION}`);
    expect(text).not.toContain('note:');
    expect(A.reqs.length).toBeGreaterThan(0);
    expect(A.reqs.every((q) => q.method === 'GET' && q.auth === `Bearer ${TOK_A}`)).toBe(true);
    expect(B.reqs).toHaveLength(0);
  });

  test('a down first server is skipped with ONE note as the second line, and the read comes from the second with its own token', async () => {
    const dead = await deadPort();
    sb.hook = (req, body, json) => (req.url.endsWith('/transcript?limit=6') ? json(200, { messages: [{ role: 'assistant', text: 'hello from Beta', toolUses: [] }] }) || true : false);
    spawnRemote({ entries: [{ name: 'Alpha', port: dead, token: TOK_A }, { name: 'Beta', port: B.port, token: TOK_B }] });
    const s = (await mcp.call('wt_sessions', {})).content[0].text.split('\n');
    expect(s[0]).toBe(`wt-mcp ${T.WT_MCP_VERSION}`);
    expect(s[1]).toBe('note: Alpha unreachable, read from Beta');
    const r = (await mcp.call('wt_read', { id: ID_A.slice(0, 8) })).content[0].text;
    expect(r.split('\n')[1]).toBe('note: Alpha unreachable, read from Beta');
    expect(r).toContain('hello from Beta');
    expect(B.reqs.every((q) => q.auth === `Bearer ${TOK_B}`)).toBe(true);
  });

  test('a server that answers 5xx is skipped like a down one', async () => {
    sa.hook = (req, body, json) => json(502, { error: 'bad gateway' }) || true;
    spawnRemote();
    const s = (await mcp.call('wt_sessions', {})).content[0].text.split('\n');
    expect(s[1]).toBe('note: Alpha unreachable, read from Beta');
    expect(B.reqs.length).toBeGreaterThan(0);
  });

  test('wt_usage goes on to the other server when one fails (a repeat replaces, so sending it again is safe), and stops at a refusal', async () => {
    const use = { source: 'cloud-chat', id: 'chat-example-1', model: 'opus-5-6', input: 1, output: 2, cacheWrite: 3, cacheRead: 4 };
    let code = 503;
    sa.hook = (req, body, json) => json(code, { error: 'why not' }) || true;
    sb.hook = (req, body, json) => (req.url === '/api/usage/external' ? json(200, { ok: true, changed: true }) || true : false);
    spawnRemote();
    expect((await mcp.call('wt_usage', use)).content[0].text).toMatch(/^recorded\nnote: Alpha unreachable/);
    expect(B.reqs.map((q) => [q.method, q.url, q.auth])).toEqual([['POST', '/api/usage/external', `Bearer ${TOK_B}`]]);
    code = 400;
    expect((await mcp.call('wt_usage', use)).content[0].text).toContain('NOT recorded (HTTP 400): why not');
    expect(B.reqs).toHaveLength(1);
  });

  test('both servers down: ONE plain line, no stack', async () => {
    spawnRemote({ entries: [{ name: 'Alpha', port: await deadPort(), token: TOK_A }, { name: 'Beta', port: await deadPort(), token: TOK_B }] });
    for (const [tool, args] of [['wt_sessions', {}], ['wt_read', { id: ID_A.slice(0, 8) }], ['wt_wait', { ids: [ID_A] }]]) {
      const r = await mcp.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.content[0].text, tool).toBe(`${tool}: no server answered (Alpha, Beta): nothing could be read; try again in a minute`);
    }
  });

  test('a refused token (401 or 403) is said once, names the config key, reads once and never fails over', async () => {
    for (const via of ['401', '403']) {
      A.reqs.length = 0;
      if (via === '403') sa.hook = (req, body, json) => json(403, { error: 'no' }) || true;
      spawnRemote({ entries: [{ name: 'Alpha', port: A.port, token: via === '401' ? newToken() : TOK_A }, { name: 'Beta', port: B.port, token: TOK_B }] });
      const r = await mcp.call('wt_read', { id: ID_A.slice(0, 8) });
      expect(r.isError, via).toBe(true);
      expect(r.content[0].text, via).toContain('the bridge token was refused by Alpha: fix servers[0].tokenFile');
      expect(r.content[0].text, via).not.toMatch(/\/api\/|rule/);
      expect(A.reqs, via + ': no retry loop').toHaveLength(1);
      expect(B.reqs, via + ': a refusal is a config fault, not an outage').toHaveLength(0);
      mcp.child.kill();
    }
  });

  // A session on a PEER is read through the entry server's proxy (/cluster/...): its status is the peer's, not the entry server's.
  const PEER_ROW = { ...row(ID_A, 'working', 'working'), server: 'Peer', serverUrl: 'https://peer.example' };
  const proxied = (q) => q.url.startsWith('/cluster/');

  test('a 401 the entry server passes on from a PEER is not "the bridge token was refused": it is the peer\'s, said plainly, no failover', async () => {
    sa.cluster = () => [PEER_ROW];
    sa.hook = (req, body, json) => (proxied(req) ? json(401, { error: 'Not authenticated to remote server' }) || true : false);
    spawnRemote();
    const r = await mcp.call('wt_read', { id: ID_A.slice(0, 8) });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('answered HTTP 401 (a peer behind Alpha)');
    expect(r.content[0].text).not.toMatch(/token was refused|fix servers\[/);
    expect(B.reqs, 'the peer\'s answer is no outage: the other server is not asked').toHaveLength(0);
    // The entry server's own door was probed once (list, the proxied read, the probe): it accepted the token.
    expect(A.reqs.filter((q) => q.url === '/api/cluster/sessions')).toHaveLength(2);
  });

  test('a 502 through the entry server from a PEER is the peer\'s: never "no server answered", never a skip note', async () => {
    sa.cluster = () => [PEER_ROW];
    sa.hook = (req, body, json) => (proxied(req) ? json(502, { error: 'peer down' }) || true : false);
    spawnRemote();
    const r = await mcp.call('wt_read', { id: ID_A.slice(0, 8) });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('answered HTTP 502 (a peer behind Alpha)');
    expect(r.content[0].text).not.toMatch(/no server answered|unreachable/);
    expect(B.reqs).toHaveLength(0);
  });

  test('a 401 on a peer route while the entry server ALSO refuses the token (revoked after the list) is still "the bridge token was refused"', async () => {
    sa.cluster = () => [PEER_ROW];
    let lists = 0;
    sa.hook = (req, body, json) => {
      if (req.url === '/api/cluster/sessions' && ++lists > 1) return json(401, { error: 'revoked' }) || true;
      return proxied(req) ? json(401, { error: 'x' }) || true : false;
    };
    spawnRemote();
    const r = await mcp.call('wt_read', { id: ID_A.slice(0, 8) });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the bridge token was refused by Alpha: fix servers[0].tokenFile');
    expect(B.reqs).toHaveLength(0);
  });

  test('a redirect is never followed (the token could leave for another origin) and is said once', async () => {
    sa.hook = (req, body, json, res) => { res.writeHead(302, { Location: `${origin(B)}${req.url}` }); res.end(); return true; };
    spawnRemote();
    const r = await mcp.call('wt_read', { id: ID_A.slice(0, 8) });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('Alpha answered with a redirect, which is refused');
    expect(r.content[0].text).toContain('servers[0].url');
    expect(A.reqs).toHaveLength(1);
    expect(B.reqs, 'the redirect target is never asked').toHaveLength(0);
  });

  test('wt_wait goes on at the second server when the first dies mid-wait, and says so', async () => {
    let polls = 0;
    sa.hook = (req) => { if (req.url === '/api/sessions' && ++polls > 1) { req.socket.destroy(); return true; } return false; };
    sa.local = () => [row(ID_A, 'working', 'working')];
    sb.cluster = () => [row(ID_A, 'working', 'working')];
    sb.local = () => [row(ID_A, 'idle', 'done')];
    spawnRemote();
    const text = (await mcp.call('wt_wait', { ids: [ID_A], until: 'idle', timeoutSec: 30 })).content[0].text;
    expect(text).toContain('[idle]');
    expect(text.split('\n')[1]).toBe('note: Alpha unreachable, continuing on Beta');
    expect(B.reqs.some((q) => q.url === '/api/sessions' && q.auth === `Bearer ${TOK_B}`)).toBe(true);
  });

  test('a token that is refused mid-wait ends the wait with that one line', async () => {
    let polls = 0;
    sa.hook = (req, body, json) => (req.url === '/api/sessions' && ++polls > 1 ? json(401, { error: 'revoked' }) || true : false);
    sa.local = () => [row(ID_A, 'working', 'working')];
    spawnRemote();
    const r = await mcp.call('wt_wait', { ids: [ID_A], until: 'idle', timeoutSec: 30 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the bridge token was refused by Alpha');
  });

  test('a cancelled remote wait gets no answer and stops polling', async () => {
    sa.local = () => [row(ID_A, 'working', 'working')];
    spawnRemote();
    const { id } = mcp.ask('tools/call', { name: 'wt_wait', arguments: { ids: [ID_A], timeoutSec: 60 } });
    await expect.poll(() => A.reqs.filter((q) => q.url === '/api/sessions').length).toBeGreaterThan(0);   // the wait is polling, however slowly the process started
    mcp.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'test' } });
    await new Promise((r) => setTimeout(r, 300));
    const polls = A.reqs.filter((q) => q.url === '/api/sessions').length;
    expect(polls).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 500));
    expect(A.reqs.filter((q) => q.url === '/api/sessions').length).toBe(polls);
    expect(mcp.seen.some((m) => m.id === id)).toBe(false);
  });

  test('wt_start: the authority is LEARNT from a 409, the POST goes to that server with ITS token only, and the next call goes straight there', async () => {
    const posted = [];
    sa.hook = peerOf(B, 'Beta');
    sb.hook = inbox('start', [{ id: REQ, status: 'pending', server: 'Home', expiresAt: Date.now() + 3600000 }, STARTED], posted);
    spawnRemote();
    const r = await mcp.call('wt_start', { project: 'web-terminal', machine: 'Home', task: 'Fix the login page spacing' });   // no waitSec: the default wait sees the flip
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('APPROVED and STARTED');
    expect(posts(A)).toHaveLength(1);           // the 409 that taught the authority
    expect(posts(B)).toHaveLength(1);
    expect(posts(B)[0].auth).toBe(`Bearer ${TOK_B}`);
    expect(posted[0]).toEqual({ project: 'web-terminal', server: 'Home', task: 'Fix the login page spacing', from: SELF });
    expect(B.reqs.every((q) => q.auth === `Bearer ${TOK_B}`)).toBe(true);
    const r2 = await mcp.call('wt_start', { ...ASK, task: 'Second task' });
    expect(r2.isError).toBeFalsy();
    expect(posts(A), 'cached: the second call never asks Alpha').toHaveLength(1);
    expect(posts(B)).toHaveLength(2);
  });

  test('wt_start without WT_SESSION_ID files with no `from` (a remote bridge is not a web-terminal session)', async () => {
    const posted = [];
    sa.hook = inbox('start', [STARTED], posted);
    spawnRemote({ env: { WT_SESSION_ID: '' } });
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBeFalsy();
    expect(posted).toHaveLength(1);
    expect('from' in posted[0]).toBe(false);
  });

  test('the authority that answered for itself is remembered too: once Alpha is back, the next call still asks Beta first', async () => {
    const posted = [];
    sa.hook = peerOf(B, 'Beta');
    sb.hook = inbox('start', [STARTED], posted);
    const file = spawnRemote({ entries: [{ name: 'Alpha', port: await deadPort(), token: TOK_A }, { name: 'Beta', port: B.port, token: TOK_B }] });
    expect((await mcp.call('wt_start', ASK)).isError).toBeFalsy();   // Alpha refused the connection: Beta answered, as the authority itself
    expect(posts(B)).toHaveLength(1);
    fs.copyFileSync(remoteConfig([{ name: 'Alpha', port: A.port, token: TOK_A }, { name: 'Beta', port: B.port, token: TOK_B }]), file);   // the file is re-read on every call: Alpha is back
    expect((await mcp.call('wt_start', { ...ASK, task: 'Second task' })).isError).toBeFalsy();
    expect(A.reqs, 'remembered: Alpha is never asked').toHaveLength(0);
    expect(posts(B)).toHaveLength(2);
  });

  test('wt_ado (#777): filed at the authority a 409 names, with ITS token only; without WT_SESSION_ID it names no `from`; the answer is the server\'s status in words', async () => {
    const posted = [];
    sa.hook = peerOf(B, 'Beta');
    sb.hook = inbox('ado', [{ id: REQ, status: 'applied', op: 'update', project: 'Proj', workItem: 42, rev: 7 }], posted);
    spawnRemote({ env: { WT_SESSION_ID: '' } });
    const r = await mcp.call('wt_ado', { op: 'update', id: 42, state: 'Committed' });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('APPROVED and APPLIED');
    expect(posted).toEqual([{ op: 'update', id: 42, state: 'Committed' }]);
    expect(posts(B)[0].auth).toBe(`Bearer ${TOK_B}`);
    expect(posts(A)[0].auth, 'Alpha was asked first and said who the authority is').toBe(`Bearer ${TOK_A}`);
  });

  test('wt_ado: a down authority says nothing was filed (or "may or may not" when the POST may have left), in words that name Azure DevOps', async () => {
    spawnRemote({ entries: [{ name: 'Alpha', port: await deadPort(), token: TOK_A }], extra: undefined });
    const r = await mcp.call('wt_ado', { op: 'comment', id: 42, comment: 'hello' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the owner\'s inbox is unreachable, nothing was filed');
  });

  test('wt_send and wt_close without WT_SESSION_ID file with no `from` either', async () => {
    const sent = [];
    const closed = [];
    const pending = () => [{ id: REQ, status: 'pending', server: 'Home', expiresAt: Date.now() + 3600000 }];
    sa.hook = (req, body, json) => inbox('message', pending(), sent)(req, body, json) || inbox('close', pending(), closed)(req, body, json);
    spawnRemote({ env: { WT_SESSION_ID: '' } });
    expect((await mcp.call('wt_send', { id: ID_B.slice(0, 8), text: 'hello', waitSec: 0 })).isError).toBeFalsy();
    expect((await mcp.call('wt_close', { id: ID_B.slice(0, 8), waitSec: 0 })).isError).toBeFalsy();
    expect(sent).toEqual([{ session: ID_B, text: 'hello' }]);
    expect(closed).toEqual([{ session: ID_B }]);
    expect('from' in sent[0] || 'from' in closed[0]).toBe(false);
  });

  test('a 2xx answer that cannot be read never says "NOT filed": it may have been', async () => {
    let mode = 'text';
    sa.hook = (req, body, json, res) => {
      if (req.method !== 'POST') return false;
      if (mode === 'text') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('thanks'); } else json(202, { status: 'pending' });
      return true;
    };
    spawnRemote();
    for (const m of ['text', 'noid']) {
      mode = m;
      const r = await mcp.call('wt_start', ASK);
      expect(r.isError, m).toBe(true);
      expect(r.content[0].text, m).toContain('may or may not have been filed; ask the owner before filing again');
      expect(r.content[0].text, m).not.toContain('NOT filed');
    }
    expect(posts(A)).toHaveLength(2);
  });

  test('a server that names ITSELF as the authority while saying it is a peer is a disagreement: refused, asked once, nothing filed', async () => {
    sa.hook = peerOf(A, 'Alpha');
    spawnRemote();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the servers do not agree on where the owner\'s inbox is: refused. Nothing was filed');
    expect(posts(A)).toHaveLength(1);
    expect(posts(B)).toHaveLength(0);
  });

  test('two servers that each say the OTHER is the authority are a disagreement: refused, each asked once, nothing filed', async () => {
    sa.hook = peerOf(B, 'Beta');
    sb.hook = peerOf(A, 'Alpha');
    spawnRemote();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the servers do not agree on where the owner\'s inbox is: refused. Nothing was filed');
    expect(posts(A)).toHaveLength(1);
    expect(posts(B)).toHaveLength(1);
  });

  test('a pinned authority that says "not me" is a disagreement: refused, nothing filed, the named server is not asked', async () => {
    sa.hook = peerOf(B, 'Beta');
    spawnRemote({ extra: { authority: origin(A) } });
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the servers do not agree on where the owner\'s inbox is: refused. Nothing was filed');
    expect(B.reqs).toHaveLength(0);
  });

  test('a pinned authority is asked first, even when it is the second entry', async () => {
    const posted = [];
    sb.hook = inbox('start', [STARTED], posted);
    spawnRemote({ extra: { authority: origin(B) } });
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBeFalsy();
    expect(A.reqs, 'the pin goes straight to Beta').toHaveLength(0);
    expect(posted).toHaveLength(1);
  });

  test('an authority that is not one of the entry servers: refused, nothing filed, no other server is asked with the POST', async () => {
    sa.hook = (req, body, json) => (req.url.startsWith('/api/mc/') ? json(409, { role: 'peer', authority: { name: 'Gamma', url: 'http://127.0.0.1:9' } }) || true : false);
    spawnRemote();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('not one of the entry servers in the config: add it under servers. Nothing was filed');
    expect(posts(B)).toHaveLength(0);
  });

  test('an authority that cannot be reached: "nothing was filed", and nothing is sent anywhere else', async () => {
    const dead = await deadPort();
    sa.hook = (req, body, json) => (req.url.startsWith('/api/mc/') ? json(409, { role: 'peer', authority: { name: 'Beta', url: `http://127.0.0.1:${dead}` } }) || true : false);
    spawnRemote({ entries: [{ name: 'Alpha', port: A.port, token: TOK_A }, { name: 'Beta', port: dead, token: TOK_B }] });
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('the owner\'s inbox is unreachable, nothing was filed');
    expect(posts(A)).toHaveLength(1);
  });

  test('a first server that refuses the connection is skipped for a POST (nothing left): the filing goes to the second', async () => {
    const posted = [];
    sb.hook = inbox('start', [STARTED], posted);
    spawnRemote({ entries: [{ name: 'Alpha', port: await deadPort(), token: TOK_A }, { name: 'Beta', port: B.port, token: TOK_B }] });
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBeFalsy();
    expect(posted).toHaveLength(1);
  });

  test('a POST that may have reached the server (the connection is cut after it) is NEVER sent again, to it or to the other', async () => {
    sa.hook = (req) => { if (req.method === 'POST') { req.socket.destroy(); return true; } return false; };
    spawnRemote();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('may or may not have been filed; ask the owner before filing again');
    expect(posts(A)).toHaveLength(1);
    expect(posts(B)).toHaveLength(0);
  });

  test('the task: thousands of characters are filed as written; what it may hold is the server\'s to refuse, in its words', async () => {
    const posted = [];
    sa.hook = inbox('start', [STARTED], posted);
    spawnRemote();
    const task = `1. Say "hi" & run \`npm test\`.\n2. ${'Then check the next one. '.repeat(150)}\nTHE END`;
    expect((await mcp.call('wt_start', { ...ASK, task })).isError).toBeFalsy();
    expect(posted[0].task).toBe(task);
    sa.hook = (req, body, json) => (req.method === 'POST' ? json(400, { error: 'task must be at most 500 characters' }) || true : false);
    const r = await mcp.call('wt_start', { ...ASK, task });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/NOT filed \(HTTP 400\).*at most 500 characters/);
  });

  test('a refused project says the server\'s words and asks nothing else (a bridge may not read the project list)', async () => {
    sa.hook = (req, body, json) => (req.method === 'POST' ? json(400, { error: 'no project "nope": add it under Projects in Settings first' }) || true : false);
    spawnRemote();
    const r = await mcp.call('wt_start', { ...ASK, project: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/NOT filed \(HTTP 400\).*no project "nope"/);
    expect(A.reqs.filter((q) => q.url === '/api/mc/projects')).toHaveLength(0);
  });

  test('a status read is tried again on a 502 (502, 502, 200 -> the answer) and never on a refused token', async () => {
    let n = 0;
    sb.hook = peerOf(A, 'Alpha');
    sa.hook = (req, body, json) => (req.url === `/api/mc/start-request/${REQ}` ? (++n < 3 ? json(502, { error: 'bad gateway' }) : json(200, STARTED)) || true : false);
    spawnRemote();
    const ok = await mcp.call('wt_start', { request: REQ });
    expect(ok.isError).toBeFalsy();
    expect(ok.content[0].text).toContain('APPROVED and STARTED');
    expect(A.reqs.filter((q) => q.url === `/api/mc/start-request/${REQ}`)).toHaveLength(3);
    mcp.child.kill();
    A.reqs.length = 0;
    spawnRemote({ entries: [{ name: 'Alpha', port: A.port, token: newToken() }, { name: 'Beta', port: B.port, token: TOK_B }] });
    const refused = await mcp.call('wt_start', { request: REQ });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('the bridge token was refused by Alpha');
    expect(A.reqs).toHaveLength(1);
  });

  test('request=<id>: a first server that answers 502 is not taken for the authority; both away is read again', async () => {
    let a = 0;
    let b = 0;
    sa.hook = (req, body, json) => (req.url === `/api/mc/start-request/${REQ}` ? (a++, json(502, {})) || true : false);
    sb.hook = (req, body, json) => (req.url === `/api/mc/start-request/${REQ}` ? (++b < 3 ? json(502, {}) : json(200, STARTED)) || true : false);
    spawnRemote();
    const r = await mcp.call('wt_start', { request: REQ });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('APPROVED and STARTED');
    expect([a, b]).toEqual([3, 3]);
  });

  test('a status read that is refused after the request was filed says it WAS filed and how to check', async () => {
    sa.hook = (req, body, json) => {
      if (req.method === 'POST') return json(202, { id: REQ, status: 'pending' }) || true;
      return req.url === `/api/mc/start-request/${REQ}` ? json(401, { error: 'revoked' }) || true : false;
    };
    spawnRemote();
    const r = await mcp.call('wt_start', ASK);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`request ${REQ} was filed, but reading its status failed`);
    expect(r.content[0].text).toContain(`wt_start request=${REQ}`);
    expect(A.reqs.filter((q) => q.url === `/api/mc/start-request/${REQ}`)).toHaveLength(1);
  });

  test('request=<unknown id>: the authority says 404, the line says nothing was filed by this call, and it reads once', async () => {
    sa.hook = (req, body, json) => (req.url === `/api/mc/start-request/${REQ}` ? json(404, { error: 'no such start request' }) || true : false);
    spawnRemote();
    const r = await mcp.call('wt_start', { request: REQ });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`no start request ${REQ} on the owner's inbox (cleared, or never filed). Nothing was filed by this call`);
    expect(r.content[0].text).not.toMatch(/was filed,/);
    expect(A.reqs).toHaveLength(1);
  });

  test('wt_close: files ONE request for the resolved session, waits, and reports APPROVED and CLOSED without the session-written name', async () => {
    const posted = [];
    sa.hook = inbox('close', [{ id: REQ, status: 'pending', server: 'Home', session: { sessionId: ID_B, name: 'SECRET-NAME' }, expiresAt: Date.now() + 3600000 },
      { id: REQ, status: 'closed', server: 'Home', session: { sessionId: ID_B, name: 'SECRET-NAME' } }], posted);
    spawnRemote();
    const r = await mcp.call('wt_close', { id: ID_B.slice(0, 8) });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('APPROVED and CLOSED');
    expect(r.content[0].text).not.toContain('SECRET-NAME');
    expect(posted).toEqual([{ session: ID_B, from: SELF }]);
    expect(posts(A)[0].auth).toBe(`Bearer ${TOK_A}`);
  });

  test('wt_close: unanswered reads WAITING with the id; the service refusal and a duplicate come through in the server\'s words', async () => {
    sa.hook = inbox('close', [{ id: REQ, status: 'pending', server: 'Home', session: { sessionId: ID_B }, expiresAt: Date.now() + 3600000 }]);
    spawnRemote();
    const p = (await mcp.call('wt_close', { id: ID_B.slice(0, 8), waitSec: 0 })).content[0].text;
    expect(p).toContain('Nothing was closed');
    expect(p).toContain(`wt_close request=${REQ}`);
    mcp.child.kill();
    sa.hook = (req, body, json) => (req.method === 'POST' ? json(400, { error: 'that is a service session: the owner closes it by hand' }) || true : false);
    spawnRemote();
    const svc = await mcp.call('wt_close', { id: ID_B.slice(0, 8) });
    expect(svc.isError).toBe(true);
    expect(svc.content[0].text).toContain('the close request was NOT filed (HTTP 400): that is a service session: the owner closes it by hand');
    mcp.child.kill();
    sa.hook = (req, body, json) => (req.method === 'POST' ? json(409, { error: 'a close request for that session already waits', id: REQ }) || true : false);
    spawnRemote();
    const dup = await mcp.call('wt_close', { id: ID_B.slice(0, 8) });
    expect(dup.isError).toBe(true);
    expect(dup.content[0].text).toMatch(/NOT filed \(HTTP 409\): a close request for that session already waits. Check it: wt_close request=0a1b2c3d$/);
  });

  test('wt_close: a session cannot close itself, and a short prefix is no write: no POST either way', async () => {
    sa.hook = inbox('close', [STARTED]);
    spawnRemote();
    for (const [args, want] of [[{ id: 'me' }, /cannot ask to close itself/], [{ id: SELF }, /cannot ask to close itself/], [{ id: ID_B.slice(0, 4) }, /a write needs at least 8 characters of the id \(got 4\)/]]) {
      const r = await mcp.call('wt_close', args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content[0].text, JSON.stringify(args)).toMatch(want);
    }
    expect(posts(A)).toHaveLength(0);
  });

  test('wt_send: a prefix under 8 characters is refused, and a longer one is resolved and filed', async () => {
    const posted = [];
    sa.hook = inbox('message', [{ id: REQ, status: 'pending', server: 'Home', expiresAt: Date.now() + 3600000 }], posted);
    spawnRemote();
    const bad = await mcp.call('wt_send', { id: ID_B.slice(0, 4), text: 'hello' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/a write needs at least 8 characters of the id \(got 4\)/);
    expect(posts(A)).toHaveLength(0);
    const ok = await mcp.call('wt_send', { id: ID_B.slice(0, 8), text: 'hello', waitSec: 0 });
    expect(ok.isError).toBeFalsy();
    expect(posted).toEqual([{ session: ID_B, text: 'hello', from: SELF }]);
  });

  test('wt_sessions overview lists its groups in one block', async () => {
    sa.cluster = () => [row(ID_A, 'working', 'working'), row(ID_B, 'idle', 'self'), row(SELF, 'waiting', 'you')];
    spawnRemote();
    const t = (await mcp.call('wt_sessions', { overview: true })).content[0].text;
    expect(t).toContain('3 session(s): 1 need you, 1 working, 1 other');
    expect(t.indexOf('NEEDS YOU (1)')).toBeLessThan(t.indexOf('WORKING (1)'));
    expect(t.indexOf('WORKING (1)')).toBeLessThan(t.indexOf('OTHER (1)'));
    const bad = await mcp.call('wt_sessions', { overview: true, status: 'idle' });
    expect(bad.isError).toBe(true);
  });

  test('#763 wt_read turn asks the server for that many turns and returns the one, whole', async () => {
    const long = 'w'.repeat(3000) + ' the end';
    sa.hook = (req, body, json) => (req.url.endsWith('/transcript?limit=2') ? json(200, { messages: [{ role: 'assistant', text: long, toolUses: [] }, { role: 'user', userKind: 'human', text: 'ok' }] }) || true : false);
    spawnRemote();
    const r = await mcp.call('wt_read', { id: ID_A.slice(0, 8), turn: 2 });
    expect(r.isError, JSON.stringify(r)).toBeFalsy();
    expect(r.content[0].text).toContain(long);
    expect((await mcp.call('wt_read', { id: ID_A.slice(0, 8), part: 2 })).isError).toBe(true);
    // A question on the screen is read only for a session that has one open, and one that cannot be read is no error.
    const open = { pending: true, question: { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }] }] } };
    sa.cluster = () => [{ ...row(ID_A, 'waiting', 'you'), waitingFor: 'question' }, row(ID_B, 'idle')];
    sa.hook = (req, body, json) => (req.url.endsWith('/pending-question') ? json(200, open) || true : false);
    expect((await mcp.call('wt_session', { id: ID_A.slice(0, 8) })).content[0].text).toContain('? [open on its screen] Which colour?');
    A.reqs.length = 0;
    await mcp.call('wt_session', { id: ID_B.slice(0, 8) });
    expect(A.reqs.some((q) => q.url.endsWith('/pending-question'))).toBe(false);
    sa.hook = (req, body, json) => (req.url.endsWith('/pending-question') ? json(403, { error: 'no' }) || true : false);
    expect((await mcp.call('wt_session', { id: ID_A.slice(0, 8) })).isError).toBeFalsy();
  });

  test('an unknown machine and an unknown argument are refused, naming what is known; the argument is refused before any request', async () => {
    spawnRemote();
    const m = await mcp.call('wt_sessions', { machine: 'Nowhere' });
    expect(m.isError).toBe(true);
    expect(m.content[0].text).toContain('no machine Nowhere; known: Stub');
    const before = A.reqs.length;
    const a = await mcp.call('wt_sessions', { host: 'Home' });
    expect(a.isError).toBe(true);
    expect(a.content[0].text).toContain('unknown argument host: wt_sessions takes machine, status, mine, limit, overview');
    expect(A.reqs).toHaveLength(before);
  });
});
