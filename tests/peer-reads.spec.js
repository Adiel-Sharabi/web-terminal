// @ts-check
// lib/peer-reads.js - #715: a peer that was down on its last read is answered from that record at
// once (one background re-read runs); a peer that answered, or was never read, is waited for.
const { test, expect } = require('@playwright/test');
const { createPeerReads } = require('../lib/peer-reads');

function peer() {
  /** @type {Array<(r: any) => void>} */
  const answers = [];
  let starts = 0;
  return { start: () => { starts++; return new Promise((r) => answers.push(r)); }, answers, starts: () => starts };
}
const tick = () => new Promise((r) => setImmediate(r));
const DOWN = { online: false, sessions: [], reason: 'Timeout' };
const UP = (n) => ({ online: true, sessions: Array.from({ length: n }, (_, i) => ({ id: `s${i}` })) });

test.describe('createPeerReads', () => {
  test('a peer never read is waited for', async () => {
    const reads = createPeerReads();
    const p = peer();
    let got = null;
    reads.read('u', p.start).then((r) => { got = r; });
    await tick();
    expect(got).toBeNull();
    p.answers[0](UP(2));
    await tick();
    expect(got).toEqual(UP(2));
  });

  test('a peer that was down is answered at once, while ONE read runs in the background', async () => {
    const reads = createPeerReads();
    const p = peer();
    const first = reads.read('u', p.start);
    await tick();
    p.answers[0](DOWN);
    expect(await first).toEqual(DOWN);
    // The next fan-outs: no wait, and never a second read while one is out.
    expect(await reads.read('u', p.start)).toEqual(DOWN);
    expect(await reads.read('u', p.start)).toEqual(DOWN);
    expect(p.starts()).toBe(2);
    // It comes back: the fan-out after that read serves it (and waits for its next read as usual).
    p.answers[1](UP(1));
    await tick();
    let got = null;
    reads.read('u', p.start).then((r) => { got = r; });
    await tick();
    expect(p.starts()).toBe(3);
    expect(got).toBeNull();
    p.answers[2](UP(3));
    await tick();
    expect(got).toEqual(UP(3));
  });

  test('a peer that answered last time is waited for, never served from memory', async () => {
    const reads = createPeerReads();
    const p = peer();
    const a = reads.read('u', p.start);
    await tick();
    p.answers[0](UP(1));
    await a;
    let got = null;
    reads.read('u', p.start).then((r) => { got = r; });
    await tick();
    expect(got).toBeNull();
    p.answers[1](DOWN); // it went down meanwhile: that is what this fan-out says
    await tick();
    expect(got).toEqual(DOWN);
  });

  test('a credential problem (needsAuth) is never served from memory: a login shows on the next read', async () => {
    const reads = createPeerReads();
    const noToken = { online: false, needsAuth: true, sessions: [], reason: 'no stored token' };
    expect(await reads.read('u', async () => noToken)).toEqual(noToken);
    expect(await reads.read('u', async () => UP(1))).toEqual(UP(1));
  });

  test('a read that throws is an unreachable record, never a rejection', async () => {
    const reads = createPeerReads();
    const r = await reads.read('u', () => { throw new Error('boom'); });
    expect(r).toEqual({ online: false, sessions: [], reason: 'boom' });
  });

  test('peers are apart: one down never delays another', async () => {
    const reads = createPeerReads();
    const down = peer();
    const up = peer();
    const d = reads.read('down', down.start);
    await tick();
    down.answers[0](DOWN);
    await d;
    const both = Promise.all([reads.read('down', down.start), reads.read('up', up.start)]);
    await tick();
    up.answers[0](UP(1));
    expect(await both).toEqual([DOWN, UP(1)]);
  });

  test('a read asked after refresh() does not join one that started before it (a write may postdate it)', async () => {
    const reads = createPeerReads();
    const p = peer();
    const old = reads.read('u', p.start);
    await tick();
    reads.refresh();
    let got = null;
    reads.read('u', p.start).then((r) => { got = r; });
    await tick();
    expect(p.starts()).toBe(1); // one at a time per peer: it waits for the old read
    p.answers[0](UP(1)); // the old answer, from before the write
    expect(await old).toEqual(UP(1));
    await tick();
    expect(got).toBeNull(); // not served the old answer
    expect(p.starts()).toBe(2);
    p.answers[1](UP(5));
    await tick();
    expect(got).toEqual(UP(5));
  });

  test('refresh() does not hold back a down peer: it is still answered at once', async () => {
    const reads = createPeerReads();
    const p = peer();
    const first = reads.read('u', p.start);
    await tick();
    p.answers[0](DOWN);
    await first;
    await reads.read('u', p.start); // background re-read now out
    reads.refresh();
    expect(await reads.read('u', p.start)).toEqual(DOWN);
  });
});
