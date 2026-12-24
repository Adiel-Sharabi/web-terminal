// @ts-check
// #774 - the ONE ntfy sender. lib/notify-push.js `sendNtfy` is the only place that POSTs a push to a relay; server.js's
// `postNtfy` (its test sink and its logging) and the Duet bridge keeper call it. A second sender would drift (the body shape,
// the timeout) and one of them would one day print a topic, so a grep gate holds the single owner.
const { test, expect } = require('@playwright/test');
const http = require('http');
const fs = require('fs');
const path = require('path');
const notifyPush = require('../lib/notify-push');

const ROOT = path.join(__dirname, '..');
const TOPIC = 'fixture-topic-7c1d';

/** A stub relay: answers [status] (or never answers when [hang]) and records every request body. */
function relay({ status = 200, hang = false } = {}) {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, type: req.headers['content-type'], body });
      if (hang) return; // never answers
      res.statusCode = status; res.end('{}');
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, seen,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }),
  })));
}
const MSG = { title: 'Duet bridge', message: 'It is running again.', priority: 2, tags: ['white_check_mark'] };

test.describe('#774 sendNtfy: the one ntfy sender', () => {
  test('a redirect is followed by default (the server\'s old behaviour) and never when the caller says "manual": the topic goes to the configured address only', async () => {
    const elsewhere = await relay();
    const first = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(307, { Location: `${elsewhere.url}/moved` }); res.end(); }); });
    await new Promise((r) => first.listen(0, '127.0.0.1', () => r(undefined)));
    const target = { server: `http://127.0.0.1:${first.address().port}`, topic: TOPIC };
    try {
      const followed = await notifyPush.sendNtfy(target, MSG);
      expect(followed.ok).toBe(true);
      expect(elsewhere.seen).toHaveLength(1);
      elsewhere.seen.length = 0;
      const held = await notifyPush.sendNtfy(target, MSG, { redirect: 'manual' });
      expect(held).toEqual({ ok: false, status: 307, error: null });
      expect(elsewhere.seen).toEqual([]);
    } finally { await new Promise((r) => first.close(r)); await elsewhere.close(); }
  });

  test('posts the JSON publish body to the relay and reports ok', async () => {
    const r = await relay();
    try {
      const res = await notifyPush.sendNtfy({ server: r.url, topic: TOPIC }, { ...MSG, click: 'https://example.invalid/x' });
      expect(res).toEqual({ ok: true, status: 200, error: null });
      expect(r.seen).toHaveLength(1);
      expect(r.seen[0].method).toBe('POST');
      expect(r.seen[0].type).toBe('application/json');
      expect(JSON.parse(r.seen[0].body)).toEqual({ topic: TOPIC, title: 'Duet bridge', message: 'It is running again.', priority: 2, tags: ['white_check_mark'], click: 'https://example.invalid/x' });
    } finally { await r.close(); }
  });

  test('an HTTP error is not ok and says which status; the topic is not in the result', async () => {
    const r = await relay({ status: 503 });
    try {
      const res = await notifyPush.sendNtfy({ server: r.url, topic: TOPIC }, MSG);
      expect(res.ok).toBe(false);
      expect(res.status).toBe(503);
      expect(JSON.stringify(res)).not.toContain(TOPIC);
    } finally { await r.close(); }
  });

  test('a relay that refuses the connection is not ok, never throws, and names no topic', async () => {
    const r = await relay();
    const url = r.url;
    await r.close(); // the port now refuses
    const res = await notifyPush.sendNtfy({ server: url, topic: TOPIC }, MSG);
    expect(res.ok).toBe(false);
    expect(res.status).toBeNull();
    expect(res.error).toBe('ECONNREFUSED'); // the code, never the relay's address
    expect(JSON.stringify(res)).not.toContain(TOPIC);
  });

  test('a relay that never answers is cut off at timeoutMs; with no timeoutMs nothing is aborted', async () => {
    const r = await relay({ hang: true });
    try {
      const t0 = Date.now();
      const res = await notifyPush.sendNtfy({ server: r.url, topic: TOPIC }, MSG, { timeoutMs: 300 });
      expect(res).toEqual({ ok: false, status: null, error: 'timed out' });
      expect(Date.now() - t0).toBeLessThan(5000);
      let signal = 'unset';
      await notifyPush.sendNtfy({ server: 'http://x.invalid', topic: TOPIC }, MSG, { fetchImpl: async (_u, init) => { signal = init.signal; return { ok: true, status: 200 }; } });
      expect(signal).toBeUndefined();
      await notifyPush.sendNtfy({ server: 'http://x.invalid', topic: TOPIC }, MSG, { timeoutMs: 1000, fetchImpl: async (_u, init) => { signal = init.signal; return { ok: true, status: 200 }; } });
      expect(signal).toBeInstanceOf(AbortSignal);
    } finally { await r.close(); }
  });

  test('#861 one address gets 3 s to connect, not Node\'s 250 ms, on every hop; the process default is untouched', async () => {
    const net = require('net');
    const r = await relay();
    const first = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(307, { Location: `${r.url}/moved` }); res.end(); }); });
    await new Promise((done) => first.listen(0, '127.0.0.1', () => done(undefined)));
    const seen = [];
    const real = net.Socket.prototype.connect;
    const before = net.getDefaultAutoSelectFamilyAttemptTimeout();
    net.Socket.prototype.connect = /** @type {any} */ (function (...a) {
      const o = Array.isArray(a[0]) ? a[0][0] : a[0];
      seen.push(o && o.autoSelectFamilyAttemptTimeout);
      return real.apply(this, /** @type {any} */ (a));
    });
    try {
      const res = await notifyPush.sendNtfy({ server: `http://127.0.0.1:${/** @type {any} */ (first.address()).port}`, topic: TOPIC }, MSG);
      expect(res).toEqual({ ok: true, status: 200, error: null });
    } finally {
      net.Socket.prototype.connect = real;
      await new Promise((done) => first.close(done)); await r.close();
    }
    expect(seen).toEqual([3000, 3000]);
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(before);
  });

  test('#861 redirects end: a relay that only redirects is not ok, and a 302 is never a delivery', async () => {
    let hits = 0;
    let code = 307;
    const loop = http.createServer((req, res) => { hits += 1; req.resume(); req.on('end', () => { res.writeHead(code, { Location: '/' }); res.end(); }); });
    await new Promise((done) => loop.listen(0, '127.0.0.1', () => done(undefined)));
    const target = { server: `http://127.0.0.1:${/** @type {any} */ (loop.address()).port}`, topic: TOPIC };
    try {
      expect((await notifyPush.sendNtfy(target, MSG)).ok).toBe(false);
      expect(hits).toBe(6);
      code = 302; hits = 0;
      expect(await notifyPush.sendNtfy(target, MSG)).toEqual({ ok: false, status: 302, error: null });
      expect(hits).toBe(1);
    } finally { await new Promise((done) => loop.close(done)); }
  });

  test('no target sends nothing', async () => {
    let calls = 0;
    const res = await notifyPush.sendNtfy(null, MSG, { fetchImpl: async () => { calls += 1; return { ok: true, status: 200 }; } });
    expect(res.ok).toBe(false);
    expect(calls).toBe(0);
  });

  test('GATE: the ntfy POST exists only in lib/notify-push.js (and it does exist there)', () => {
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p); else if (/\.js$/.test(e.name)) files.push(p);
      }
    };
    for (const f of ['server.js', 'monitor.js', 'pty-worker.js']) files.push(path.join(ROOT, f));
    walk(path.join(ROOT, 'lib'));
    walk(path.join(ROOT, 'scripts'));
    // A request to the relay URL, whatever the callee is called, and the JSON body that carries the topic.
    const poster = /\bfetch\w*\(\s*(?:target|t|cfg|ntfy)\.server\b|topic:\s*target\.topic\b/;
    const holders = files.filter((f) => poster.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f).replace(/\\/g, '/'));
    expect(holders).toEqual(['lib/notify-push.js']);
  });

  test('server.js postNtfy goes through sendNtfy and keeps its test sink', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
    const i = src.indexOf('async function postNtfy(');
    expect(i).toBeGreaterThan(0);
    const body = src.slice(i, src.indexOf('\n}\n', i));
    expect(body).toContain('_NTFY_SINK.push(sinkEntry)');
    expect(body).toContain('notifyPush.sendNtfy(target, msg, { timeoutMs: NTFY_TIMEOUT_MS })');
    expect(body).not.toMatch(/\bfetch\(/);
  });
});
