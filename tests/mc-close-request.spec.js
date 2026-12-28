// @ts-check
// #771 - a close REQUEST: an agent (the Duet bridge) asks the owner to close a session it has finished with. It is filed as
// the supervisor's `close-request` card on the session it is FOR, closes NOTHING, and only the owner's Approve closes it, once,
// through the gated close every close goes through (lib/closeout.js closeRefusal, re-checked at Approve). Pure rules first,
// then isolated servers that are their own supervisor authority (tests/mc-request-rig.js; never a real claude).
//
// What these specs do NOT prove: `not-idle` and `live-work` at Approve are the gate's own (lib/closeout.js closeRefusal, pinned
// by tests/supervisor-closeout*.spec.js); a NEW TURN after filing clears the close-out first, so over the route it reads
// `not-clean` (the gate checks the close-out before the status).
const { test, expect, request: pwRequest } = require('@playwright/test');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const K = require('../lib/mc-close-request');
const H = require('../lib/handed-off');
const { publicRun } = require('../lib/handoff');
const R = require('../lib/mc-start-request');
const C = require('../lib/supervisor-cases');
const CO = require('../lib/closeout');
const { sleep, until } = require('./supervisor-rig');
const { bootRig, DONE } = require('./mc-request-rig');

const A = '0b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const B = '1b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const NOW = 1_800_000_000_000;
const uuid = () => crypto.randomUUID();

