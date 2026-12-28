// @ts-check
// #868 - quiet hours cover every alert to the owner: the request pushes and notices that never asked, and a one-off mute.
// Pure rules first; then one isolated authority with a captured ntfy, flipped with POST /api/test/quiet.
const { test, expect } = require('@playwright/test');
const Q = require('../lib/quiet-hours');
const np = require('../lib/notify-push');
const N = require('../lib/quiet-notices');
const S = require('../lib/supervisor');
const { sleep, until } = require('./supervisor-rig');
const { bootRig } = require('./mc-request-rig');

const HOUR = 3600e3;
const NOON = Date.UTC(2026, 8, 23, 9); // a Wednesday, 12:00 in Jerusalem

test.describe('#868 quiet hours: the mute and the hold list (pure)', () => {
  test('a mute is quiet with quiet hours off, says `muted`, and ends by itself', () => {
    const cfg = Q.quietConfig({ enabled: false, muteUntil: NOON + HOUR });
    expect(Q.quietAt(NOON, cfg)).toMatchObject({ quiet: true, muted: true, until: NOON + HOUR });
    expect(Q.quietAt(NOON + HOUR, cfg)).toMatchObject({ quiet: false });
    expect(Q.quietAt(NOON, Q.quietConfig({})).muted).toBeUndefined();
  });

  test('muteUntil is shown only while it runs, and refused unless it ends within 25 hours', () => {
    expect(Q.quietView({ muteUntil: NOON + HOUR }, NOON).muteUntil).toBe(NOON + HOUR);
    expect(Q.quietView({ muteUntil: NOON - 1 }, NOON).muteUntil).toBeUndefined();
    for (const bad of [NOON, NOON - HOUR, NOON + 26 * HOUR, String(NOON + HOUR), true, Infinity]) {
      expect(Q.mergeQuiet({}, { muteUntil: bad }, NOON).ok, String(bad)).toBe(false);
    }
    expect(Q.mergeQuiet({ enabled: true }, { muteUntil: NOON + HOUR }, NOON).value).toEqual({ enabled: true, muteUntil: NOON + HOUR });
    expect(Q.mergeQuiet({ muteUntil: NOON + HOUR, holyDays: false }, { muteUntil: null }, NOON).value).toEqual({ holyDays: false });
    // A normal save keeps a mute that runs.
    expect(Q.mergeQuiet({ muteUntil: NOON + HOUR }, { enabled: false }, NOON).value.muteUntil).toBe(NOON + HOUR);
  });

  test('ignoring quiet hours passes quiet hours, never a mute', () => {
    expect(np.alertHeld({ quiet: true }, false)).toBe(true);
    expect(np.alertHeld({ quiet: true }, true)).toBe(false);
    expect(np.alertHeld({ quiet: true, muted: true }, true)).toBe(true);
    expect(np.alertHeld({ quiet: false }, false)).toBe(false);
    expect(np.heldByQuiet('approval', { quiet: true, muted: true, ignore: true })).toBe(true);
    expect(np.heldByQuiet('approval', { quiet: true, muted: true, force: true })).toBe(false);
  });

  test('one entry per key; two requests for one session are two; a list on disk survives only if well formed', () => {
    const a = { key: N.ownerKey({ id: 's1', server: 'alpha', request: { requestId: 'r1' } }), kind: 'owner', n: 1 };
    const b = { key: N.ownerKey({ id: 's1', server: 'alpha', request: { requestId: 'r2' } }), kind: 'owner' };
    const c = { key: N.ownerKey({ id: 's1', server: 'alpha', text: 'lost' }), kind: 'owner' };
    expect(N.hold(N.hold(N.hold([], a), b), c).map((e) => e.key)).toEqual(['req|r1', 'req|r2', 'own|alpha|s1|lost']);
    // Two different losses for one session in one night are both told.
    expect(N.ownerKey({ id: 's1', server: 'alpha', text: 'lost' })).not.toBe(N.ownerKey({ id: 's1', server: 'alpha', text: 'also lost' }));
    expect(N.hold([a, b], { ...a, n: 2 })).toEqual([b, { ...a, n: 2 }]);
    expect(N.ownerKey({ id: null, server: 'alpha', text: 'x' })).not.toBe(N.ownerKey({ id: null, server: 'alpha', text: 'y' }));
    expect(N.parse(JSON.stringify([a, { key: 1 }, null, 'x']))).toEqual([a]);
    expect(N.parse('{ torn')).toEqual([]);
  });

  test('a held request is news only while nobody answered, put off or already said it', () => {
    const news = (card, more = {}) => N.requestStillNews(card, { heldAt: NOON, ...more });
    expect(news({})).toBe(true);
    for (const card of [{ decision: 'gone' }, { closing: {} }, { sending: 1 }, { stopped: { at: NOON } }, { laterUntil: NOON - HOUR }]) {
      expect(news(card), JSON.stringify(card)).toBe(false);
    }
    expect(news({}, { acting: true })).toBe(false);
    expect(news({}, { expired: true })).toBe(false);
    expect(news({}, { step: { lastAt: NOON + 1 } })).toBe(false); // the ladder spoke first
    expect(news({}, { step: { lastAt: NOON - 1 } })).toBe(true);
    expect(news({}, { step: { lastAt: null } })).toBe(true);
  });

  test('release sends what is free and still news, keeps what is held, drops the rest', () => {
    const list = ['send', 'keep', 'drop'].map((k) => ({ key: k, kind: 'owner' }));
    const r = N.release(list, { isHeld: (e) => e.key === 'keep', stillDue: (e) => e.key !== 'drop' });
    expect([r.send.map((e) => e.key), r.keep.map((e) => e.key)]).toEqual([['send'], ['keep']]);
  });

  test('a request its route alerts on never also raises the morning summary', () => {
    const extra = [{ key: 'card|a', id: 's1', server: 'alpha', what: 'Approve?', at: NOON, told: true }];
    const graph = { nodes: [], complete: true };
    const night = S.ownerPlan({ graph, ladder: {}, quiet: true, now: NOON + 60 * 60e3, cfg: { pushAfterMs: 0 }, extra });
    expect(night.ladder['card|a'].held).toBe(false);
    expect(S.ownerPlan({ graph, ladder: night.ladder, quiet: false, now: NOON + 61 * 60e3, cfg: { pushAfterMs: 0 }, extra }).summary).toBeNull();
  });
});

