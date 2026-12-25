// @ts-check
// #829 - a request waiting for the owner must POP UP in the companion. What the server owes it: the card says who asks,
// for what machine and until when; the phone alert names the request (its own slot, not the session's, never outliving
// it, content-free, `kind` unchanged so an older app still shows it); reminders are the same alert; a decision, a
// Later or an expiry takes it back; and Later returns BEFORE the request expires.
const { test, expect } = require('@playwright/test');
const R = require('../lib/mc-start-request');
const C = require('../lib/supervisor-cases');
const S = require('../lib/supervisor');
const fcm = require('../lib/fcm');
const { sleep, until } = require('./supervisor-rig');
const { bootRig, DONE } = require('./mc-request-rig');

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const card = (cls, extra = {}) => ({ id: 'ab12cd34', cls, sessionId: 's-target', server: 'alpha', name: 'the target', text: 't',
  why: 'w', at: NOW, askedBy: 'h', asker: { name: 'Duet bridge', duet: true }, ...extra });
const RESERVED = /^(from$|notification$|message_type$|google|gcm)/;

test.describe('#829 request pop-up: pure rules', () => {
  test('Later on a request returns before it expires, and is refused when there is no time left', () => {
    const at = (m) => R.laterUntil(card('message'), NOW + m * MIN);
    expect(at(0)).toBe(NOW + 15 * MIN);
    expect(at(50)).toBe(NOW + 55 * MIN);
    expect(at(54.5)).toBeNull();
    expect(at(70)).toBeNull();
  });

  test('a request card carries what the pop-up shows and offers, and no other card does', () => {
    for (const cls of Object.keys(R.REQUEST_CLASSES)) {
      const v = C.cardView(card(cls, cls === 'start' ? { start: { server: 'beta' } } : { ado: {} }), null);
      expect(v.request, cls).toMatchObject({ ask: R.REQUEST_CLASSES[cls].ask, expiresAt: NOW + R.TTL_MS, later: 15, decisions: R.REQUEST_CLASSES[cls].decisions });
      expect(v.askedBy, cls).toBeUndefined();
    }
    for (const cls of ['wake', 'close', 'spawn']) expect(C.cardView(card(cls), null).request, cls).toBeNull();
  });

  test('a reminder of a request is the request alert again, not a plain "waits on you"', () => {
    const state = { cases: {}, cards: { a: card('message'), b: card('wake', { id: 'ffff0000' }) } };
    const items = C.ownerItems(state, NOW + MIN);
    expect(items.find((x) => x.key === 'card|ab12cd34').request).toEqual(R.pushData(card('message')));
    expect(items.find((x) => x.key === 'card|ffff0000').request).toBeUndefined();
    const graph = { nodes: [], complete: true };
    const plan = (ladder, at) => S.ownerPlan({ graph, ladder, quiet: false, now: at, cfg: {}, extra: items });
    // Its route alerted when it was filed, so the ladder says it again only once it has stood (#830).
    const first = plan({}, NOW + MIN);
    expect(first.pushes.map((p) => p.key)).toEqual(['card|ffff0000']);
    const later = plan(first.ladder, NOW + 12 * MIN);
    expect(later.pushes.find((p) => p.key === 'card|ab12cd34').request).toEqual(R.pushData(card('message')));
  });

  test('back from Later is pushed at once through a kept ladder entry and past the gap; in quiet hours only if its session ignores them', () => {
    const back = card('message', { laterUntil: NOW + 15 * MIN });
    const items = C.ownerItems({ cases: {}, cards: { a: back } }, NOW + 16 * MIN);
    // The entry a partial scan kept while it was put off, pushed long ago.
    const ladder = { 'card|ab12cd34': { firstAt: NOW, lastAt: NOW + 10 * MIN, n: 1, held: false, id: 's-target', server: 'alpha', told: true, own: true } };
    const ignoring = [{ id: 's-target', server: 'alpha', ignoreQuietHours: true }];
    // #868 - quiet hours hold it, unless its session ignores them; a mute holds that one too.
    const night = S.ownerPlan({ graph: { nodes: [], complete: false }, ladder, quiet: true, now: NOW + 16 * MIN, cfg: {}, extra: items });
    expect(night.pushes).toEqual([]);
    expect(night.ladder['card|ab12cd34'].held).toBe(true);
    expect(S.ownerPlan({ graph: { nodes: ignoring, complete: false }, ladder, quiet: true, muted: true, now: NOW + 16 * MIN, cfg: {}, extra: items }).pushes).toEqual([]);
    for (const [quiet, nodes] of [[false, []], [true, ignoring]]) {
      const plan = (l, at) => S.ownerPlan({ graph: { nodes, complete: false }, ladder: l, quiet, now: at, cfg: {}, extra: items, lastPushAt: at - MIN });
      const first = plan(ladder, NOW + 16 * MIN);
      expect(first.pushes.map((p) => p.key), `quiet ${quiet}`).toEqual(['card|ab12cd34']);
      // Once: the next scan does not say it again.
      expect(plan(first.ladder, NOW + 17 * MIN).pushes, `quiet ${quiet}`).toEqual([]);
      // Nor after a restart, which seeds the ladder from the log: when and how often, no `again`.
      const seeded = { 'card|ab12cd34': { firstAt: NOW + 16 * MIN, lastAt: NOW + 16 * MIN, n: 1, held: false } };
      expect(plan(seeded, NOW + 18 * MIN).pushes, `quiet ${quiet}`).toEqual([]);
    }
  });

  test('a close under way is silent and cannot be put off; one that stopped is a request again, alerted and clocked from then', () => {
    const closing = card('close-request', { closing: NOW + MIN });
    expect(C.ownerItems({ cases: {}, cards: { a: closing } }, NOW + 2 * MIN)).toEqual([]);
    expect(R.laterUntil(closing, NOW + 2 * MIN)).toBeNull();
    const stopped = card('close-request', { stopped: { at: NOW + 70 * MIN, said: 'Not closed: it says something is still open: a test', why: 'blocked', anyway: true, seen: false, waive: [] } });
    const items = C.ownerItems({ cases: {}, cards: { a: stopped } }, NOW + 71 * MIN);
    expect(items[0].request).toEqual(R.pushData(stopped));
    expect(items[0].request.expiresAt).toBe(NOW + 70 * MIN + R.TTL_MS);
    expect(items[0]).toMatchObject({ urgent: true });
    // Under the owner's own press it is not said again at once, until a Later brings it back.
    const seen = { ...stopped, stopped: { ...stopped.stopped, seen: true } };
    expect(C.ownerItems({ cases: {}, cards: { a: seen } }, NOW + 71 * MIN)[0]).toMatchObject({ told: true });
    const back = { ...seen, laterUntil: NOW + 86 * MIN };
    expect(C.ownerItems({ cases: {}, cards: { a: back } }, NOW + 80 * MIN)).toEqual([]);
    expect(C.ownerItems({ cases: {}, cards: { a: back } }, NOW + 87 * MIN)[0]).toMatchObject({ urgent: true, again: NOW + 86 * MIN });
  });

  test('a pending request does not hold its session\'s own notification: it has another slot', () => {
    const items = C.ownerItems({ cases: {}, cards: { a: card('message') } }, NOW + MIN);
    const ladder = { 's-target|1': { firstAt: NOW - 30 * MIN, lastAt: NOW - 20 * MIN, n: 1, held: false, id: 's-target', server: 'alpha' } };
    const plan = S.ownerPlan({ graph: { nodes: [], complete: true }, ladder, quiet: false, now: NOW + MIN, cfg: {}, extra: items });
    expect(plan.ended).toEqual([{ id: 's-target', server: 'alpha' }]);
  });

  test('the alert: strings only, no reserved key, its own slot, never longer-lived than the request', () => {
    for (const cls of Object.keys(R.REQUEST_CLASSES)) {
      const m = fcm.buildFcmMessage('owner-wait', { serverName: 'alpha', sessionId: cls === 'ado-change' ? null : 's-target', ts: NOW + 40 * MIN,
        deepLink: '', token: 't', ...R.pushData(card(cls)) }).message;
      expect(m.data).toMatchObject({ kind: 'owner-wait', requestId: 'ab12cd34', ask: R.REQUEST_CLASSES[cls].ask });
      for (const [k, v] of Object.entries(m.data)) {
        expect(typeof v, k).toBe('string');
        expect(k).not.toMatch(RESERVED);
      }
      expect(JSON.stringify(m.data)).not.toContain('Duet bridge');
      expect(m.android.collapse_key).toBe('request-ab12cd34');
      expect(m.android.ttl).toBe(`${(R.TTL_MS - 40 * MIN) / 1000}s`);
    }
    const clear = fcm.buildFcmMessage('clear', { serverName: 'alpha', sessionId: '', ts: NOW, token: 't', clears: 'owner-wait', requestId: 'ab12cd34' }).message;
    expect(clear.data).toMatchObject({ kind: 'clear', requestId: 'ab12cd34', sessionId: '' });
    expect(clear.android.collapse_key).toBe('request-ab12cd34');
    // A push that is no request is byte for byte what it was.
    const plain = fcm.buildFcmMessage('owner-wait', { serverName: 'alpha', sessionId: 's1', ts: NOW, deepLink: '', token: 't' }).message;
    expect(Object.keys(plain.data)).toEqual(['kind', 'serverName', 'sessionId', 'ts', 'deepLink']);
    expect(plain.android).toEqual({ priority: 'high', collapse_key: 'session-s1', ttl: '86400s' });
  });
});