test.describe('#771 close request rules (lib/mc-close-request.js, pure)', () => {
  test('case 6: the request takes `session` and `from`, nothing else; a session is a full id', () => {
    expect(K.parseRequest({ session: A.toUpperCase(), from: B.toUpperCase() })).toEqual({ value: { session: A, from: B } });
    for (const field of ['text', 'reason', 'closeoutAt']) {
      expect(K.parseRequest({ session: A, from: B, [field]: 'x' }).error, field).toContain(`unknown field "${field}"`);
    }
    for (const bad of [A.slice(0, 8), 'not-an-id', 5, null, undefined]) {
      expect(K.parseRequest({ session: bad, from: B }).error, String(bad)).toContain('session is required');
    }
    expect(K.parseRequest({ from: B }).error).toContain('session is required');
    expect(K.parseRequest({ session: A }, { scoped: false }).error).toContain('from is required');
    expect(K.parseRequest({ session: A }, { scoped: true })).toEqual({ value: { session: A, from: null } });
    expect(K.parseRequest({ session: A, from: A }).error).toContain('cannot ask to close itself');
    expect(K.parseRequest(null).error).toBeTruthy();
    expect(K.parseRequest([A]).error).toBeTruthy();
  });

  test('case 9: familyRefusal - an ancestor of the asker is refused, its own child and a stranger are not', () => {
    const chain = [{ id: 'L' }, { id: 'M', parentId: 'L' }, { id: 'K', parentId: 'M' }];
    expect(K.familyRefusal(chain, 'K', 'M')).toBe('family');
    expect(K.familyRefusal(chain, 'K', 'L')).toBe('family');
    expect(K.familyRefusal(chain, 'L', 'K')).toBeNull();
    expect(K.familyRefusal(chain, 'M', 'K')).toBeNull();
    expect(K.familyRefusal(chain, 'K', 'stranger')).toBeNull();
    // A lead link alone counts as a family link.
    expect(K.familyRefusal([{ id: 'L' }, { id: 'X', leadId: 'L' }], 'X', 'L')).toBe('family');
    // A cycle (a -> b -> a) ends: null for a stranger, family for the other end.
    const loop = [{ id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' }];
    expect(K.familyRefusal(loop, 'a', 'zzz')).toBeNull();
    expect(K.familyRefusal(loop, 'a', 'b')).toBe('family');
    // A lead that handed off is still the lead: the alias maps the old id to the new one, and both read as family.
    const aliased = [{ id: 'L' }, { id: 'C', parentId: 'OLDL' }];
    expect(K.familyRefusal(aliased, 'C', 'L', { OLDL: 'L' })).toBe('family');
    expect(K.familyRefusal(aliased, 'C', 'OLDL', { OLDL: 'L' })).toBe('family');
    // No asker, or one the scan does not hold: nothing to compare.
    expect(K.familyRefusal(chain, null, 'L')).toBeNull();
    expect(K.familyRefusal(chain, 'unknown', 'L')).toBeNull();
    expect(K.familyRefusal(null, 'K', 'L')).toBeNull();
  });

  test('case 10: filingRefusal - what the scan shows will fail, in the gate\'s own terms', () => {
    const ok = { by: 'agent', wait: { on: 'done' }, openAsks: 0 };
    expect(K.filingRefusal(ok)).toBeNull();
    // #763 - whose session it is bars no request: the owner's Approve is what closes it.
    expect(K.filingRefusal({ ...ok, by: 'human' })).toBeNull();
    expect(K.filingRefusal({ ...ok, by: null })).toBeNull();
    expect(K.filingRefusal({ ...ok, wait: { on: 'self' } })).toBe('not-done');
    expect(K.filingRefusal({ ...ok, wait: null })).toBe('not-done');
    expect(K.filingRefusal({ ...ok, openAsks: 2 })).toBe('open-asks');
    // No close-out yet is NOT a filing refusal: R5 may get a clean answer within minutes.
    expect(K.filingRefusal({ ...ok, closeout: null })).toBeNull();
  });

  test('#763 a handed-off session: filed once its successor runs and nothing is under it any more, whatever it said when it was kept', () => {
    const n = { id: A, by: 'agent', wait: { on: 'self' }, openAsks: 0, children: [], turnAt: NOW - 9000, handedOff: { to: B, name: 'next', at: NOW - 5000, because: 'a child is still mine' } };
    const g = (extra = [{ id: B }], complete = true) => ({ nodes: [n, ...extra], complete });
    expect(K.filingRefusal(n, g())).toBeNull();
    expect(K.filingRefusal(n, g([]))).toBe('successor-gone');
    expect(K.filingRefusal(n, g([{ id: 'c', replaces: [B] }])), 'the successor handed off in its turn').toBeNull();
    expect(K.filingRefusal({ ...n, children: ['c'] }, g())).toBe('live-child');
    // Any question for the owner, in any form: closing would drop it.
    for (const q of [{ openAsks: 1 }, { wait: { on: 'you' } }, { possibleAsk: true }]) expect(K.filingRefusal({ ...n, ...q }, g()), JSON.stringify(q)).toBe('open-asks');
    expect(K.filingRefusal({ ...n, handedOff: null }, g())).toBe('not-done');
    // Approve closes it at once: it is never asked for a close-out it cannot answer.
    const cfg = CO.closeoutConfig(null);
    expect(K.closeStep(n, { now: NOW, cfg, graph: g() })).toEqual({ leftover: true });
    expect(K.closeStep({ ...n, children: ['c'] }, { now: NOW, cfg, graph: g() })).toEqual({ why: 'live-child' });
    // A machine that did not answer may hold a child, or the successor: it is filed, and an approved close waits for it.
    for (const nodes of [[{ id: B }], []]) {
      expect(K.filingRefusal(n, g(nodes, false))).toBeNull();
      expect(K.closeStep(n, { now: NOW, cfg, graph: g(nodes, false) })).toEqual({ why: 'work-unknown' });
    }
    expect(K.waitsOut('work-unknown', {}, { now: NOW, cfg })).toBe(true);
    expect(K.ANYWAY).toContain('successor-gone');
    for (const why of K.LASTING) expect([K.waitsOut(why, {}, { now: NOW, cfg }), K.NOT_ANYWAY.includes(why)], why).toEqual([false, true]);
    expect(K.standingWaive(n)).toEqual(['not-done', 'not-clean']);
    expect(K.standingWaive({ ...n, handedOff: null })).toEqual([]);
    for (const why of ['successor-gone', 'work-unknown', 'live-child', 'open-asks']) expect(C.refusalText(why, 'beta'), why).not.toContain(why);
    const does = K.doesOf({ sessionId: A, name: 'old', server: 'beta' }, n);
    for (const part of [A, 'It handed its work to "next" (' + B.slice(0, 8) + ').', 'It stayed open then because: a child is still mine.', '0 live child sessions', 'nothing is closed.']) expect(does, part).toContain(part);
    expect(does).not.toContain('close-out');
    expect(does).not.toContain('another turn');
    expect(K.doesOf({ sessionId: A, server: 'beta' }, { ...n, handedOff: { ...n.handedOff, after: true } })).toContain('It ran another turn after it wrote its hand-off');
    expect(K.doesOf({ sessionId: A, server: 'beta' }, { ...n, handedOff: { ...n.handedOff, because: 'still-busy' } })).toContain('because: its last turn did not end in time.');
  });

  test('#763 handedOffTo: only a kept hand-off with no turn since; a turn after its brief is told, also over the wire', () => {
    const run = (over = {}) => ({ state: 'kept', reason: 'unsaved-work', startedAt: NOW - 9000, verdictAt: NOW - 6000, at: NOW - 3000, successorId: B, successorName: 'next', verdict: { canClose: false, why: 'a job is mine' }, ...over });
    const of = (turnAt, over) => H.handedOffTo({ turnAt, handoff: run(over) });
    expect(of(NOW - 7000)).toEqual({ to: B, name: 'next', at: NOW - 3000, because: 'a job is mine', after: false });
    expect(of(NOW - 5000), 'between the brief and the end of the hand-off').toMatchObject({ after: true });
    expect(of(NOW - 7000, { reason: 'in-use', verdict: { canClose: true } })).toMatchObject({ because: 'in-use', after: true });
    for (const [turnAt, over] of [[NOW - 1000, {}], [NOW - 7000, { reason: 'agent-back' }], [NOW - 7000, { state: 'failed' }], [NOW - 7000, { state: 'closing' }], [NOW - 7000, { successorId: null }]]) expect(of(turnAt, over), JSON.stringify(over)).toBeNull();
    // What a peer's row carries says the same as the entry the session's own server holds.
    for (const turnAt of [NOW - 7000, NOW - 5000]) expect(H.handedOffTo({ turnAt, handoff: publicRun(run()) })).toEqual(of(turnAt));
    expect(H.successorIn([{ id: A }, { id: 'c', spawn: { replaces: [B] } }], B)).toMatchObject({ id: 'c' });
    expect(H.successorIn([{ id: A }], B)).toBeNull();
  });

  test('pendingFor: the undecided, unexpired close request for that target - no other class, no other target', () => {
    const k = (extra) => ({ id: 'c1', cls: 'close-request', sessionId: A, at: NOW - 1000, decision: null, ...extra });
    expect(K.pendingFor({ c1: k() }, A, NOW)).toMatchObject({ id: 'c1' });
    expect(K.pendingFor({ c1: k({ decision: 'dismiss' }) }, A, NOW)).toBeNull();
    expect(K.pendingFor({ c1: k({ at: NOW - R.TTL_MS - 1 }) }, A, NOW)).toBeNull();
    expect(K.pendingFor({ c1: k({ cls: 'message' }) }, A, NOW)).toBeNull();
    expect(K.pendingFor({ c1: k({ cls: 'close' }) }, A, NOW)).toBeNull();
    expect(K.pendingFor({ c1: k() }, B, NOW)).toBeNull();
    expect(K.pendingFor(null, A, NOW)).toBeNull();
  });

  test('case 13: its own allowance - 5 waiting, 20 an hour; other classes never count', () => {
    const cards = (cls, n, extra = {}) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${cls}${i}`, { id: `${cls}${i}`, cls, at: NOW - 1000, decision: null, ...extra }]));
    const max = R.REQUEST_CLASSES['close-request'];
    expect(R.rateRefusal(cards('close-request', 5), NOW, 'close-request')).toContain('close requests already wait');
    expect(R.rateRefusal(cards('close-request', 4), NOW, 'close-request')).toBeNull();
    expect(R.rateRefusal(cards('close-request', max.perHour, { decision: 'dismiss' }), NOW, 'close-request')).toContain('in the last hour');
    expect(R.rateRefusal(cards('close-request', max.perHour - 1, { decision: 'dismiss' }), NOW, 'close-request')).toBeNull();
    for (const other of ['start', 'message', 'close']) {
      expect(R.rateRefusal(cards(other, 40), NOW, 'close-request'), other).toBeNull();
      expect(R.rateRefusal(cards(other, 40, { decision: 'dismiss' }), NOW, 'close-request'), other).toBeNull();
    }
  });

  test('case 21: the card says what Approve closes, as the session stands now', () => {
    const k = { id: 'c1', cls: 'close-request', sessionId: A, server: 'beta', name: 'parser', at: NOW };
    const n = { id: A, name: 'parser', server: 'beta', status: 'idle', liveWork: 2, composerDraft: { since: 1, release: null }, children: ['x'], closeout: { askedAt: 1, state: 'clean', at: 5, left: '' } };
    const does = K.doesOf(k, n);
    for (const part of ['"parser"', A, 'beta', 'it is idle', '2 running jobs', 'unsent text in its box: yes', '1 live child session,', 'close-out clean',
      'On beta: if it does not answer, nothing is closed.']) expect(does, part).toContain(part);
    expect(K.doesOf(k, { ...n, liveWork: 1, composerDraft: null, children: ['x', 'y'], closeout: { askedAt: 1, state: 'blocked', at: 5, left: 'a PR' } }))
      .toMatch(/1 running job, unsent text in its box: no, 2 live child sessions, close-out blocked/);
    expect(K.doesOf(k, { ...n, closeout: null })).toContain('close-out not yet');
    expect(K.doesOf(k, null)).toContain('not in the last scan');
    expect(K.doesOf(k, null)).toContain('On beta: if it does not answer, nothing is closed.');
    expect(K.cardText(n)).toBe('Close "parser" on beta');
    expect(K.doesOf(k, { ...n, closeout: null })).toContain('It is first asked whether anything is left open, and closes by itself on a clean answer, or when it cannot answer.');
    expect(does).not.toContain('first asks');
  });

  test('case 22: statusOf - what a caller reads, never the card\'s text', () => {
    const k = (extra) => ({ id: 'c1', cls: 'close-request', sessionId: A, server: 'beta', name: 'parser', at: NOW, text: 'secret words', decision: null, ...extra });
    const st = (x, now = NOW + 1000, acting = false) => K.statusOf(k(x), now, acting);
    expect(st({ decision: 'approve', outcome: 'closed' })).toMatchObject({ status: 'closed' });
    expect(st({ decision: 'approve', outcome: 'ended' })).toMatchObject({ status: 'ended', reason: 'already gone' });
    expect(st({ decision: 'approve', outcome: 'uncertain' })).toMatchObject({ status: 'uncertain' });
    expect(st({ decision: 'approve', outcome: 'whatever' })).toMatchObject({ status: 'uncertain' });
    expect(st({ decision: 'dismiss', outcome: 'dismissed' })).toMatchObject({ status: 'dismissed' });
    expect(st({ decision: 'retire', outcome: 'expired' })).toMatchObject({ status: 'expired' });
    expect(st({ decision: 'retire', outcome: 'session gone' })).toMatchObject({ status: 'ended', reason: 'session gone' });
    expect(st({ decision: 'retire', outcome: 'session replaced' })).toMatchObject({ status: 'ended', reason: 'session replaced' });
    expect(st({ decision: 'retire', outcome: 'no longer valid' })).toMatchObject({ status: 'withdrawn', reason: 'no longer valid' });
    expect(st({})).toEqual({ id: 'c1', server: 'beta', session: { sessionId: A, name: 'parser' }, status: 'pending', expiresAt: NOW + R.TTL_MS });
    expect(st({}, NOW + R.TTL_MS + 1)).toMatchObject({ status: 'expired' });
    expect(st({}, NOW + R.TTL_MS + 1, true)).toMatchObject({ status: 'pending' });
    expect(st({ laterUntil: NOW + 5 })).toMatchObject({ status: 'pending', laterUntil: NOW + 5 });
    for (const x of [{}, { decision: 'approve', outcome: 'closed' }, { decision: 'dismiss' }, { decision: 'retire', outcome: 'expired' }]) {
      expect(st(x)).not.toHaveProperty('text');
      expect(JSON.stringify(st(x))).not.toContain('secret words');
    }
  });

  test('#763 one Approve is enough: a session open on any device is never asked by R5, so Approve asks it itself', () => {
    const cfg = CO.closeoutConfig(null);
    const n = { id: A, server: 'alpha', by: 'agent', status: 'idle', openAsks: 0, clients: 1, wait: { on: 'done', what: 'x', at: NOW - 3600_000 }, closeout: null };
    // The fault: ten minutes, or a day, after it finished the supervisor still asks nothing while a viewer (a phone in the background counts)
    // holds the session, so its close-out never got clean and Approve was refused every time.
    const plan = (node) => CO.closeoutPlan({ graph: { nodes: [node], complete: true }, asks: {}, skip: new Set(), now: NOW, cfg });
    expect(plan(n).ask).toHaveLength(0);
    expect(plan({ ...n, clients: 0 }).ask).toHaveLength(1);
    const step = (over, o = {}) => K.closeStep(over === null ? null : { ...n, ...over }, { now: NOW, cfg, ...o });
    expect(step({})).toEqual({ ask: NOW - 3600_000 });
    expect(step({ closeout: { askedAt: NOW - 1000, state: 'clean', left: '', at: NOW - 500 } })).toEqual({ close: NOW - 500 });
    expect(step({ closeout: { askedAt: NOW - 1000, state: null, left: '', at: null } })).toEqual({ why: 'asked' });
    expect(step({ closeout: { askedAt: NOW - cfg.closingMs - 1, state: null, left: '', at: null } })).toEqual({ why: 'no-answer' });
    expect(step({ closeout: { askedAt: NOW - 1000, state: 'blocked', left: 'PR 5 is open', at: NOW - 500 } })).toEqual({ why: 'blocked', left: 'PR 5 is open' });
    expect(step({}, { asks: cfg.maxAsks })).toEqual({ why: 'no-answer' });
    expect(step({ wait: { on: 'self', at: NOW } })).toEqual({ why: 'not-done' });
    expect(step({ openAsks: 1 })).toEqual({ why: 'open-asks' });
    expect(step({ by: 'human' })).toEqual({ ask: NOW - 3600_000 });
    expect(step(null)).toEqual({ why: 'not-in-scan' });
    // #543 - clean, but the shared PR it names is watched by nobody: that is unfinished work, as it is for R5.
    const clean = { closeout: { askedAt: NOW - 1000, state: 'clean', left: '', at: NOW - 500, pr: '#5', owner: B } };
    const watcher = (wait) => ({ graph: { complete: true, nodes: wait ? [{ id: B, wait }] : [] } });
    expect(step(clean, watcher({ on: 'external' }))).toEqual({ close: NOW - 500 });
    expect(step(clean, watcher({ on: 'done' }))).toMatchObject({ why: 'blocked', left: expect.stringContaining('PR #5') });
    expect(step(clean, watcher(null))).toMatchObject({ why: 'blocked' });
    expect(step(clean, { graph: { complete: false, nodes: [] } })).toEqual({ why: 'work-unknown' });
  });

  test('#966 "close anyway" ends it whatever holds it: no reason the gate can give next brings the card back', () => {
    const base = { row: { status: 'idle', clients: 0 }, by: 'human', viewers: 1, favorite: true, work: [], hold: false, handoff: null, typing: false };
    const done = { reported: { wait: { on: 'done' } }, turnAt: 7 };
    // Several at once: the gate names one at a time, which is what brought the card back press after press.
    const held = {
      'a draft, never closed out': { ...base, brief: done, draft: true },
      'all of it at once': { ...base, row: { status: 'working', compacting: true }, brief: { reported: { wait: { on: 'self' }, asks: [{ question: 'q' }] }, turnAt: 7 }, draft: true, children: 2, work: ['a shell'] },
      'work that cannot be read': { ...base, brief: done, work: null },
    };
    for (const [name, x] of Object.entries(held)) {
      expect(CO.closeRefusal({ ...x, owner: { waive: [], turnAt: null } }), name).not.toBeNull();
      expect(CO.closeRefusal({ ...x, owner: { waive: K.ANYWAY, turnAt: 7 } }), name).toBeNull();
    }
    // Not theirs to waive: a service, a restart hold.
    expect(CO.closeRefusal({ ...base, brief: done, service: true, owner: { waive: K.ANYWAY, turnAt: 7 } })).toBe('service');
    expect(CO.closeRefusal({ ...base, brief: done, hold: true, owner: { waive: K.ANYWAY, turnAt: 7 } })).toBe('restart-hold');
  });

  test('#966 a session that reports done and cannot answer the close-out question is closed by the one press', () => {
    const cfg = CO.closeoutConfig({ closingMin: 15 });
    const at = { now: NOW, cfg };
    const k = { at: NOW - 1000, closing: NOW };
    const n = { id: A, composerDraft: null };
    for (const why of ['no-answer', 'menu', 'blocked-prompt', 'no-agent', 'agent-gone', 'capped', 'usage-freeze']) expect(K.unaskedWaive(why, k, n, at), why).toEqual(['not-clean']);
    // Could not be asked so far: waited for first.
    for (const why of ['asked', 'typing', 'not-ready', 'api-error']) {
      expect(K.unaskedWaive(why, k, n, at), why).toBeNull();
      expect(K.unaskedWaive(why, { ...k, closing: NOW - 16 * 60_000 }, n, at), why).toEqual(['not-clean']);
    }
    // Unsent text the card spoke of from the start goes with it; text begun after it was filed was not read about.
    const draft = (since) => ({ ...n, composerDraft: { since, release: 'send' } });
    expect(K.unaskedWaive('draft', k, draft(k.at - 1), at)).toEqual(['not-clean', 'draft']);
    expect(K.unaskedWaive('draft', k, draft(k.at + 1), at)).toBeNull();
    expect(K.unaskedWaive('draft', k, n, at)).toBeNull();
    // Real unfinished work, a question for the owner, and a machine that does not answer: never this way, however long it took.
    const old = { ...k, closing: NOW - 60 * 60_000 };
    for (const why of ['blocked', 'waiting', 'open-asks', 'not-done', 'changed', 'live-work', 'live-child', 'not-idle', 'unreachable', 'restart-hold', undefined]) expect(K.unaskedWaive(why, old, n, at), String(why)).toBeNull();
    expect(K.unaskedWaive('no-answer', k, null, at)).toBeNull();
    // And the card says what goes with it.
    expect(K.doesOf({ ...k, name: 'x', sessionId: A }, { ...draft(1), by: 'human', status: 'idle' })).toContain('The unsent text in its box is not kept.');
    expect(K.doesOf({ ...k, name: 'x', sessionId: A }, { ...n, openAsks: 2, status: 'idle' })).toContain('2 open questions for you');
    expect(K.doesOf({ ...k, name: 'x', sessionId: A }, { ...n, possibleAsk: true, status: 'idle' })).toContain('Its last reply may ask you something');
  });

  test('#763 a close taken back keeps the session open for a day', () => {
    const k = (id, over) => ({ id, cls: 'close-request', sessionId: id, decision: 'dismiss', decidedAt: NOW, ...over });
    const cards = { a: k('a', { closing: NOW - 1 }), b: k('b', { stopped: { why: 'draft' } }), c: k('c'), d: k('d', { closing: 1, decision: 'approve' }), e: k('e', { closing: 1, cls: 'close' }) };
    expect(K.keptOpen(cards, NOW + 1000)).toEqual(['a', 'b']);
    expect(K.keptOpen(cards, NOW + 25 * 3600_000)).toEqual([]);
  });

  test('#763 what clears by itself is waited out, for a while; unfinished work and an unknown reason come back at once, in words', () => {
    const cfg = CO.closeoutConfig({ closingMin: 15 });
    const at = (over) => ({ now: NOW, cfg, ...over });
    for (const why of ['asked', 'not-idle', 'unreachable', 'restart-hold', 'typing']) {
      expect(K.waitsOut(why, {}, at()), why).toBe(true);
      expect(K.waitsOut(why, { closing: NOW - 14 * 60_000 }, at()), why).toBe(true);
      expect(K.waitsOut(why, { closing: NOW - 16 * 60_000 }, at()), why).toBe(false);
    }
    for (const why of ['blocked', 'no-answer', 'draft', 'live-work', 'live-child', 'open-asks', 'not-done', 'waiting', 'viewer', 'boom']) expect(K.waitsOut(why, {}, at()), why).toBe(false);
    for (const why of ['blocked', 'no-answer', 'draft', 'live-work', 'live-child', 'open-asks', 'not-done', 'waiting', 'agent-gone']) {
      expect(K.stoppedText(why), why).toMatch(/^Not closed: /);
      expect(K.NOT_ANYWAY, why).not.toContain(why);
    }
    expect(K.stoppedText('blocked', 'PR 5 is open')).toBe('Not closed: it says something is still open: PR 5 is open');
    expect(K.stoppedText('unreachable')).toBeNull();
  });

  test('#763 the card: approved and closing, then stopped with the choice; the journal alone rebuilds both', () => {
    const card = { id: 'c1c1c1c1', cls: 'close-request', sessionId: A, server: 'beta', name: 'parser', at: NOW, text: 'Close it', askedBy: 'k' };
    const events = [{ event: 'card', card }, { event: 'later', cardId: card.id, until: NOW + 9e6, at: NOW }, { event: 'closing', cardId: card.id, by: 'companion', at: NOW + 1000 }];
    const read = (ev) => C.foldCases(ev).cards[card.id];
    const closing = read(events);
    const far = NOW + 10 * R.TTL_MS;
    expect(R.expired(closing, far)).toBe(false);
    expect(K.statusOf(closing, NOW + 2000)).toMatchObject({ status: 'pending', closing: true, expiresAt: null });
    expect(C.ownerItems({ cards: { [card.id]: closing } }, NOW + 2000)).toEqual([]);
    const v = C.cardView(closing, null);
    expect(v.request).toMatchObject({ state: 'closing', decisions: ['dismiss'], expiresAt: null });
    expect(v).not.toHaveProperty('closingBy');
    const T = NOW + 900_000;
    const stopped = read([...events, { event: 'close-stopped', cardId: card.id, why: 'draft', said: 'Not closed: there is unsent text in its box.', anyway: true, turnAt: 7, at: T }]);
    expect(stopped.stopped).toMatchObject({ why: 'draft', turnAt: 7 });
    // #966 - Close anyway, waited out: the journal keeps that it was "anyway", and the turn at the press.
    const again = [...events, { event: 'close-stopped', cardId: card.id, why: 'draft', said: 'x', anyway: true, turnAt: 7, at: T }, { event: 'closing', cardId: card.id, anyway: true, at: T + 1 }];
    expect(read(again)).toMatchObject({ closingAnyway: true, closingTurn: 7, stopped: null });
    expect(read([...again, { event: 'closing', cardId: card.id, anyway: true, turnAt: 9, at: T + 2 }])).toMatchObject({ closingAnyway: true, closingTurn: 9 });
    expect(closing).toMatchObject({ closingAnyway: false });
    expect(C.cardView(stopped, null)).toMatchObject({ at: T, request: { state: 'stopped', said: 'Not closed: there is unsent text in its box.', anyway: T, decisions: ['approve', 'later', 'dismiss'], expiresAt: T + R.TTL_MS } });
    expect(K.statusOf(stopped, T)).toMatchObject({ status: 'pending', stopped: 'draft', expiresAt: T + R.TTL_MS });
    expect(R.expired(stopped, T + R.TTL_MS - 1)).toBe(false);
    expect(R.expired(stopped, T + R.TTL_MS)).toBe(true);
    expect(C.ownerItems({ cards: { [card.id]: stopped } }, T)).toMatchObject([{ key: `card|${card.id}|${T}`, what: 'Not closed: there is unsent text in its box.', at: T, urgent: true }]);
    expect(C.ownerItems({ cards: { k: { ...stopped, stopped: { ...stopped.stopped, seen: true } } } }, T)[0]).toMatchObject({ told: true });
    // Decided cards take neither.
    expect(read([...events.slice(0, 1), { event: 'decided', cardId: card.id, decision: 'dismiss', at: NOW }, events[2]]).closing).toBeUndefined();
  });

  test('nothingClosedText: the three refusals that mean it never reached the session say "nothing was closed"', () => {
    for (const why of ['unreachable', 'no-such-server', 'no stored token']) {
      const t = K.nothingClosedText(why, 'beta');
      expect(t, why).toMatch(/so nothing was closed\. Try again later\.$/);
      expect(t, why).toContain('beta');
    }
    expect(K.nothingClosedText('not-idle', 'beta')).toBeNull();
    expect(K.nothingClosedText('unreachable')).toContain('Its machine');
  });
});

test.describe.serial('#771 close requests over the route (one isolated authority)', () => {
  test.setTimeout(120000);
  /** @type {any} */ let X;
  const file = (who, session, from, extra = {}) => X.c[who].post('/api/mc/close-request', { data: { session, ...(from ? { from } : {}), ...extra } });
  const status = async (id, who = 'asker') => (await X.c[who].get(`/api/mc/close-request/${id}`)).json();
  const decide = (id, data, who = 'owner') => X.decide(who, id, data);
  /** File a request from the asker bearer; the id of the card. */
  const filed = async (target, from) => {
    const r = await file('asker', target, from || X.from);
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };
  const closeCards = async () => (await X.cards()).filter((k) => k.cls === 'close-request');
  const inSessions = async (id) => (await (await X.c.owner.get('/api/sessions')).json()).some((s) => s.id === id);

  test.beforeAll(async () => {
    X = await bootRig('c771', 18700);
    X.from = await X.open('w771-asker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); });
  // Every case opens its own sessions: closing them after it keeps the fake agents (and the scan) from piling up.
  test.afterEach(async () => { if (X) await X.sweep([X.from]); });

  test('no token: 401 on both routes', async () => {
    const anon = await pwRequest.newContext({ baseURL: X.S.base });
    expect((await anon.post('/api/mc/close-request', { data: { session: A, from: B } })).status()).toBe(401);
    expect((await anon.get('/api/mc/close-request/aaaaaaaa')).status()).toBe(401);
    await anon.dispose();
  });

  test('case 6 over the route: an unknown field, a prefix, itself, and no `from` from a full bearer are all 400', async () => {
    const target = await X.finished('w771-parse');
    const say = async (data) => { const r = await X.c.asker.post('/api/mc/close-request', { data }); return { s: r.status(), j: await r.json() }; };
    const unknown = await say({ session: target, from: X.from, text: 'please' });
    expect(unknown.s).toBe(400);
    expect(unknown.j.error).toContain('unknown field "text"');
    expect((await say({ session: target.slice(0, 8), from: X.from })).s).toBe(400);
    const itself = await say({ session: X.from, from: X.from });
    expect(itself.s).toBe(400);
    expect(itself.j.error).toContain('cannot ask to close itself');
    const noFrom = await say({ session: target });
    expect(noFrom.s).toBe(400);
    expect(noFrom.j.error).toContain('from is required');
    // A full bearer that names no asking session is refused for the other classes too.
    expect((await X.c.asker.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'x' } })).status()).toBe(400);
    expect((await X.c.asker.post('/api/mc/message-request', { data: { session: target, text: 'x' } })).status()).toBe(400);
    expect(await closeCards()).toHaveLength(0);
  });

  test('case 7: a scoped bridge credential files with no asking session; the card names the credential; it cannot decide', async () => {
    const target = await X.finished('w771-bridge');
    const r = await X.c.bridge.post('/api/mc/close-request', { data: { session: target } });
    expect(r.status(), await r.text()).toBe(202);
    const body = await r.json();
    expect(body).toMatchObject({ status: 'pending', session: { sessionId: target } });
    const card = await X.cardOf(body.id);
    expect(card).toMatchObject({ cls: 'close-request', sessionId: target });
    expect(card.why).toBe('Asked by credential "scoped:duet-bridge". Nothing is closed unless you approve.');
    expect(card).not.toHaveProperty('askedBy');
    expect(X.askedBy(body.id)).toBe(R.askerKey('scoped:duet-bridge'));
    // The bridge reads the status; the other bridge token is the same label and so is the same asker.
    expect((await status(body.id, 'bridge')).status).toBe('pending');
    for (const who of ['bridge', 'bridge2', 'read']) {
      const d = await decide(body.id, { decision: 'approve' }, who);
      expect(d.status(), who).toBe(403);
      expect(await d.json(), who).toEqual({ error: 'This token is not granted that request' });
    }
    expect(await inSessions(target)).toBe(true);
    expect((await decide(body.id, { decision: 'dismiss' })).status()).toBe(200);
  });

  test('case 10: a refusal at filing says the gate\'s own words, and makes no card', async () => {
    const [mine, waiting, asking, quiet] = await Promise.all([
      X.open('w771-owner', { person: true }), X.open('w771-waiting'), X.open('w771-asking'), X.open('w771-quiet')]);
    await Promise.all([
      X.turn(waiting, { on: 'self', what: 'a build' }),
      X.turn(asking, DONE, { asks: [{ question: 'Which one?', context: 'c', options: [{ label: 'a', consequence: 'x' }, { label: 'b', consequence: 'y' }], recommended: 0 }] }),
      X.turn(quiet, DONE)]);
    await X.inScan(mine, waiting, asking, quiet);
    await until(async () => (await X.node(waiting))?.wait?.on === 'self', 'the wait in the scan');
    await until(async () => (await X.node(asking))?.openAsks === 1, 'the ask in the scan');
    await until(async () => (await X.node(quiet))?.wait?.on === 'done', 'the done wait in the scan');
    const before = (await closeCards()).length;
    const same = async (id, refused, how) => {
      const r = await file('asker', id, X.from);
      expect(r.status(), `${how}: ${await r.text()}`).toBe(409);
      const j = await r.json();
      expect(j.refused, how).toBe(refused);
      expect(j.error, how).toBe(C.refusalText(refused, 'alpha'));
    };
    await same(mine, 'not-done', 'a session the owner opened, not done either'); // #763 - never `owner`: the owner approves this close
    await same(waiting, 'not-done', 'a session that is not done');
    await same(asking, 'open-asks', 'a session that holds decisions');
    expect((await closeCards()).length).toBe(before);
    // Done, agent-opened, no close-out yet: it files (Approve re-checks it all).
    const r = await file('asker', quiet, X.from);
    expect(r.status(), await r.text()).toBe(202);
    expect((await closeCards()).length).toBe(before + 1);
    await decide((await r.json()).id, { decision: 'dismiss' });
  });

  test('case 9: the family - the asker\'s lead is refused, its own child is not, the dispatcher takes none', async () => {
    const lead = await X.open('w771-lead', { agent: false });
    const kid = await X.open('w771-kid', { agent: false, parentId: lead });
    const grandchild = await X.finished('w771-grandchild', { parentId: kid });
    await X.inScan(lead, kid, grandchild);
    await until(async () => (await X.node(kid))?.parentId === lead, 'the parent link in the scan');
    for (const target of [lead, kid]) {
      const r = await file('asker', target, grandchild);
      expect(r.status(), await r.text()).toBe(409);
      expect((await r.json()).refused).toBe('family');
    }
    // The other way round: the lead asks about a finished child of its child's - allowed.
    const r = await file('asker', grandchild, lead);
    expect(r.status(), await r.text()).toBe(202);
    await decide((await r.json()).id, { decision: 'dismiss' });
    // The dispatcher: a finished session the supervisor's settings name takes no request; unmarked, the same one does.
    const disp = await X.finished('w771-dispatcher');
    await X.inScan(disp);
    await X.markDispatcher(disp);
    try {
      const d = await file('asker', disp, X.from);
      expect(d.status(), await d.text()).toBe(400);
      expect((await d.json()).error).toContain('supervisor');
    } finally { await X.unmarkDispatcher(disp); }
    const again = await file('asker', disp, X.from);
    expect(again.status(), await again.text()).toBe(202);
    await decide((await again.json()).id, { decision: 'dismiss' });
  });

  test('case 11: a second filing for the same target answers with the first card, even with the allowance full', async () => {
    const targets = await Promise.all(Array.from({ length: 6 }, (_, i) => X.finished(`w771-dup${i}`)));
    const first = await filed(targets[0]);
    const again = await file('asker', targets[0], X.from);
    expect(again.status()).toBe(409);
    expect((await again.json()).id).toBe(first);
    const other = await file('bridge', targets[0]);
    expect(other.status(), 'another asker').toBe(409);
    expect((await other.json()).id).toBe(first);
    expect((await closeCards()).filter((k) => !k.decision)).toHaveLength(1);
    for (const t of targets.slice(1, 5)) await filed(t);
    expect((await closeCards()).filter((k) => !k.decision)).toHaveLength(5);
    // The allowance is full: the duplicate is still a duplicate (a retry after a lost answer), a new target is 429.
    const dup = await file('asker', targets[0], X.from);
    expect(dup.status()).toBe(409);
    expect((await dup.json()).id).toBe(first);
    const sixth = await file('asker', targets[5], X.from);
    expect(sixth.status(), await sixth.text()).toBe(429);
    expect((await sixth.json()).error).toContain('close requests already wait');
    for (const k of await closeCards()) if (!k.decision) await decide(k.id, { decision: 'dismiss' });
    // After a decision a new filing is accepted.
    const next = await file('asker', targets[0], X.from);
    expect(next.status(), await next.text()).toBe(202);
    expect((await next.json()).id).not.toBe(first);
    await decide((await next.json()).id, { decision: 'dismiss' });
  });

  test('case 12: an id the scan does not hold is 404', async () => {
    const r = await file('asker', uuid(), X.from);
    expect(r.status()).toBe(404);
    expect((await r.json()).error).toContain('no such session');
    expect((await closeCards()).filter((k) => !k.decision)).toHaveLength(0);
  });

  test('case 14: Approve closes the session; the asker never approves its own request', async () => {
    const target = await X.finished('w771-happy');
    const id = await filed(target);
    const own = await decide(id, { decision: 'approve' }, 'asker');
    expect(own.status()).toBe(403);
    expect(await own.json()).toMatchObject({ closed: false, refused: 'asker' });
    expect(await inSessions(target)).toBe(true);
    expect((await status(id)).status).toBe('pending');
    const ok = await decide(id, { decision: 'approve' });
    expect(ok.status(), await ok.text()).toBe(200);
    expect(await ok.json()).toEqual({ closed: true });
    await until(async () => !(await inSessions(target)), 'the session gone');
    expect(await status(id)).toMatchObject({ status: 'closed', session: { sessionId: target } });
    // Decided: a second Approve is refused, never a second close.
    expect((await decide(id, { decision: 'approve' })).status()).toBe(409);
  });

  test('#763 one Approve closes a session that was never asked to close out, with a viewer on it: asked at once, closed on the clean answer', async () => {
    const target = await X.open('w771-oneshot');
    await X.turn(target, DONE);
    await X.inScan(target);
    const ws = await X.attach(target, false);
    await until(async () => (await X.node(target))?.clients > 0 && (await X.node(target))?.wait?.on === 'done', 'the viewer in the scan');
    const id = await filed(target);
    const r = await decide(id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toMatchObject({ closed: false, closing: true });
    expect(await status(id)).toMatchObject({ status: 'pending', closing: true });
    expect((await X.cardOf(id)).request).toMatchObject({ state: 'closing', decisions: ['dismiss'] });
    const again = await decide(id, { decision: 'approve' });
    expect(again.status()).toBe(200);
    expect((await again.json()).closing).toBe(true);
    // The question reached the session (its own server's record of it), with no second press.
    await until(async () => (await X.node(target))?.closeout?.askedAt > 0, 'the close-out question');
    expect(await inSessions(target)).toBe(true);
    expect(X.closeout(target, 'clean').status).toBe(0);
    await until(async () => (await status(id)).status === 'closed', 'the close', 60000);
    expect(await inSessions(target)).toBe(false);
    ws.close();
  });

  test('#763 a close-out that says something is open comes back once, in its words; keep it, or close anyway', async () => {
    const target = await X.open('w771-blocked');
    await X.turn(target, DONE);
    await X.inScan(target);
    // In the scan is not yet DONE in the scan: a request filed between the two is refused as `not-done`.
    await until(async () => (await X.node(target))?.wait?.on === 'done', 'the finished turn in the scan');
    const id = await filed(target);
    expect(await (await decide(id, { decision: 'approve' })).json()).toMatchObject({ closing: true });
    await until(async () => (await X.node(target))?.closeout?.askedAt > 0, 'the close-out question');
    expect(X.closeout(target, 'blocked', 'PR 5 is open').status).toBe(0);
    const stopped = await until(async () => { const q = (await X.cardOf(id))?.request; return q && q.state === 'stopped' ? q : null; }, 'the card back', 60000);
    expect(stopped.said).toBe('Not closed: it says something is still open: PR 5 is open');
    expect(await inSessions(target)).toBe(true);
    const wrong = await decide(id, { decision: 'approve', anyway: stopped.anyway - 1 });
    expect(wrong.status()).toBe(409);
    expect((await wrong.json()).refused).toBe('changed');
    // The asker never closes anyway.
    expect((await decide(id, { decision: 'approve', anyway: stopped.anyway }, 'asker')).status()).toBe(403);
    expect(await inSessions(target)).toBe(true);
    // #966, the owner's rule: "close anyway" always ends it, over new work given after the card was read too (before, that brought the card back).
    await X.hook(target, { hook_event_name: 'UserPromptSubmit', session_id: uuid(), prompt: 'one more thing' });
    const ok = await decide(id, { decision: 'approve', anyway: stopped.anyway });
    expect(ok.status(), await ok.text()).toBe(200);
    expect(await ok.json()).toEqual({ closed: true });
    await until(async () => !(await inSessions(target)), 'the session gone');
    expect((await status(id)).status).toBe('closed');
  });

  test('case 15: Approve re-checks the session as it is now, and the card stays pending', async () => {
    const [fresh, drafted, parent] = await Promise.all([X.finished('w771-turn'), X.finished('w771-draft'), X.finished('w771-parent')]);
    const refused = async (id, why) => {
      const r = await decide(id, { decision: 'approve' });
      expect(r.status(), `${why}: ${await r.text()}`).toBe(409);
      expect(await r.json(), why).toMatchObject({ closed: false, refused: why });
      expect((await status(id)).status, why).toBe('pending');
    };
    // A new turn after filing: it works again, and its close-out no longer stands.
    const idFresh = await filed(fresh);
    await X.hook(fresh, { hook_event_name: 'UserPromptSubmit', session_id: uuid(), prompt: 'one more thing' });
    await until(async () => (await X.node(fresh))?.closeout?.state !== 'clean', 'the close-out cleared in the scan');
    // #763 - someone gave it new work: that is not waited out, it comes back with the choice.
    await refused(idFresh, 'not-done');
    expect(await inSessions(fresh)).toBe(true);
    await decide(idFresh, { decision: 'dismiss' });
    // Text left in its prompt box.
    const idDraft = await filed(drafted);
    const ws = await X.attach(drafted, false);
    ws.send(JSON.stringify({ type: 'input', data: 'abc' }));
    await sleep(1500);
    const closed = new Promise((res) => ws.once('close', res));
    ws.close();
    await closed;
    await until(async () => (await X.node(drafted))?.composerDraft, 'the draft in the scan');
    await refused(idDraft, 'draft');
    expect((await X.cardOf(idDraft)).request).toMatchObject({ state: 'stopped', said: 'Not closed: there is unsent text in its box.' });
    await decide(idDraft, { decision: 'dismiss' });
    // A live child session.
    const idParent = await filed(parent);
    const child = await X.open('w771-child', { parentId: parent });
    await until(async () => (await X.node(parent))?.children?.includes(child) || (await X.row(child))?.parentId === parent, 'the child');
    const r = await decide(idParent, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(409);
    expect((await r.json()).refused).toBe('live-child');
    expect((await status(idParent)).status).toBe('pending');
    await decide(idParent, { decision: 'dismiss' });
  });

  test('case 15: closed out again after filing - Approve sends the LATEST clean close-out, never the one at filing (D13)', async () => {
    const newer = await X.finished('w771-newer');
    const idNewer = await filed(newer);
    const old = (await X.node(newer)).closeout.at;
    await sleep(20);
    expect(X.closeout(newer, 'clean').status).toBe(0);
    const at = await X.cleanAt(newer, old);
    expect(at).toBeGreaterThan(old);
    const ok = await decide(idNewer, { decision: 'approve' });
    expect(ok.status(), await ok.text()).toBe(200);
    expect(await ok.json()).toEqual({ closed: true });
  });

  test('case 16: gone at Approve - not in the last scan waits; the scans then end the card by themselves', async () => {
    const target = await X.finished('w771-gone');
    const id = await filed(target);
    expect((await X.c.owner.delete(`/api/sessions/${target}`)).ok()).toBe(true);
    await until(async () => !((await X.state()).sessions || []).some((n) => n.id === target), 'the scan to lose it');
    const r = await decide(id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toMatchObject({ closed: false, closing: true });
    // The scans prove it gone: the card leaves with no one pressing anything.
    await until(async () => (await status(id)).status === 'ended', 'the card to end', 60000);
    expect(await status(id)).toMatchObject({ status: 'ended', reason: 'session gone' });
  });

  test('case 20: send and tell are refused, nothing is typed; later puts it off and it still waits', async () => {
    const target = await X.finished('w771-words');
    const id = await filed(target);
    for (const data of [{ decision: 'send', text: 'type this into the session' }, { decision: 'tell', note: 'and this' }]) {
      const r = await decide(id, data);
      expect(r.status(), data.decision).toBe(400);
      expect(await r.json()).toMatchObject({ error: 'a close request is approved, put off or dismissed' });
    }
    const screen = (await (await X.c.owner.get(`/api/sessions/${target}/scrollback`)).json()).data || '';
    expect(screen).not.toContain('type this into the session');
    const later = await decide(id, { decision: 'later', hours: 1 });
    expect(later.status(), await later.text()).toBe(200);
    expect((await status(id)).status).toBe('pending');
    const dup = await file('asker', target, X.from);
    expect(dup.status(), 'a put-off card still counts as waiting').toBe(409);
    await decide(id, { decision: 'dismiss' });
  });

  test('case 24: the status route - unknown 404, another class 404, no text; read tokens cannot reach it', async () => {
    const target = await X.finished('w771-status');
    const id = await filed(target);
    expect((await X.c.asker.get('/api/mc/close-request/00000000')).status()).toBe(404);
    const msg = await X.c.asker.post('/api/mc/message-request', { data: { session: target, text: 'a note', from: X.from } });
    expect(msg.status(), await msg.text()).toBe(202);
    const msgId = (await msg.json()).id;
    expect((await X.c.asker.get(`/api/mc/close-request/${msgId}`)).status()).toBe(404);
    const body = await status(id);
    expect(body).not.toHaveProperty('text');
    expect(body).toMatchObject({ id, status: 'pending', session: { sessionId: target } });
    expect((await X.c.bridge.get(`/api/mc/close-request/${id}`)).status()).toBe(200);
    expect((await X.c.read.get(`/api/mc/close-request/${id}`)).status()).toBe(403);
    expect((await X.c.read.post('/api/mc/close-request', { data: { session: target } })).status()).toBe(403);
    await decide(id, { decision: 'dismiss' });
    await decide(msgId, { decision: 'dismiss' });
  });
});

test.describe.serial('#763 a close request for a session that counts as the owner\'s', () => {
  test.setTimeout(120000);
  /** @type {any} */ let X;
  const decide = (id, data, who = 'owner') => X.decide(who, id, data);
  const status = async (id) => (await (await X.c.asker.get(`/api/mc/close-request/${id}`)).json());
  const filed = async (target) => {
    const r = await X.c.asker.post('/api/mc/close-request', { data: { session: target, from: X.from } });
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };
  const inSessions = async (id) => (await (await X.c.owner.get('/api/sessions')).json()).some((s) => s.id === id);
  test.beforeAll(async () => {
    X = await bootRig('c763own', 18840);
    X.from = await X.open('w763-asker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); });

  test('#763 a session the owner opened within minutes of its start is closed by their one Approve; the supervisor never closes it', async () => {
    // Found live 2026-12-22: Claude's first session from an approved start was opened by the owner at once, so its close request was refused.
    const mine = await X.open('w771-mine', { person: true });
    await X.turn(mine, DONE);
    await until(async () => (await X.node(mine))?.wait?.on === 'done', 'the finished turn in the scan');
    expect((await X.node(mine)).by).toBe('human');
    const id = await filed(mine);
    const card = await X.cardOf(id);
    expect(card.request.note).toContain('It counts as your own session: only you close it.');
    // The supervisor's own close is barred as before.
    const r5 = await X.c.owner.post(`/api/sessions/${mine}/close`, { data: { closeoutAt: Date.now() } });
    expect((await r5.json()).refused).toBe('owner');
    expect((await decide(id, { decision: 'approve' }, 'asker')).status()).toBe(403);
    expect(await inSessions(mine)).toBe(true);
    expect(await (await decide(id, { decision: 'approve' })).json()).toMatchObject({ closing: true });
    await until(async () => (await X.node(mine))?.closeout?.askedAt > 0, 'the close-out question');
    expect(X.closeout(mine, 'clean').status).toBe(0);
    await until(async () => (await status(id)).status === 'closed', 'the close', 60000);
    expect(await inSessions(mine)).toBe(false);
  });
});

// Its own authority: the ones above file as many requests as their hour allows.
test.describe.serial('#966 one press closes; Close anyway always ends it', () => {
  test.setTimeout(120000);
  const FAR = uuid(), LATE = uuid();
  /** @type {any} */ let X; /** @type {any} */ let peer;
  const status = async (id) => (await (await X.c.asker.get(`/api/mc/close-request/${id}`)).json());
  const filed = async (target) => {
    const r = await X.c.asker.post('/api/mc/close-request', { data: { session: target, from: X.from } });
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };
  /** A session that reports done and was never closed out. */
  const done = async (name) => {
    const id = await X.open(name, { person: true });
    await X.turn(id, DONE);
    await until(async () => (await X.node(id))?.wait?.on === 'done', 'the finished turn in the scan');
    return id;
  };
  const typeIn = async (id) => {
    const ws = await X.attach(id, false);
    ws.send(JSON.stringify({ type: 'input', data: 'abc' }));
    await sleep(1500);
    const closed = new Promise((res) => ws.once('close', res));
    ws.close();
    await closed;
    await until(async () => (await X.node(id))?.composerDraft, 'the draft in the scan');
  };
  test.beforeAll(async () => {
    peer = await closePeer([{ id: FAR, name: 'far-held' }, { id: LATE, name: 'far-late', turnAt: 1 }]);
    X = await bootRig('c966', 18880, { peerUrl: peer.url });
    X.from = await X.open('w966-asker', { agent: false });
    await X.inScan(X.from, FAR, LATE);
  });
  test.afterAll(async () => { if (X) await X.stop(); if (peer) await peer.close(); });

  test('Close anyway on a machine under a restart hold: it waits, stays "anyway", and closes over the turn it was on at the press', async () => {
    const id = await filed(FAR);
    peer.mode[FAR] = 'refuse:draft';
    peer.turnAt[FAR] = 1;
    expect((await X.decide('owner', id, { decision: 'approve' })).status()).toBe(409);
    // The hold's own question started another turn before the press; its gate names the hold first.
    peer.mode[FAR] = 'refuse:restart-hold';
    peer.turnAt[FAR] = 2;
    const r = await X.decide('owner', id, { decision: 'approve', anyway: (await X.cardOf(id)).request.anyway });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toMatchObject({ closed: false, closing: true, reason: 'Approved. It closes by itself as soon as its machine can.' });
    peer.mode[FAR] = 'ok';
    await until(async () => (await status(id)).status === 'closed', 'the close at a later scan', 60000);
    expect(peer.bodies[FAR].owner).toEqual({ waive: [...K.ANYWAY], turnAt: 2 });
  });

  test('Close anyway on a machine that says nothing of the turn: a scan older than the card never takes its place', async () => {
    const id = await filed(LATE);
    peer.mode[LATE] = 'refuse:draft';
    peer.turnAt[LATE] = 2;
    expect((await X.decide('owner', id, { decision: 'approve' })).status()).toBe(409);
    peer.mode[LATE] = 'refuse:worker-unavailable';
    delete peer.turnAt[LATE];
    const r = await X.decide('owner', id, { decision: 'approve', anyway: (await X.cardOf(id)).request.anyway });
    expect(await r.json()).toMatchObject({ closed: false, closing: true });
    peer.mode[LATE] = 'ok';
    await until(async () => (await status(id)).status === 'closed', 'the close at a later scan', 60000);
    expect(peer.bodies[LATE].owner.turnAt).toBe(2);
  });

  test('text in its box from before the request: it cannot be asked to close out, and one press closes it', async () => {
    const id = await done('w966-old-text');
    await typeIn(id);
    const card = await filed(id);
    expect((await X.cardOf(card)).does).toContain('The unsent text in its box is not kept.');
    const r = await X.decide('owner', card, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toEqual({ closed: true });
    expect(await status(card)).toMatchObject({ status: 'closed' });
    await until(async () => !(await X.row(id)), 'the session gone');
  });

  test('text begun after it: said once; Close anyway then ends it, over a new turn and a child it never spoke of', async () => {
    const id = await done('w966-new-text');
    const card = await filed(id);
    await typeIn(id);
    const r = await X.decide('owner', card, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(409);
    expect(await r.json()).toMatchObject({ refused: 'draft', reason: 'Not closed: there is unsent text in its box.' });
    // More that holds it, which the card did not say: another reason, and another turn.
    const child = await X.open('w966-child', { agent: false, parentId: id });
    await X.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: uuid(), prompt: 'one more thing' });
    await until(async () => (await X.row(id))?.status === 'working', 'the new turn');
    const again = await X.decide('owner', card, { decision: 'approve', anyway: (await X.cardOf(card)).request.anyway });
    expect(again.status(), await again.text()).toBe(200);
    expect(await again.json()).toEqual({ closed: true });
    await until(async () => !(await X.row(id)), 'the session gone');
    expect(await X.row(child)).toBeTruthy();
  });
});

test.describe.serial('#771 case 25: the supervisor switched off here', () => {
  test.setTimeout(60000);
  /** @type {any} */ let X;
  test.beforeAll(async () => { X = await bootRig('c771off', 18760, { config: { supervisor: { enabled: false } } }); });
  test.afterAll(async () => { if (X) await X.stop(); });

  test('close-request answers exactly what start-request answers', async () => {
    const same = async (a, b) => { const x = await a; const y = await b; expect(x.status()).toBe(y.status()); expect(await x.json()).toEqual(await y.json()); return x.status(); };
    const status = await same(X.c.asker.post('/api/mc/close-request', { data: { session: A, from: B } }), X.c.asker.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'x', from: B } }));
    expect(status).toBe(409);
    const s2 = await same(X.c.asker.get('/api/mc/close-request/aaaaaaaa'), X.c.asker.get('/api/mc/start-request/aaaaaaaa'));
    expect(s2).toBe(409);
    expect((await (await X.c.asker.post('/api/mc/close-request', { data: { session: A, from: B } })).json()).error).toContain('the supervisor is switched off here');
  });
});

/** A second machine (`beta`) holding finished, agent-opened, clean-closed-out sessions, one per test. Its close route answers
 *  as the session's own mode says: ok | refuse:<why> | gone | error500 | cut (the connection dies) | slow (1.5 s, then ok). */
async function closePeer(rows) {
  const T = Date.now() - 60_000;
  const peer = { mode: {}, posts: {}, bodies: {}, turnAt: {}, closeout: {}, T, ids: rows.map((r) => r.id) };
  const srv = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && url === '/api/sessions') {
      if (peer.deaf) return json(500, { error: 'boom' });
      return json(200, rows.map((r) => ({ id: r.id, name: r.name, status: 'idle', agent: 'claude', clients: 0, ...(r.service ? { service: r.service } : {}), spawn: { by: 'agent', ...(r.replaces ? { replaces: r.replaces } : {}) },
        brief: { ...(r.turnAt ? { turnAt: r.turnAt } : {}), wait: { on: 'done', what: 'finished', at: T }, closeout: peer.closeout[r.id] || r.closeout || { askedAt: T - 1000, state: 'clean', left: '', at: T } } })));
    }
    const m = /^\/api\/sessions\/([0-9a-f-]{36})\/close$/.exec(url);
    if (req.method === 'POST' && m) {
      const id = m[1];
      peer.posts[id] = (peer.posts[id] || 0) + 1;
      let raw = '';
      req.on('data', (d) => { raw += d; });
      return void req.on('end', () => {
        try { peer.bodies[id] = JSON.parse(raw); } catch { peer.bodies[id] = null; }
        const mode = peer.mode[id] || 'ok';
        if (mode === 'cut') return void req.socket.destroy();
        if (mode === 'error500') return json(500, { error: 'boom' });
        if (mode === 'gone') return json(404, { error: 'session not found' });
        if (mode.startsWith('refuse:')) return json(409, { closed: false, refused: mode.slice(7), ...(peer.turnAt[id] ? { turnAt: peer.turnAt[id] } : {}) });
        if (mode === 'slow') return void setTimeout(() => json(200, { closed: true }), 1500);
        return json(200, { closed: true });
      });
    }
    json(404, { error: 'not found' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return Object.assign(peer, { url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) });
}

// Its own authority: the one above files as many requests as its hour allows.
test.describe('#763 a hand-off\'s leftover, end to end', () => {
  test.setTimeout(120000);
  /** @type {any} */ let X;
  test.beforeAll(async () => {
    X = await bootRig('c763h', 18860);
    X.from = await X.open('w771-hasker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); });

  test('#763 the leftover of a hand-off: refused while a session is still under it, then one Approve closes it, unasked', async () => {
    const id = await X.open('w771-old');
    const conv = uuid();
    await X.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'work' });
    await X.report(id, { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'a review' } });
    await X.hook(id, { hook_event_name: 'Stop', session_id: conv });
    expect((await X.c.owner.post('/api/claude-status', { data: { session_id: conv, context_window: { context_window_size: 1_000_000, used_percentage: 80 } } })).status()).toBe(200);
    await until(async () => (await X.row(id))?.status === 'idle', 'the old session idle');
    const start = await X.c.owner.post(`/api/sessions/${id}/handoff`, { data: { force: true } });
    expect(start.status(), await start.text()).toBe(200);
    // Opened now: a live child bars the start of a hand-off, and the wrap-up turn may still leave one behind.
    const kid = await X.open('w771-kid', { agent: false, parentId: id });
    fs.writeFileSync(path.join(X.dir, 'handoffs', `handoff-${id}.md`), '# brief\nnext: wait\n');
    const ctx = await pwRequest.newContext({ baseURL: X.S.base });
    const verdict = await ctx.post(`/api/session/${id}/handoff-report`, { data: { canClose: false, why: 'the kid is still mine' }, headers: { 'X-WT-Hook-Token': X.hookToken() } });
    expect(verdict.status(), await verdict.text()).toBe(200);
    await ctx.dispose();
    const succ = await until(async () => (await X.rows()).find((s) => s.name === 'w771-old #1 (2)'), 'the successor');
    X.made.push(succ.id);
    await until(async () => (await X.row(id))?.handoff?.run?.state === 'verifying', 'the successor prompt');
    await X.hook(succ.id, { hook_event_name: 'UserPromptSubmit', session_id: uuid(), prompt: 'go' });
    await until(async () => (await X.node(id))?.handedOff?.to === succ.id, 'the kept hand-off in the scan');
    await X.inScan(kid, succ.id);
    const ask = () => X.c.asker.post('/api/mc/close-request', { data: { session: id, from: X.from } });
    // A message to it can never be typed, whoever approves: refused at once, naming the one that goes on, and no card is made.
    const cards = (await X.cards()).length;
    const msg = await X.c.asker.post('/api/mc/message-request', { data: { session: id, text: 'report done', from: X.from } });
    expect(msg.status(), await msg.text()).toBe(409);
    expect(await msg.json()).toMatchObject({ refused: 'handed-off', successor: succ.id });
    expect((await X.cards()).length).toBe(cards);
    const no = await ask();
    expect(no.status(), await no.text()).toBe(409);
    expect(await no.json()).toMatchObject({ refused: 'live-child' });
    // The successor adopts it: what kept the old session open is over, and nothing had looked again.
    expect((await X.c.owner.patch(`/api/sessions/${kid}/parent`, { data: { parentId: succ.id } })).status()).toBe(200);
    await until(async () => { const n = await X.node(id); return n && !n.children.length; }, 'the kid adopted in the scan');
    const yes = await ask();
    expect(yes.status(), await yes.text()).toBe(202);
    const card = (await yes.json()).id;
    expect((await X.cardOf(card)).does).toContain('because: the kid is still mine');
    expect((await X.decide('asker', card, { decision: 'approve' })).status()).toBe(403);
    expect(await X.row(id), 'nothing closed before the owner').toBeTruthy();
    const r = await X.decide('owner', card, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toEqual({ closed: true });
    await until(async () => !(await X.row(id)), 'the old session gone');
    expect(await X.row(succ.id)).toBeTruthy();
    expect(await X.row(kid)).toBeTruthy();
  });
});

test.describe.serial('#771 a close request for a session on another machine: closed at most once, never claimed', () => {
  test.setTimeout(120000);
  const NAMES = ['ok', 'notidle', 'owner', 'gone', 'error500', 'cut', 'slow', 'view', 'successor', 'unreachable', 'svc', 'svcgate', 'silent', 'spoke', 'deaf'];
  const ID = Object.fromEntries(NAMES.map((n) => [n, uuid()]));
  const OLD = uuid();
  /** @type {any} */ let X; /** @type {any} */ let peer;
  const decide = (id, data, who = 'owner') => X.decide(who, id, data);
  const status = async (id) => (await (await X.c.asker.get(`/api/mc/close-request/${id}`)).json());
  const filed = async (target) => {
    const r = await X.c.asker.post('/api/mc/close-request', { data: { session: target, from: X.from } });
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };
  const cardCount = async () => (await X.cards()).filter((k) => k.cls === 'close-request').length;

  test.beforeAll(async () => {
    peer = await closePeer([...NAMES.map((n) => ({ id: ID[n], name: `far-${n}`, ...(n === 'successor' ? { replaces: [OLD] } : {}), ...(n === 'svc' ? { service: 'duet-bridge' } : {}),
      // Asked to close out three days ago, and never answered.
      ...(['silent', 'spoke', 'deaf'].includes(n) ? { closeout: { askedAt: Date.now() - 3 * 86400_000, state: null, left: '', at: null } } : {}) }))]);
    // ONE scan holds these rows for the whole run (its next is a minute away), so no scan races an Approve.
    X = await bootRig('c771p', 18800, { peerUrl: peer.url, env: { WT_SUPERVISOR_EVERY_MS: '60000' } });
    X.from = await X.open('w771p-asker', { agent: false });
    await X.inScan(X.from, ...Object.values(ID));
  });
  test.afterAll(async () => { if (X) await X.stop(); try { await peer.close(); } catch { /* gone */ } });

  test('the card names the machine, the full id and what happens if it does not answer', async () => {
    const id = await filed(ID.view);
    const view = await X.cardOf(id);
    expect(view.title).toBe('Close it (asked)');
    for (const part of ['beta', ID.view, 'On beta: if it does not answer, nothing is closed.', 'close-out clean']) expect(view.does, part).toContain(part);
    expect(view).not.toHaveProperty('askedBy');
    await decide(id, { decision: 'dismiss' });
    expect(peer.posts[ID.view] || 0).toBe(0);
  });

  test('it closes there with the session\'s own clean close-out `at`, once', async () => {
    const id = await filed(ID.ok);
    const r = await decide(id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toEqual({ closed: true });
    expect(peer.posts[ID.ok]).toBe(1);
    expect(peer.bodies[ID.ok]).toEqual({ closeoutAt: peer.T, owner: { waive: [], turnAt: null } });
    expect(await status(id)).toMatchObject({ status: 'closed', server: 'beta' });
  });

  test('#966 no answer to the close-out question: one press closes it; an answer newer than the scan that says something is open comes back', async () => {
    const silent = await filed(ID.silent);
    const r = await decide(silent, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toEqual({ closed: true });
    expect(peer.bodies[ID.silent]).toEqual({ owner: { waive: ['not-clean'], turnAt: null } });
    // Its answer cannot be read: never taken for "nothing is open". It waits.
    const deaf = await filed(ID.deaf);
    peer.deaf = true;
    const d = await decide(deaf, { decision: 'approve' });
    peer.deaf = false;
    expect(d.status(), await d.text()).toBe(200);
    expect(await d.json()).toMatchObject({ closed: false, closing: true });
    expect(peer.posts[ID.deaf] || 0).toBe(0);
    await decide(deaf, { decision: 'dismiss' });
    const spoke = await filed(ID.spoke);
    peer.closeout[ID.spoke] = { askedAt: Date.now() - 3 * 86400_000, state: 'blocked', left: 'PR 5 is not merged', at: Date.now() };
    const b = await decide(spoke, { decision: 'approve' });
    expect(b.status(), await b.text()).toBe(409);
    expect(await b.json()).toMatchObject({ refused: 'blocked', reason: 'Not closed: it says something is still open: PR 5 is not merged' });
    expect(peer.posts[ID.spoke] || 0).toBe(0);
    await decide(spoke, { decision: 'dismiss' });
  });

  test('case 18: the gate\'s `not-idle` keeps the close approved; `owner` retires it', async () => {
    const idle = await filed(ID.notidle);
    peer.mode[ID.notidle] = 'refuse:not-idle';
    const a = await decide(idle, { decision: 'approve' });
    expect(a.status(), await a.text()).toBe(200);
    expect(await a.json()).toMatchObject({ closed: false, closing: true });
    expect(await status(idle)).toMatchObject({ status: 'pending', closing: true });
    await decide(idle, { decision: 'dismiss' });
    const owner = await filed(ID.owner);
    peer.mode[ID.owner] = 'refuse:owner';
    const b = await decide(owner, { decision: 'approve' });
    expect(b.status(), await b.text()).toBe(409);
    // Only a machine from before 1.200.0 still says it of an approved close: pressing again changes nothing, so the card says to update it and ends.
    expect(await b.json()).toMatchObject({ closed: false, refused: 'owner', retired: true, reason: expect.stringContaining('older version') });
    expect(await status(owner)).toMatchObject({ status: 'withdrawn', reason: 'owner' });
  });

  test('D12 (#770): a service session takes no request, and the gate\'s `service` at Approve retires the card', async () => {
    // The scan node's own `service` field (a peer's row carries it): refused at filing, no card made.
    const before = await cardCount();
    const r = await X.c.asker.post('/api/mc/close-request', { data: { session: ID.svc, from: X.from } });
    expect(r.status(), await r.text()).toBe(400);
    expect(await r.json()).toMatchObject({ refused: 'service' });
    expect(await cardCount()).toBe(before);
    // A session flagged a service AFTER filing: its own server's gate says `service`; that cannot change back.
    const gate = await filed(ID.svcgate);
    peer.mode[ID.svcgate] = 'refuse:service';
    const b = await decide(gate, { decision: 'approve' });
    expect(b.status(), await b.text()).toBe(409);
    expect(await b.json()).toMatchObject({ closed: false, refused: 'service', retired: true });
    expect(await status(gate)).toMatchObject({ status: 'withdrawn', reason: 'no longer valid' });
  });

  test('already gone on its own machine: `ended`, nothing claimed closed, and a second Approve is refused', async () => {
    const id = await filed(ID.gone);
    peer.mode[ID.gone] = 'gone';
    const r = await decide(id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toMatchObject({ closed: false, ended: true });
    expect(await status(id)).toMatchObject({ status: 'ended', reason: 'already gone' });
    expect((await decide(id, { decision: 'approve' })).status()).toBe(409);
  });

  test('a server error there is never "closed": 409, the card waits', async () => {
    const id = await filed(ID.error500);
    peer.mode[ID.error500] = 'error500';
    const r = await decide(id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(409);
    expect((await r.json()).closed).toBe(false);
    expect((await status(id)).status).toBe('pending');
    await decide(id, { decision: 'dismiss' });
  });

  test('case 17: no answer after it was sent is `uncertain`: decided, and never sent twice', async () => {
    const id = await filed(ID.cut);
    peer.mode[ID.cut] = 'cut';
    const r = await decide(id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(409);
    expect(await r.json()).toMatchObject({ closed: false, uncertain: true, refused: 'uncertain' });
    expect((await r.json()).reason).toContain('may have closed');
    expect((await status(id)).status).toBe('uncertain');
    const again = await decide(id, { decision: 'approve' });
    expect(again.status()).toBe(409);
    expect((await again.json()).error).toBe('already approved');
    expect(peer.posts[ID.cut]).toBe(1);
  });

  test('case 19: two Approves at once reach the machine once; the other reads busy', async () => {
    const id = await filed(ID.slow);
    peer.mode[ID.slow] = 'slow';
    const [a, b] = await Promise.all([decide(id, { decision: 'approve' }), decide(id, { decision: 'approve' })]);
    const codes = [a.status(), b.status()].sort();
    expect(codes).toEqual([200, 409]);
    const loser = a.status() === 409 ? a : b;
    expect(await loser.json()).toMatchObject({ closed: false, refused: 'busy' });
    expect(peer.posts[ID.slow]).toBe(1);
    expect((await status(id)).status).toBe('closed');
  });

  test('case 12: an id that was handed off to a successor is 404 naming it; the successor gets no card', async () => {
    const before = await cardCount();
    const r = await X.c.asker.post('/api/mc/close-request', { data: { session: OLD, from: X.from } });
    expect(r.status(), await r.text()).toBe(404);
    expect((await r.json()).error).toContain(ID.successor);
    expect(await cardCount()).toBe(before);
    expect((await X.cards()).some((k) => k.sessionId === ID.successor)).toBe(false);
  });

  test('case 17: its machine unreachable - nothing is claimed closed, the close stays approved', async () => {
    const id = await filed(ID.unreachable);
    await peer.close();
    const r = await decide(id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.json()).toMatchObject({ closed: false, closing: true });
    expect(await status(id)).toMatchObject({ status: 'pending', closing: true });
  });
});
