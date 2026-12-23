// @ts-check
// scripts/wt-gateway.js: the MCP tools over HTTP for the container that sits beside the owner's Teams connector. What is
// proven here: only the owner, signed in for the right application, gets an answer; only the read-only tools exist; what it
// logs holds no content and no token; and its reads take the same two-server path as wt-mcp's remote mode. A stub plays
// Microsoft, and stub servers with scoped tokens play the cluster.
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const grants = require('../lib/wt-grants');
const T = require('../lib/wt-mcp-tools');
const G = require('../scripts/wt-gateway');

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const APP = '33333333-3333-4333-8333-333333333333';
const OTHER_APP = '44444444-4444-4444-8444-444444444444';
const SID = 'aaaaaaaa-1111-4111-8111-111111111111';

/** What a Microsoft sign-in token looks like from outside: three parts, the middle one naming the application. */
const msToken = (appid, who = OWNER) => `h.${Buffer.from(JSON.stringify({ appid, who, n: crypto.randomUUID() })).toString('base64url')}.s`;

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  const { port } = /** @type {any} */ (server.address());
  return { server, port, url: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

/** Microsoft Graph's /me: it answers with the id the token carries; [state.status] makes it refuse or fail. */
async function startGraph(state) {
  return listen((req, res) => {
    state.calls = (state.calls || 0) + 1;
    state.url = req.url;
    if (state.status) { res.writeHead(state.status); return res.end('{}'); }
    const { who } = JSON.parse(Buffer.from(String(req.headers.authorization).slice(7).split('.')[1], 'base64url').toString());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: who }));
  });
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
const callOf = (name, args = {}) => ({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } });

