// @ts-check
// lib/cluster-fetch.js - #715: a peer that is down must cost the timeout the caller asked for, no more.
//
// `request.setTimeout` is an IDLE timer that Node arms only once the socket has CONNECTED, so a
// connect that never completes (an offline tailnet peer: the SYN goes unanswered) was bounded by
// nothing we chose. Measured 2026-12-16 with two peers down: a fetch asked for 3000 ms took 5012 ms,
// every cluster fan-out paid it, and Mission Control's home read (two fan-outs) took 10.2 s - past
// the companion's 10 s client timeout, so it never arrived while a peer was down.
const { test, expect } = require('@playwright/test');
const http = require('http');
const { clusterFetch } = require('../lib/cluster-fetch');

/** A DNS answer that never comes: the socket stays "connecting" for good, deterministically. */
const neverResolves = () => {};

function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test.describe('clusterFetch', () => {
  test('a connect that never completes rejects at the asked timeout', async () => {
    const t0 = Date.now();
    const err = await clusterFetch('http://peer.invalid/api/sessions', { timeout: 300, lookup: neverResolves }).then(() => null, (e) => e);
    const took = Date.now() - t0;
    expect(err && err.message).toBe('Timeout');
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(1500);
  });

  test('a peer that accepts and never answers rejects at the asked timeout', async () => {
    const srv = await serve(() => { /* never answers */ });
    try {
      const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
      const t0 = Date.now();
      const err = await clusterFetch(`http://127.0.0.1:${port}/x`, { timeout: 300 }).then(() => null, (e) => e);
      expect(err && err.message).toBe('Timeout');
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally { srv.closeAllConnections(); srv.close(); }
  });

  test('a body that keeps arriving is not cut by the deadline (idle timer only, once answered)', async () => {
    // Headers at once, then a chunk every 150 ms for ~900 ms: longer than the 400 ms timeout in
    // total, never idle that long. The cluster proxy relays large answers this way.
    const srv = await serve((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      let n = 0;
      const t = setInterval(() => { res.write(`c${n}`); if (++n === 6) { clearInterval(t); res.end(); } }, 150);
    });
    try {
      const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
      const r = await clusterFetch(`http://127.0.0.1:${port}/x`, { timeout: 400 });
      expect(r).toEqual({ ok: true, status: 200, body: 'c0c1c2c3c4c5' });
    } finally { srv.close(); }
  });

  test('answers {ok, status, body}; a non-2xx is an answer, not a rejection', async () => {
    const srv = await serve((req, res) => { res.writeHead(401); res.end('no'); });
    try {
      const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
      expect(await clusterFetch(`http://127.0.0.1:${port}/x`, { timeout: 1000 })).toEqual({ ok: false, status: 401, body: 'no' });
    } finally { srv.close(); }
  });
});