test.describe.serial('#829 request pop-up: a real authority', () => {
  /** @type {any} */
  let X;
  let from;
  let to;
  const seen = [];
  const drain = async () => {
    seen.push(...(await (await X.c.owner.get('/api/push/test-sink')).json()).items);
    return seen;
  };
  const about = (id, kind) => seen.filter((m) => m.data.requestId === id && m.data.kind === kind);

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    X = await bootRig('popup', 18400, { env: { WT_FCM_TEST: '1', WT_PUSH_PROVIDER: 'fcm' } });
    expect((await X.c.owner.post('/api/push/devices', { data: { fcmToken: 'popup-device' } })).status()).toBe(200);
    from = await X.open('w829-asker');
    to = await X.open('w829-target');
    await until(async () => (await X.node(from)) && (await X.node(to)), 'both sessions scanned');
  });
  test.afterAll(async () => { if (X) await X.stop(); });

  const file = async (text) => {
    const r = await X.c.asker.post('/api/mc/message-request', { data: { session: to, text, from } });
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };

  test('filing alerts with the request, reminders repeat it, and a decision takes it back', async () => {
    test.setTimeout(120_000);
    await drain();
    seen.length = 0;
    const id = await file('run the tests again');
    const k = await X.cardOf(id);
    expect(k.request).toMatchObject({ ask: 'message', expiresAt: k.at + R.TTL_MS, decisions: R.REQUEST_CLASSES.message.decisions });
    expect(k.asker).toEqual({ name: 'w829-asker', duet: false });
    await until(async () => { await drain(); return about(id, 'owner-wait').length > 0; }, 'the alert');
    await sleep(2500);
    await drain();
    const alerts = seen.filter((m) => m.data.kind === 'owner-wait' && m.data.sessionId === to);
    expect(alerts.length).toBeGreaterThan(0);
    for (const m of alerts) expect(m.data).toMatchObject({ requestId: id, ask: 'message' });
    const later = await X.decide('owner', id, { decision: 'later' });
    expect(later.status(), await later.text()).toBe(200);
    expect((await later.json()).laterUntil).toBeLessThanOrEqual(k.request.expiresAt - 5 * MIN);
    await until(async () => { await drain(); return about(id, 'clear').length > 0; }, 'the alert is taken back on Later');
    seen.length = 0;
    expect((await X.decide('owner', id, { decision: 'dismiss' })).status()).toBe(200);
    await until(async () => { await drain(); return about(id, 'clear').length > 0; }, 'the alert is taken back on Dismiss');
  });

  test('an approved close that is under way takes the alert back: there is nothing left to decide', async () => {
    test.setTimeout(120_000);
    await X.turn(to, DONE);
    await X.inScan(to);
    await until(async () => (await X.node(to))?.wait?.on === 'done', 'the finished turn in the scan');
    const r = await X.c.asker.post('/api/mc/close-request', { data: { session: to, from } });
    expect(r.status(), await r.text()).toBe(202);
    const id = (await r.json()).id;
    await until(async () => { await drain(); return about(id, 'owner-wait').length > 0; }, 'the alert');
    seen.length = 0;
    const d = await X.decide('owner', id, { decision: 'approve' });
    expect(await d.json()).toMatchObject({ closed: false, closing: true });
    await until(async () => { await drain(); return about(id, 'clear').length > 0; }, 'the alert is taken back while it closes');
  });
});