test.describe.serial('#868 request pushes wait for quiet hours (one isolated authority)', () => {
  test.setTimeout(120000);
  /** @type {any} */ let X;
  const sent = [], all = [];
  const drain = async () => {
    const items = (await (await X.c.owner.get('/api/push/ntfy-test-sink')).json()).items;
    all.push(...items);
    sent.push(...items.filter((i) => i.kind === 'owner-wait'));
    return sent;
  };
  const pushesAbout = async (name) => (await drain()).filter((i) => JSON.stringify(i).includes(name)).length;
  const quiet = (on) => X.c.owner.post('/api/test/quiet', { data: { quiet: on } });
  const ask = async (to, text) => {
    const r = await X.c.asker.post('/api/mc/message-request', { data: { session: to, text, from: X.from } });
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };
  const card = async (rid) => (await X.cardOf(rid));

  test.beforeAll(async () => {
    X = await bootRig('c868', 18920, { env: { WT_NTFY_TEST: '1' }, config: { supervisor: { closeout: { askAfterMin: 1440, closeAfterMin: 10000, closingMin: 1440 }, quietHours: { sessionExceptions: true } } } }); // #958: exceptions are opt-in
    X.from = await X.open('w868-asker', { agent: false });
    X.to = await X.open('w868-target', { agent: false });
    await X.inScan(X.from, X.to);
  });
  test.afterAll(async () => { if (X) await X.stop(); });

  test('one answered while it was held is never pushed', async () => {
    const before = await pushesAbout('w868-target');
    await quiet(true);
    const rid = await ask(X.to, 'answered in the night');
    expect((await X.decide('owner', rid, { decision: 'dismiss' })).status()).toBe(200);
    await quiet(false);
    await sleep(2500);
    expect(await pushesAbout('w868-target')).toBe(before);
  });

  test('a session that ignores quiet hours is pushed at night - and held by a mute, until it is lifted', async () => {
    expect((await X.c.owner.patch(`/api/sessions/${X.to}/ignore-quiet-hours`, { data: { ignore: true } })).status()).toBe(200);
    const before = await pushesAbout('w868-target');
    await quiet(true);
    const loud = await ask(X.to, 'let through');
    await until(async () => (await pushesAbout('w868-target')) === before + 1, 'pushed at night');
    await X.decide('owner', loud, { decision: 'dismiss' });
    await quiet(false);
    const muted = await X.c.owner.put('/api/quiet-hours', { data: { muteUntil: Date.now() + HOUR } });
    expect((await muted.json()).muteUntil).toBeGreaterThan(Date.now());
    const rid = await ask(X.to, 'muted');
    expect((await X.row(X.to)).alertsHeld).toBe(true);
    await sleep(2500);
    expect(await pushesAbout('w868-target')).toBe(before + 1);
    expect((await (await X.c.owner.put('/api/quiet-hours', { data: { muteUntil: null } })).json()).muteUntil).toBeUndefined();
    await until(async () => (await pushesAbout('w868-target')) === before + 2, 'sent once unmuted');
    await X.c.owner.patch(`/api/sessions/${X.to}/ignore-quiet-hours`, { data: { ignore: false } });
    await X.decide('owner', rid, { decision: 'dismiss' });
  });

  test('a status push of a session that ignores quiet hours waits for a mute too', async () => {
    const id = await X.open('w868-muted-approval');
    expect((await X.c.owner.patch(`/api/sessions/${id}/ignore-quiet-hours`, { data: { ignore: true } })).status()).toBe(200);
    const approvals = async () => { await drain(); return all.filter((i) => i.kind === 'approval' && JSON.stringify(i).includes('w868-muted-approval')).length; };
    expect((await X.c.owner.put('/api/quiet-hours', { data: { muteUntil: Date.now() + HOUR } })).status()).toBe(200);
    await X.hook(id, { hook_event_name: 'UserPromptSubmit', session_id: 'c868-approval', prompt: 'work' });
    await X.hook(id, { hook_event_name: 'Notification', session_id: 'c868-approval', message: 'Claude needs your permission to run a command' });
    await until(async () => (await X.row(id)).status === 'waiting', 'the approval wait');
    await sleep(2500);
    expect(await approvals()).toBe(0);
    expect((await X.c.owner.put('/api/quiet-hours', { data: { muteUntil: null } })).status()).toBe(200);
    await until(async () => (await approvals()) === 1, 'sent once unmuted');
  });

  test('held while quiet - card and row say so - and sent once when quiet ends, even across a restart', async () => {
    const before = await pushesAbout('w868-target');
    await quiet(true);
    const rid = await ask(X.to, 'first, at night');
    expect((await card(rid)).request.quietHeld).toBe(true);
    expect((await X.row(X.to)).alertsHeld).toBe(true);
    await sleep(2500);
    expect(await pushesAbout('w868-target')).toBe(before);
    await X.restart(); // the forced answer resets to the rig's "not quiet"
    await until(async () => (await pushesAbout('w868-target')) === before + 1, 'the held request pushed');
    await sleep(2500);
    expect(await pushesAbout('w868-target')).toBe(before + 1);
    expect((await card(rid)).request.quietHeld).toBeUndefined();
  });
});

// #868 - the gate for the next sender: every place server.js publishes to the owner is one that asks the quiet rule.
test('#868 only the senders that ask the quiet rule publish to the owner', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8').split('\n');
  const callers = {};
  let fn = '';
  for (const line of src) {
    const m = /^(?:async )?function (\w+)/.exec(line);
    if (m) fn = m[1];
    if (/^\s*\/\//.test(line) || /^(?:async )?function (deliverPush|postNtfy)\b/.test(line)) continue;
    for (const call of line.match(/\b(deliverPush|postNtfy)\(/g) || []) (callers[call.slice(0, -1)] = callers[call.slice(0, -1)] || new Set()).add(fn);
  }
  // pushNotify and ownerSend are behind their own gates; the rest skip the run while quiet, or are the hold's release.
  expect([...callers.deliverPush].sort()).toEqual(['flushSessionPushes', 'ownerSend', 'pushNotify', 'scopedTokenNotices', 'reloginNotify'].sort());
  expect([...callers.postNtfy].sort()).toEqual(['alertHere', 'deliverPush', 'flushQuietNotices', 'ownerNtfy', 'reloginDailyCheck'].sort());
});