function post(url, body, { token, headers = {}, method = 'POST', signal } = /** @type {any} */ ({})) {
  return fetch(url, {
    method, signal, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test.describe('who is let in', () => {
  let graph; let gs; let gate; let log; let clock; let url;
  test.beforeEach(async () => {
    gs = {}; log = []; clock = 1_800_000_000_000;
    graph = await startGraph(gs);
    const isOwner = G.ownerCheck({ ownerId: OWNER, appId: APP, graph: graph.url, now: () => clock });
    const server = G.createGateway({ isOwner, log: (l) => log.push(l) });
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
    gate = server;
    url = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}${G.MCP_PATH}`;
  });
  test.afterEach(async () => { gate.closeAllConnections(); await new Promise((r) => gate.close(r)); await graph.close(); });

  test('the owner, signed in for this application, is answered', async () => {
    const r = await post(url, initialize, { token: msToken(APP) });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect((await r.json()).result.serverInfo.version).toBe(T.WT_MCP_VERSION);
    expect(gs.url).toBe('/v1.0/me?$select=id');
  });

  test('another person, another application, a token that names none: 403, before the body is looked at', async () => {
    for (const token of [msToken(APP, OTHER), msToken(OTHER_APP), msToken(undefined)]) {
      const r = await post(url, 'not json', { token });
      expect(r.status).toBe(403);
      expect(await r.text()).toBe('');
    }
    expect(log.every((l) => l.endsWith('refused: not the owner'))).toBe(true);
  });

  test('a sign-in Microsoft refuses is 403; Microsoft not answering is 503, never a yes', async () => {
    gs.status = 401;
    expect((await post(url, list, { token: msToken(APP) })).status).toBe(403);
    gs.status = 500;
    const r = await post(url, list, { token: msToken(APP) });
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('10');
    await graph.close();
    expect((await post(url, list, { token: msToken(APP) })).status).toBe(503);
  });

  test('no sign-in 401, a browser 403, another path 404, another method 405: Microsoft is not asked', async () => {
    const token = msToken(APP);
    expect((await post(url, list)).status).toBe(401);
    expect((await post(url, list, { headers: { Authorization: 'Basic abc' } })).status).toBe(401);
    expect((await post(url, list, { token, headers: { Origin: 'https://example.com' } })).status).toBe(403);
    expect((await post(url.replace(G.MCP_PATH, '/api/sessions'), list, { token })).status).toBe(404);
    expect((await post(url, null, { token, method: 'GET' })).status).toBe(405);
    expect(gs.calls).toBeUndefined();
  });

  test('Microsoft\'s yes is reused for one token for five minutes; a refusal is never kept', async () => {
    const token = msToken(APP);
    await post(url, list, { token });
    await post(url, list, { token });
    expect(gs.calls).toBe(1);
    clock += 5 * 60 * 1000 + 1;
    await post(url, list, { token });
    expect(gs.calls).toBe(2);
    await post(url, list, { token: msToken(APP) });
    expect(gs.calls).toBe(3);
    gs.status = 401;
    const bad = msToken(APP);
    await post(url, list, { token: bad });
    gs.status = 0;
    expect((await post(url, list, { token: bad })).status).toBe(200);
  });

  test('what is not one JSON-RPC message is refused; a notification is taken and answered with nothing', async () => {
    const token = msToken(APP);
    expect((await post(url, '{', { token })).status).toBe(400);
    expect((await post(url, [list, list], { token })).status).toBe(400);
    expect((await post(url, '"x"', { token })).status).toBe(400);
    expect((await post(url, 'x'.repeat(G.BODY_MAX + 1), { token })).status).toBe(413);
    const r = await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { token });
    expect(r.status).toBe(202);
    expect(await r.text()).toBe('');
  });

  test('only the read-only tools exist: the ones that ask for a change are not listed and not callable', async () => {
    const token = msToken(APP);
    const names = (await (await post(url, list, { token })).json()).result.tools.map((t) => t.name);
    expect(names.sort()).toEqual(['wt_read', 'wt_session', 'wt_sessions', 'wt_wait']);
    for (const name of T.TOOLS.map((t) => t.name).filter((n) => !names.includes(n))) {
      const m = await (await post(url, callOf(name, { project: 'x', machine: 'y', task: 'z' }), { token })).json();
      expect(m.error, name).toBeTruthy();
      expect(m.result).toBeUndefined();
    }
    expect(log.at(-1)).toMatch(/\tunknown\trefused\t\d+ms$/);
  });
});

test('both ids are required, as ids: no value of either opens the gateway to everyone', () => {
  for (const bad of [{ ownerId: OWNER }, { appId: APP }, { ownerId: '', appId: APP }, { ownerId: '*', appId: APP }, { ownerId: OWNER, appId: 'app' }]) {
    expect(() => G.ownerCheck(/** @type {any} */ (bad))).toThrow(/give the id/);
  }
});

test('a wait ends before claude.ai cuts the call: over the cap and unset are the cap, a shorter one stays', () => {
  const sec = (args) => G.capWait(callOf('wt_wait', args), 180).params.arguments.timeoutSec;
  expect(sec({ ids: ['a'] })).toBe(180);
  expect(sec({ timeoutSec: 1800 })).toBe(180);
  expect(sec({ timeoutSec: 30 })).toBe(30);
  expect(G.WAIT_CAP_SEC).toBeLessThan(240);
  const other = callOf('wt_read', { session: 'a' });
  expect(G.capWait(other, 180)).toBe(other);
  const wait = G.TOOLS.find((t) => t.name === 'wt_wait');
  expect(wait.inputSchema.properties.timeoutSec.maximum).toBe(G.WAIT_CAP_SEC);
  expect(T.TOOLS.find((t) => t.name === 'wt_wait').inputSchema.properties.timeoutSec.maximum).toBeGreaterThan(G.WAIT_CAP_SEC);
});

test('#763 the request tools join only when asked for, by name, and their wait ends in time too', () => {
  const names = (tools) => tools.map((t) => t.name).sort();
  expect(names(G.toolsOf(false))).toEqual(['wt_read', 'wt_session', 'wt_sessions', 'wt_wait']);
  expect(names(G.toolsOf(true))).toEqual(['wt_ado', 'wt_close', 'wt_read', 'wt_restart', 'wt_send', 'wt_session', 'wt_sessions', 'wt_start', 'wt_usage', 'wt_wait']);
  for (const t of G.toolsOf(true).filter((x) => G.REQUEST_TOOLS.includes(x.name) && x.name !== 'wt_usage')) {
    expect(t.annotations.readOnlyHint, t.name).toBe(false); // Claude asks before it runs one
    expect(t.inputSchema.properties.waitSec.maximum, t.name).toBe(G.WAIT_CAP_SEC);
    expect(G.capWait(callOf(t.name, { waitSec: 600 }), 150).params.arguments.waitSec).toBe(150);
    const unset = callOf(t.name, {}); // its own default is far under the cap
    expect(G.capWait(unset, 150)).toBe(unset);
  }
});

test('the program needs exactly these files and no npm module: what a container must be given', () => {
  const root = path.join(__dirname, '..');
  const seen = new Set();
  const outside = new Set();
  (function walk(f) {
    if (seen.has(f)) return;
    seen.add(f);
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\brequire\('([^']+)'\)/g)) {
      if (m[1].startsWith('.')) walk(require.resolve(path.resolve(path.dirname(f), m[1]))); else outside.add(m[1]);
    }
  }(path.join(root, 'scripts', 'wt-gateway.js')));
  expect([...seen].map((f) => path.relative(root, f).replace(/\\/g, '/')).sort()).toEqual([
    'lib/ansi.js', 'lib/handed-off.js', 'lib/wt-grants.js', 'lib/wt-mcp-remote.js', 'lib/wt-mcp-tools.js',
    'scripts/wt-api.js', 'scripts/wt-gateway.js', 'scripts/wt-mcp.js']);
  const builtin = require('module').builtinModules;
  expect([...outside].filter((m) => !builtin.includes(m.replace(/^node:/, '')))).toEqual([]);
});

// The real process: its settings, its loopback-only port, and its reads from two servers.
test.describe('as a process, over two servers', () => {
  const cli = path.join(__dirname, '..', 'scripts', 'wt-gateway.js');
  const TOK = { Alpha: 'wts_' + crypto.randomBytes(32).toString('base64url'), Beta: 'wts_' + crypto.randomBytes(32).toString('base64url') };
  const SECRET_NAME = 'a session name nobody should log';
  /** @type {any} */ let child; let doors; let graph; let dir;

  /** A web-terminal that lets in its own token only, with [grant], and records what it was asked. */
  async function door(name, grant = 'read') {
    const reqs = [];
    const d = await listen((req, res) => {
      reqs.push(`${req.method} ${req.url}`);
      const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== `Bearer ${TOK[name]}`) return json(401, { error: 'bad token' });
      if (!grants.isAllowed([grant], req.method, req.url)) return json(403, { error: 'not in the grant' });
      const row = { id: SID, sessionId: SID, name: SECRET_NAME, status: 'working', server: name, agent: 'claude' };
      if (req.url === '/api/cluster/sessions') return json(200, { sessions: [row], servers: [{ name, url: null, online: true, version: '9.9.9 (x)' }] });
      if (req.url === '/api/usage-freeze') return json(200, { frozen: false });
      if (req.url === '/api/sessions') return json(200, [row]);
      if (req.url === '/api/mc/message-request') return json(202, { id: 'abcd1234', status: 'pending' });
      if (req.url === '/api/mc/message-request/abcd1234') return json(200, { id: 'abcd1234', server: name, session: { sessionId: SID }, status: 'sent' });
      return json(404, { error: 'no' });
    });
    return { ...d, reqs };
  }
  const env = (extra) => {
    const servers = Object.keys(TOK).map((name) => {
      const tokenFile = path.join(dir, `${name}.txt`);
      fs.writeFileSync(tokenFile, TOK[name] + '\n');
      return { name, url: doors[name].url, tokenFile };
    });
    const cfg = path.join(dir, 'wt-mcp.json');
    fs.writeFileSync(cfg, JSON.stringify({ servers }));
    return { ...process.env, WT_MCP_CONFIG: cfg, WT_GATEWAY_OWNER_ID: OWNER, WT_GATEWAY_APP_ID: APP, WT_MCP_POLL_MS: '40', ...extra };
  };
  const run = (e) => {
    const c = spawn(process.execPath, [cli], { env: e, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = { c, stdout: '', stderr: '', exit: new Promise((r) => c.on('exit', r)) };
    c.stdout.on('data', (d) => { out.stdout += d; });
    c.stderr.on('data', (d) => { out.stderr += d; });
    return out;
  };

  test.beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-gateway-'));
    doors = { Alpha: await door('Alpha'), Beta: await door('Beta') };
    graph = await startGraph({});
  });
  test.afterEach(async () => {
    if (child) { child.c.kill(); await child.exit; child = null; }
    await Promise.all([doors.Alpha.close(), doors.Beta.close(), graph.close()]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('without its settings it does not start, and says which one is missing', async () => {
    for (const k of ['WT_MCP_CONFIG', 'WT_GATEWAY_OWNER_ID', 'WT_GATEWAY_APP_ID']) {
      const r = run(env({ [k]: '' }));
      expect(await r.exit, k).toBe(1);
      expect(r.stderr).toContain(k);
    }
  });

  test('at its start it uses each server\'s own token once, so neither ends unused; one that is off stops nothing', async () => {
    const free = async () => { const l = await listen(() => {}); await l.close(); return l.port; };
    child = run(env({ WT_GATEWAY_PORT: String(await free()) }));
    await expect.poll(() => [doors.Alpha.reqs, doors.Beta.reqs]).toEqual([['GET /api/scoped-token/self'], ['GET /api/scoped-token/self']]);
    child.c.kill(); await child.exit;
    const e = env({ WT_GATEWAY_PORT: String(await free()) });
    await doors.Alpha.close();
    child = run(e);
    await expect.poll(() => doors.Beta.reqs.length).toBe(2);
    await expect.poll(() => child.stdout).toContain('listening on');
    expect(child.stderr).toBe('');
  });

  test('it listens on loopback unless told every address, and on nothing else', async () => {
    const free = await listen(() => {});
    await free.close();
    child = run(env({ WT_GATEWAY_PORT: String(free.port) }));
    await expect.poll(() => child.stdout).toContain(`listening on 127.0.0.1:${free.port}`);
    expect((await fetch(`http://127.0.0.1:${free.port}/`)).status).toBe(404);
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (lan) await expect(fetch(`http://${lan.address}:${free.port}/`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
    const odd = run(env({ WT_GATEWAY_HOST: lan ? lan.address : '10.0.0.1' }));
    expect(await odd.exit).toBe(1);
    expect(odd.stderr).toContain('WT_GATEWAY_HOST');
  });

  // The process always asks the real Microsoft, so these run its server in a child of this file with the stub in its place.
  async function gateway(requests = false) {
    const boot = path.join(dir, 'boot.js');
    fs.writeFileSync(boot, `const G = require(${JSON.stringify(cli)});
      const isOwner = G.ownerCheck({ ownerId: process.env.WT_GATEWAY_OWNER_ID, appId: process.env.WT_GATEWAY_APP_ID, graph: ${JSON.stringify(graph.url)} });
      const s = G.createGateway({ isOwner, requests: ${requests}, log: (l) => console.log(l) });
      s.listen(0, '127.0.0.1', () => console.log('port ' + s.address().port));`);
    const c = spawn(process.execPath, [boot], { env: env({}), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = { c, stdout: '', stderr: '', exit: new Promise((r) => c.on('exit', r)) };
    c.stdout.on('data', (d) => { out.stdout += d; });
    c.stderr.on('data', (d) => { out.stderr += d; });
    child = out;
    await expect.poll(() => out.stdout).toMatch(/port \d+/);
    return `http://127.0.0.1:${/port (\d+)/.exec(out.stdout)[1]}${G.MCP_PATH}`;
  }
  const textOf = async (r) => { const m = await r.json(); return m.result.content[0].text; };

  test('it reads from the first server, and from the second when the first is down; the log holds no content and no token', async () => {
    const url = await gateway();
    const token = msToken(APP);
    const first = await textOf(await post(url, callOf('wt_sessions'), { token }));
    expect(first).toContain(SECRET_NAME);
    expect(doors.Beta.reqs).toEqual([]);
    await doors.Alpha.close();
    const second = await textOf(await post(url, callOf('wt_sessions'), { token }));
    expect(second).toContain(SECRET_NAME);
    expect(second).toContain('Beta');
    expect(doors.Beta.reqs.length).toBeGreaterThan(0);

    const lines = child.stdout.trim().split('\n').slice(1);
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z\twt_sessions\tok\t\d+ms$/);
    for (const secret of [token, SECRET_NAME, TOK.Alpha, TOK.Beta]) expect(child.stdout + child.stderr).not.toContain(secret);
  });

  test('#763 with requests on, a message is filed for the owner\'s Approve and its answer read; the log holds none of it', async () => {
    await Promise.all([doors.Alpha.close(), doors.Beta.close()]);
    doors = { Alpha: await door('Alpha', 'bridge'), Beta: await door('Beta', 'bridge') };
    const url = await gateway(true);
    const text = 'words nobody should log';
    const said = await textOf(await post(url, callOf('wt_send', { id: SID, text }), { token: msToken(APP) }));
    expect(said).toContain('APPROVED and SENT');
    expect(doors.Alpha.reqs.filter((r) => r.startsWith('POST'))).toEqual(['POST /api/mc/message-request']);
    expect(child.stdout).toMatch(/\twt_send\tok\t\d+ms/);
    expect(child.stdout + child.stderr).not.toContain(text);
  });

  test('#763 with requests on but a `read` token, the server refuses: nothing is filed, and it says why', async () => {
    const url = await gateway(true);
    const m = await (await post(url, callOf('wt_send', { id: SID, text: 'x' }), { token: msToken(APP) })).json();
    expect(m.result.isError).toBe(true);
    expect(m.result.content[0].text).toMatch(/token was refused by Alpha.*--grant bridge/);
  });

  test('the process offers the request tools only at WT_GATEWAY_REQUESTS=1', async () => {
    for (const [v, on] of [['1', true], ['true', false], ['', false]]) {
      const free = await listen(() => {});
      await free.close();
      child = run(env({ WT_GATEWAY_PORT: String(free.port), WT_GATEWAY_REQUESTS: String(v) }));
      await expect.poll(() => child.stdout).toContain(`listening on 127.0.0.1:${free.port}`);
      expect(child.stdout.includes('requests on'), String(v)).toBe(on);
      child.c.kill(); await child.exit; child = null;
    }
  });

  test('a caller that hangs up during a wait ends it: the servers are not asked again', async () => {
    const url = await gateway();
    const ctl = new AbortController();
    const p = post(url, callOf('wt_wait', { ids: [SID], timeoutSec: 60 }), { token: msToken(APP), signal: ctl.signal }).catch(() => null);
    await expect.poll(() => doors.Alpha.reqs.length).toBeGreaterThan(3);
    ctl.abort();
    await p;
    await expect.poll(() => child.stdout).toMatch(/\twt_wait\tcancelled\t/);
    const n = doors.Alpha.reqs.length;
    await new Promise((r) => setTimeout(r, 400));
    expect(doors.Alpha.reqs.length).toBe(n);
  });
});
