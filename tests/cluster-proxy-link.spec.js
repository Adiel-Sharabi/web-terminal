// @ts-check
// The cluster proxy against a peer that misbehaves.
//  #912 - a POST with no body, with bad JSON or to a badly encoded address threw outside the
//         handler's try: no answer, and an unhandled rejection that ends the web server.
//  #914 - a viewer who left while the peer link was connecting left that link open, and a peer that
//         accepts and closes at once was retried for ever (`open` reset the retry count).
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const { AUTH, authCtx, BASE } = require('./test-helpers');

const PORT = Number(new URL(BASE).port);
const TOK_FILE = process.env.WT_CLUSTER_TOKENS_FILE || path.join(__dirname, '..', 'cluster-tokens.test.json');
const LIVE_CONFIG_MS = 5600;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.describe('cluster proxy: a peer that misbehaves', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(90000);

  /** What the stub peer does with the next connections, and what it saw. */
  const peerState = { upgradeDelayMs: 0, refuse: false, greet: true, sockets: [], received: [], requests: [] };
  let peer; let wss; let peerUrl; let api; let token;

  test.beforeAll(async () => {
    peer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        peerState.requests.push({ method: req.method, url: req.url, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    wss = new WebSocket.Server({ noServer: true });
    peer.on('upgrade', (req, socket, head) => {
      setTimeout(() => wss.handleUpgrade(req, socket, head, (ws) => {
        peerState.sockets.push(ws);
        /** What THIS link was sent: a real peer judges each new socket on its own. */
        ws.got = [];
        ws.on('message', (m) => { ws.got.push(m.toString()); peerState.received.push(m.toString()); });
        if (peerState.refuse) ws.close(1008, 'Unauthorized');
        else if (peerState.greet) ws.send('hello');
      }), peerState.upgradeDelayMs);
    });
    await new Promise((r) => peer.listen(0, '127.0.0.1', () => r(undefined)));
    peerUrl = `http://127.0.0.1:${/** @type {any} */ (peer.address()).port}`;
    api = await authCtx();
    const r = await api.post('/api/auth/token', { data: { user: AUTH.user, password: AUTH.password, label: 'spec-proxy-link' } });
    token = (await r.json()).token;
    let tokens = {};
    try { tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); } catch { /* first to need it */ }
    tokens[peerUrl] = { token: crypto.randomBytes(32).toString('hex'), name: 'linkpeer', authenticated: Date.now() };
    fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2));
    await sleep(LIVE_CONFIG_MS);
  });

  test.afterAll(async () => {
    try { const tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); delete tokens[peerUrl]; fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2)); } catch {}
    try { await api.delete(`/api/auth/tokens/${token}`); } catch {}
    try { await api.dispose(); } catch {}
    for (const ws of peerState.sockets) ws.terminate();
    await new Promise((r) => peer.close(r));
  });

  test.beforeEach(() => {
    for (const ws of peerState.sockets) ws.terminate();
    Object.assign(peerState, { upgradeDelayMs: 0, refuse: false, greet: true, sockets: [], received: [], requests: [] });
  });

  // http.request, not a Playwright context: it can send a POST with no body and no Content-Type.
  function post(rawPath, { body, contentType } = {}) {
    return new Promise((resolve, reject) => {
      /** @type {Record<string, string>} */
      const headers = { Authorization: `Bearer ${token}` };
      if (contentType) headers['Content-Type'] = contentType;
      headers['Content-Length'] = String(body ? Buffer.byteLength(body) : 0);
      const req = http.request({ host: '127.0.0.1', port: PORT, path: rawPath, method: 'POST', headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.setTimeout(8000, () => req.destroy(new Error('no answer')));
      req.end(body);
    });
  }

  const apiPath = (tail) => `/cluster/${encodeURIComponent(peerUrl)}/api/${tail}`;
  const wsUrl = (server = encodeURIComponent(peerUrl)) =>
    `ws://127.0.0.1:${PORT}/cluster/${server}/ws/${crypto.randomUUID()}?token=${token}`;

  const MODE = JSON.stringify({ mode: 'active', browserId: 'spec-proxy-link' });
  const RESIZE = JSON.stringify({ resize: { cols: 100, rows: 30 } });

  /** A viewer socket with what it was sent, and how it ended. With `app` it sends what app.html
   *  sends: `mode` and `resize` on open, and `resize` again whenever it is asked. */
  function viewer(url = wsUrl(), { app = false } = {}) {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    const seen = { frames: [], closeCode: null };
    if (app) ws.on('open', () => { ws.send(MODE); ws.send(RESIZE); });
    ws.on('message', (d) => {
      seen.frames.push(d.toString());
      if (app && d.toString().startsWith('{"requestResize"')) ws.send(RESIZE);
    });
    ws.on('close', (code) => { seen.closeCode = code; });
    ws.on('error', () => {});
    return { ws, seen, opened: new Promise((r) => ws.once('open', r)) };
  }

  test('#912 a POST with no body is forwarded as an empty one', async () => {
    const r = await post(apiPath('sessions/x/attention/clear'));
    expect(r.status).toBe(200);
    expect(peerState.requests).toHaveLength(1);
    expect(peerState.requests[0].body).toBe('{}');
  });

  test('#912 a body sent with no Content-Type still reaches the peer', async () => {
    const r = await post(apiPath('sessions/x/attention/clear'), { body: '{"a":1}' });
    expect(r.status).toBe(200);
    expect(peerState.requests[0].body).toBe('{"a":1}');
  });

  test('#912 bad JSON and a bad address answer 400, and the server goes on answering', async () => {
    const bad = await post(apiPath('sessions/x/attention/clear'), { body: '{nope', contentType: 'application/json' });
    expect(bad.status).toBe(400);
    const address = await post('/cluster/%25/api/sessions/x/attention/clear');
    expect(address.status).toBe(400);
    expect(peerState.requests, 'nothing was forwarded').toHaveLength(0);
    expect((await post(apiPath('sessions/x/attention/clear'))).status).toBe(200);
  });

  test('#912 a terminal socket to a bad address is closed, not thrown on', async () => {
    const v = viewer(wsUrl('%25'));
    await expect.poll(() => v.seen.closeCode, { timeout: 8000 }).toBe(1008);
  });

  test('#914 a viewer who leaves while the link is connecting leaves nothing open on the peer', async () => {
    peerState.upgradeDelayMs = 600;
    const v = viewer();
    await v.opened;
    await sleep(100);
    v.ws.close();
    // Past the peer's delayed upgrade: whatever was going to open has opened.
    await sleep(1500);
    expect(peerState.sockets.filter((s) => s.readyState === WebSocket.OPEN)).toHaveLength(0);
  });

  test('#914 a normal reconnect still delivers what was typed during the outage, once and in order', async () => {
    const v = viewer();
    await expect.poll(() => v.seen.frames).toContain('hello');
    v.ws.send('before');
    await expect.poll(() => peerState.received).toEqual(['before']);
    peerState.upgradeDelayMs = 500;
    peerState.sockets[0].terminate();
    await sleep(100);
    v.ws.send('during-1');
    v.ws.send('during-2');
    await expect.poll(() => peerState.received, { timeout: 8000 }).toEqual(['before', 'during-1', 'during-2']);
    v.ws.send('after');
    await expect.poll(() => peerState.received).toEqual(['before', 'during-1', 'during-2', 'after']);
    expect(v.seen.closeCode).toBeNull();
    v.ws.close();
  });

  test('#914 a new link is put in the viewer\'s mode before what was typed reaches it', async () => {
    // A real peer's socket starts in background mode and drops input until a `mode` frame, and
    // app.html says `mode` only when it opens its own socket.
    const v = viewer(wsUrl(), { app: true });
    await expect.poll(() => v.seen.frames).toContain('hello');
    await expect.poll(() => peerState.sockets[0].got[0]).toBe(MODE);
    peerState.upgradeDelayMs = 500;
    peerState.sockets[0].terminate();
    await sleep(100);
    v.ws.send('during');
    const typedOrMode = () => ((peerState.sockets[1] || {}).got || []).filter((m) => m !== RESIZE);
    await expect.poll(typedOrMode, { timeout: 8000 }).toEqual([MODE, 'during']);
    v.ws.close();
  });

  test('#914 a peer that says nothing still gets the input, after the proving wait', async () => {
    peerState.greet = false;
    const v = viewer();
    await v.opened;
    v.ws.send('quiet');
    await expect.poll(() => peerState.received, { timeout: 8000 }).toEqual(['quiet']);
    v.ws.close();
  });

  test('#914 a peer that closes at once reaches the retry limit, and the viewer is told what was lost', async () => {
    peerState.refuse = true;
    const v = viewer(wsUrl(), { app: true });
    await v.opened;
    v.ws.send('typed-while-refused');
    // 10 retries with their backoff are about 37 s.
    await expect.poll(() => v.seen.closeCode, { timeout: 60000 }).toBe(1001);
    expect(peerState.sockets.length, 'the first try and ten retries').toBe(11);
    const dropped = v.seen.frames.filter((f) => f.startsWith('{"inputDropped"')).map((f) => JSON.parse(f));
    expect(dropped).toEqual([{ inputDropped: true, bytes: 'typed-while-refused'.length, writes: 1, reason: 'peer-unreachable' }]);
    expect(peerState.received, 'nothing was written into a link being refused').toEqual([]);
    expect(v.seen.frames.filter((f) => f.startsWith('{"requestResize"')), 'a refused link is never sized').toEqual([]);
  });
});
