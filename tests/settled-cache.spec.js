// @ts-check
// lib/settled-cache.js - #715: the cluster view and Mission Control's view are reused for their TTL
// after the answer ARRIVES. Counted from the start, a compute slower than its TTL was stale on
// arrival and every next reader paid the whole fan-out again (Mission Control's efforts/home: two
// fan-outs in a row, 10.2 s with a peer down, past the companion's 10 s timeout).
const { test, expect } = require('@playwright/test');
const { createSettledCache } = require('../lib/settled-cache');

function rig(ttlMs) {
  let clock = 0;
  let runs = 0;
  /** @type {Array<{resolve: (v: any) => void, reject: (e: any) => void}>} */
  const pending = [];
  const cache = createSettledCache({ ttlMs, now: () => clock,
    compute: () => { runs++; return new Promise((resolve, reject) => pending.push({ resolve, reject })); } });
  return { cache, pending, runs: () => runs, advance: (ms) => { clock += ms; } };
}
const tick = () => new Promise((r) => setImmediate(r));

test.describe('createSettledCache', () => {
  test('a compute slower than the TTL is reused after it arrives (counted from arrival, not start)', async () => {
    const r = rig(1500);
    const first = r.cache.get('u');
    await tick();
    r.advance(5000); // the fan-out took 5 s
    r.pending[0].resolve('view');
    expect(await first).toBe('view');
    r.advance(100); // the next reader, right after
    expect(await r.cache.get('u')).toBe('view');
    expect(r.runs()).toBe(1);
  });

  test('readers during a compute share it; after the TTL a new one starts', async () => {
    const r = rig(1500);
    const a = r.cache.get('u');
    const b = r.cache.get('u');
    expect(a).toBe(b);
    await tick();
    r.pending[0].resolve(1);
    await a;
    r.advance(1501);
    const c = r.cache.get('u');
    await tick();
    expect(r.runs()).toBe(2);
    r.pending[1].resolve(2);
    expect(await c).toBe(2);
  });

  test('keys are apart; a failure is dropped and the next reader retries', async () => {
    const r = rig(1500);
    const a = r.cache.get('alice');
    const b = r.cache.get('bob');
    await tick();
    expect(r.runs()).toBe(2);
    r.pending[0].reject(new Error('boom'));
    await expect(a).rejects.toThrow('boom');
    const again = r.cache.get('alice');
    await tick();
    expect(r.runs()).toBe(3);
    r.pending[1].resolve('b');
    r.pending[2].resolve('a2');
    expect(await again).toBe('a2');
    expect(await b).toBe('b');
  });

  test('clear() drops an in-flight compute too: the next reader starts a fresh one', async () => {
    const r = rig(1500);
    const a = r.cache.get('u');
    await tick();
    r.cache.clear();
    const b = r.cache.get('u');
    expect(b).not.toBe(a);
    await tick();
    expect(r.runs()).toBe(2);
    r.pending[0].resolve('old');
    r.pending[1].resolve('new');
    expect(await b).toBe('new');
    expect(await r.cache.get('u')).toBe('new');
  });
});
