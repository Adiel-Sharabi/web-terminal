// #608 - which companion screen is used, which surface answered a wait. The record shapes and
// rules are lib/usage-log.js; the server writes logs/ui-events.jsonl (WT_UI_EVENTS_FILE here).
// Pure rules first (names only, never text), then the routes end to end on the test server.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const WebSocket = require('ws');
const path = require('path');
const crypto = require('crypto');
const { BASE, authCtx, readHookToken } = require('./test-helpers');
const usageLog = require('../lib/usage-log');

const FILE = process.env.WT_UI_EVENTS_FILE;
const linesOf = () => (fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
// One answer writes two records (`answer`, `wait:answered`) with two asynchronous appends, so their
// order in the file is not promised (the report keys a wait by id, phase and start): sort first.
const T = Date.parse('2026-12-07T10:00:00Z');
const SECRET = 'D:\\private\\secret.txt please answer: yes do it';

test.describe('#608 the X-WT-UI header', () => {
  test('names pass, anything else is dropped to null, never cut down', () => {
    expect(usageLog.uiContextOf('screen=mc-now&card=ask&kind=phone&platform=android&app=1.121.0')).toEqual({
      screen: 'mc-now', card: 'ask', route: null, device: { kind: 'phone', platform: 'android', app: '1.121.0' } });
    const bad = usageLog.uiContextOf(`screen=${encodeURIComponent(SECRET)}&card=Ask%20Me&kind=fridge&platform=amiga&app=v1&route=rm-rf`);
    expect(bad).toEqual({ screen: null, card: null, route: null, device: null });
    // A long slug is refused whole, not truncated into a different name.
    expect(usageLog.uiContextOf(`screen=${'a'.repeat(41)}`).screen).toBe(null);
    for (const v of [undefined, null, '', ['screen=mc-now'], 'x'.repeat(600)]) {
      expect(usageLog.uiContextOf(v)).toEqual({ screen: null, card: null, route: null, device: null });
    }
  });

  test('a forward carries only what passed, with the forwarding route', () => {
    const ctx = usageLog.uiContextOf('screen=questions&card=decision&kind=desktop&platform=windows&app=1.121.0');
    const h = usageLog.uiHeaderOf(ctx, 'card');
    expect(usageLog.uiContextOf(h)).toEqual({ ...ctx, route: 'card' });
    expect(usageLog.uiHeaderOf({ screen: SECRET, device: { kind: 'phone', app: SECRET } }, 'done')).toBe('route=done&kind=phone');
  });
});

test.describe('#608 the companion batch', () => {
  test('screen visits and notification opens become records; a bad entry is dropped, the rest kept', () => {
    const out = usageLog.uiBatchRecords({
      device: { kind: 'phone', platform: 'android', app: '1.121.0', name: SECRET },
      events: [
        { type: 'screen', screen: 'journal', at: T - 60e3, ms: 42000, text: SECRET },
        { type: 'push-open', kind: 'owner-wait', via: 'push', at: T - 1000 },
        { type: 'screen', screen: SECRET, at: T, ms: 10 },
        { type: 'screen', screen: 'journal', at: T, ms: -1 },
        { type: 'screen', screen: 'journal', at: T - 9 * 86400e3, ms: 10 },
        { type: 'prompt', text: SECRET, at: T },
        null,
      ],
    }, { src: '203.0.113.7', server: 'Home', now: T });
    expect(out.dropped).toBe(5);
    expect(out.records).toEqual([
      { t: new Date(T - 60e3).toISOString(), device: { kind: 'phone', platform: 'android', app: '1.121.0' }, src: '203.0.113.7', server: 'Home', event: 'screen', screen: 'journal', ms: 42000 },
      { t: new Date(T - 1000).toISOString(), device: { kind: 'phone', platform: 'android', app: '1.121.0' }, src: '203.0.113.7', server: 'Home', event: 'push-open', kind: 'owner-wait', via: 'push' },
    ]);
  });

  test('refuses a body that is not a batch, and an over-long one', () => {
    expect(usageLog.uiBatchRecords(null, { now: T }).error).toBeTruthy();
    expect(usageLog.uiBatchRecords({ events: 'x' }, { now: T }).error).toBeTruthy();
    const many = Array.from({ length: usageLog.UI_BATCH_MAX + 1 }, () => ({ type: 'screen', screen: 'journal', at: T, ms: 1 }));
    expect(usageLog.uiBatchRecords({ events: many }, { now: T }).error).toMatch(/at most/);
  });
});

test.describe('#608 the `you` wait', () => {
  const who = { id: 's1', server: 'Home' };
  const ans = (route, screen) => usageLog.answerRecord({ id: 's1', route, ctx: usageLog.uiContextOf(screen ? `screen=${screen}&kind=phone` : ''), src: '1.2.3.4', server: 'Home' }, T + 5000);

  test('start, a re-report of the same wait, one answer, then the next wait is a new one', () => {
    let r = usageLog.waitStep(null, { on: 'you', at: T }, who, T);
    expect(r.record).toEqual({ t: new Date(T).toISOString(), event: 'wait', phase: 'start', id: 's1', server: 'Home' });
    // The agent re-reports the wait (a fresh `at`) before anyone answered: the same wait.
    r = usageLog.waitStep(r.state, { on: 'you', at: T + 1000 }, who, T + 1000);
    expect(r.record).toBe(null);
    let a = usageLog.answerStep(r.state, ans('question', 'questions'), T + 5000);
    expect(a.record).toMatchObject({ event: 'wait', phase: 'answered', id: 's1', ms: 5000, route: 'question', screen: 'questions', device: { kind: 'phone' } });
    // A second answer to the same wait is not a second wait-to-answer.
    expect(usageLog.answerStep(a.state, ans('typed'), T + 6000).record).toBe(null);
    // The agent asks again after the answer: a new wait.
    r = usageLog.waitStep(a.state, { on: 'you', at: T + 9000 }, who, T + 9000);
    expect(r.record).toMatchObject({ phase: 'start', t: new Date(T + 9000).toISOString() });
    a = usageLog.answerStep(r.state, ans('done', 'mc-now'), T + 12000);
    expect(a.record).toMatchObject({ phase: 'answered', ms: 3000, route: 'done', screen: 'mc-now' });
    // It went away after the answer: nothing more to say.
    expect(usageLog.waitStep(a.state, { on: 'self', at: T + 13000 }, who, T + 13000)).toEqual({ state: null, record: null });
  });

  test('a wait that goes away with no answer seen logs `ended` with its length; no wait logs nothing', () => {
    const s = usageLog.waitStep(null, { on: 'you', at: T }, who, T).state;
    expect(usageLog.waitStep(s, null, who, T + 60e3).record).toEqual({ t: new Date(T + 60e3).toISOString(), event: 'wait', phase: 'ended', id: 's1', ms: 60e3, server: 'Home' });
    expect(usageLog.waitStep(null, { on: 'self', at: T }, who, T)).toEqual({ state: null, record: null });
    expect(usageLog.answerStep(null, ans('typed'), T)).toEqual({ state: null, record: null });
  });

  test('a forwarded route wins over the route that received it; an unknown route is null', () => {
    expect(usageLog.answerRecord({ id: 's', route: 'prompt', ctx: { route: 'done' } }, T).route).toBe('done');
    expect(usageLog.answerRecord({ id: 's', route: 'prompt', ctx: null }, T).route).toBe('prompt');
    expect(usageLog.answerRecord({ id: 's', route: SECRET, ctx: null }, T).route).toBe(null);
  });

  test('no record ever holds text: every builder fed hostile values', () => {
    const ctx = usageLog.uiContextOf(`screen=${encodeURIComponent(SECRET)}&card=${encodeURIComponent(SECRET)}&app=${encodeURIComponent(SECRET)}`);
    const recs = [
      usageLog.answerRecord({ id: 's', route: SECRET, ctx, src: null, server: 'Home' }, T),
      usageLog.pushRecord({ id: 's', kind: SECRET, via: [SECRET, 'fcm'], server: 'Home' }, T),
      ...usageLog.uiBatchRecords({ device: { kind: SECRET, app: SECRET }, events: [{ type: 'push-open', kind: SECRET, via: SECRET, at: T }] }, { now: T }).records,
    ];
    const all = JSON.stringify(recs);
    for (const part of ['secret', 'please', 'Users', 'answer: yes']) expect(all).not.toContain(part);
  });
});

test.describe('#608 routes', () => {
  test('POST /api/usage/ui-events writes the batch as records and needs auth', async () => {
    const anon = await pwRequest.newContext({ baseURL: BASE });
    const refused = await anon.post('/api/usage/ui-events', { data: { events: [] }, maxRedirects: 0 });
    expect([302, 401]).toContain(refused.status());
    const ctx = await authCtx();
    const now = Date.now();
    const r = await ctx.post('/api/usage/ui-events', { data: {
      device: { kind: 'tablet', platform: 'android', app: '1.121.0' },
      events: [{ type: 'screen', screen: 'supervisor', at: now - 5000, ms: 4321 }, { type: 'screen', screen: SECRET, at: now, ms: 1 }],
    } });
    expect(r.status()).toBe(200);
    expect(await r.json()).toEqual({ ok: true, written: 1, dropped: 1 });
    const bad = await ctx.post('/api/usage/ui-events', { data: { events: 'nope' } });
    expect(bad.status()).toBe(400);
    await expect.poll(() => linesOf().some((l) => l.event === 'screen' && l.screen === 'supervisor' && l.ms === 4321 && l.device.kind === 'tablet')).toBe(true);
    expect(fs.readFileSync(FILE, 'utf8')).not.toContain('secret');
  });

  test('a `you` wait, answered from the companion: start, the answer with its screen and device, wait-to-answer', async () => {
    test.setTimeout(60000);
    const ctx = await authCtx();
    const created = await ctx.post('/api/sessions', { data: { name: `ui-events-${Date.now()}`, autoCommand: '' } });
    expect(created.ok()).toBeTruthy();
    const { id } = await created.json();
    const report = (wait) => ctx.post(`/api/session/${id}/report`, {
      data: { items: [], headline: 'ui events', wait }, headers: { 'X-WT-Hook-Token': readHookToken() } });
    try {
      expect((await report({ on: 'you', what: 'a choice' })).status()).toBe(200);
      await expect.poll(() => linesOf().some((l) => l.event === 'wait' && l.phase === 'start' && l.id === id)).toBe(true);
      const r = await ctx.post(`/api/sessions/${id}/answer`, {
        data: { frames: [{ keys: 'echo ui-608' }] },
        headers: { 'X-WT-UI': 'screen=questions&card=ask&kind=desktop&platform=windows&app=1.121.0' } });
      expect(r.status()).toBe(202);
      await expect.poll(() => linesOf().filter((l) => l.id === id).map((l) => `${l.event}:${l.phase || l.route}`).sort()).toEqual(['answer:question', 'wait:answered', 'wait:start']);
      const answered = linesOf().find((l) => l.id === id && l.phase === 'answered');
      expect(answered).toMatchObject({ route: 'question', screen: 'questions', card: 'ask', device: { kind: 'desktop', platform: 'windows', app: '1.121.0' } });
      expect(answered.ms).toBeGreaterThanOrEqual(0);
      // The agent moves on: answered already, so nothing more is logged for that wait.
      expect((await report({ on: 'self', what: 'working' })).status()).toBe(200);
      // A new `you` wait that goes away unanswered logs `ended`.
      expect((await report({ on: 'you', what: 'again' })).status()).toBe(200);
      expect((await report({ on: 'done', what: 'nothing' })).status()).toBe(200);
      await expect.poll(() => linesOf().filter((l) => l.id === id && l.event === 'wait').map((l) => l.phase)).toEqual(['start', 'answered', 'start', 'ended']);
    } finally {
      await ctx.delete(`/api/sessions/${id}`);
    }
  });

  // A card's reply (Mission Control, Questions, the board) goes over a short-lived /ws/:id socket,
  // not a route: the socket says which card in `?ui=`, or an ask's answer is never counted.
  test('a reply sent from a card over its socket is logged with its surface; plain typing only when it answers a wait', async () => {
    test.setTimeout(60000);
    const ctx = await authCtx();
    const { id } = await (await ctx.post('/api/sessions', { data: { name: `ui-card-${Date.now()}`, autoCommand: '' } })).json();
    const cookie = (await ctx.storageState()).cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    // one socket, one submitted line; resolves once the shell echoed it, so the server has taken it
    const submit = (marker, ui) => new Promise((resolve, reject) => {
      const q = ui ? `?ui=${encodeURIComponent(ui)}` : '';
      const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws/${id}${q}`, { headers: { Cookie: cookie } });
      let seen = '';
      const timer = setTimeout(() => { ws.close(); reject(new Error(`no echo of ${marker}`)); }, 20000);
      ws.on('open', () => { ws.send(JSON.stringify({ mode: 'active', browserId: marker })); ws.send(`echo ${marker}\r`); });
      ws.on('message', (d) => { seen += d.toString('utf8'); if (seen.includes(marker)) { clearTimeout(timer); ws.close(); resolve(); } });
      ws.on('error', reject);
    });
    const mine = () => linesOf().filter((l) => l.id === id);
    try {
      await submit('plain608', null);
      await submit('card608', 'screen=mc-home&card=ask&kind=phone&platform=android&app=1.121.0');
      await expect.poll(() => mine().map((l) => `${l.event}:${l.route}:${l.screen}:${l.card}`)).toEqual(['answer:card:mc-home:ask']);
      expect(mine()[0].device).toEqual({ kind: 'phone', platform: 'android', app: '1.121.0' });
      const r = await ctx.post(`/api/session/${id}/report`, { data: { items: [], headline: 'x', wait: { on: 'you', what: 'a word' } }, headers: { 'X-WT-Hook-Token': readHookToken() } });
      expect(r.status()).toBe(200);
      await submit('typed608', 'screen=session&kind=desktop&platform=windows');
      await expect.poll(() => mine().slice(1).map((l) => `${l.event}:${l.phase || l.route}:${l.screen || ''}`).sort()).toEqual(['answer:typed:session', 'wait:answered:session', 'wait:start:']);
    } finally {
      await ctx.delete(`/api/sessions/${id}`);
    }
  });
});

// The gated prompt and the session's own end, against the real server. A launch that draws Claude's
// composer (#147/#404), so the prompt is typed; the typing gate is shortened as composer-draft-routes does.
const CFG_FILE = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
const BRIEFS_FILE = process.env.WT_SESSION_BRIEFS_FILE;
const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const savedWait = (id) => { try { return (JSON.parse(fs.readFileSync(BRIEFS_FILE, 'utf8')).youWaits || {})[id] || null; } catch { return null; } };

test.describe('#608 what ends a wait', () => {
  test.setTimeout(120000);
  let ctx;
  let made = [];
  let cfgBefore = null;
  test.beforeEach(async () => {
    ctx = await authCtx(); made = [];
    cfgBefore = fs.existsSync(CFG_FILE) ? fs.readFileSync(CFG_FILE, 'utf8') : null;
    fs.writeFileSync(CFG_FILE, JSON.stringify({ ...(cfgBefore ? JSON.parse(cfgBefore) : {}), checkIn: { typingQuietMin: 0.01 } }, null, 2));
    await sleep(5500); // past LIVE_CONFIG_TTL
  });
  test.afterEach(async () => {
    for (const id of made) await ctx.delete(`/api/sessions/${id}`).catch(() => {});
    await ctx.dispose();
    fs.writeFileSync(CFG_FILE, cfgBefore === null ? '{}' : cfgBefore);
    await sleep(5500);
  });

  const rowOf = async (id) => (await (await ctx.get('/api/sessions')).json()).find((x) => x.id === id);
  const report = (id, wait) => ctx.post(`/api/session/${id}/report`, { data: { items: [], headline: 'ui events', wait }, headers: { 'X-WT-Hook-Token': readHookToken() } });
  async function hook(id, event, body) {
    const r = await ctx.post('/api/hook', { data: { hook_event_name: event, ...body }, headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
    expect(r.status()).toBe(200);
  }
  /** An agent session, ready, idle after one turn, with a reported `you` wait. */
  async function waitingAgent() {
    const r = await ctx.post('/api/sessions', { data: { name: `ui-wait-${Date.now()}`, agent: 'claude', autoCommand: LAUNCH } });
    const { id } = await r.json();
    made.push(id);
    await expect.poll(async () => (await rowOf(id))?.agentReady, { timeout: 30000 }).toBe(true);
    const conv = crypto.randomUUID();
    await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' });
    await hook(id, 'Stop', { session_id: conv });
    await expect.poll(async () => (await rowOf(id))?.status, { timeout: 30000 }).toBe('idle');
    expect((await report(id, { on: 'you', what: 'try it' })).status()).toBe(200);
    await expect.poll(() => phasesOf(id)).toEqual(['wait:start']);
    return id;
  }
  const phasesOf = (id) => linesOf().filter((l) => l.id === id).map((l) => `${l.event}:${l.phase || l.route}`);

  test("Mission Control's Done is the answer to the wait it ends", async () => {
    const id = await waitingAgent();
    const at = (await rowOf(id)).brief.wait.at;
    const r = await ctx.post(`/api/sessions/${id}/prompt`, {
      data: { text: 'The user did it; carry on.', tag: 'supervisor', expectWaitAt: at, clearWait: true },
      headers: { 'X-WT-UI': 'route=done&screen=mc-now&kind=phone&platform=android&app=1.121.0' } });
    expect(await r.json()).toEqual({ delivered: true });
    await expect.poll(() => phasesOf(id).sort()).toEqual(['answer:done', 'wait:answered', 'wait:start']);
    expect(linesOf().find((l) => l.id === id && l.phase === 'answered')).toMatchObject({ route: 'done', screen: 'mc-now', device: { kind: 'phone' } });
  });

  test('a prompt nobody sent from the app is not an answer; a session closed while waiting ends its wait', async () => {
    const id = await waitingAgent();
    // the open wait is on disk with the briefs, so a restarted server does not count it again
    await expect.poll(() => savedWait(id)).toMatchObject({ answered: false });
    const r = await ctx.post(`/api/sessions/${id}/prompt`, { data: { text: 'a nudge from a script', tag: 'supervisor' } });
    expect(await r.json()).toEqual({ delivered: true });
    await ctx.delete(`/api/sessions/${id}`);
    await expect.poll(() => phasesOf(id), { timeout: 30000 }).toEqual(['wait:start', 'wait:ended']);
    await expect.poll(() => savedWait(id)).toBeNull();
  });
});
