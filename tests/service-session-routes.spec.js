// @ts-check
// #770 - SERVICE SESSIONS, end to end against the real test server and worker. The rules are pinned in
// service-session.spec.js (pure); this pins that the server APPLIES them: the flag is validated before a
// session is made, set by PATCH and cleared by null, never inherited, carried on the row, and that the
// server's own initiatives (hand-off, check-in) skip a service while a gated prompt and the owner still
// reach it.
//
// The "agent" is a bash session declared `claude` whose launch prints Claude's composer marker, exactly
// as tests/handoff-routes.spec.js does it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');

const HANDOFF_DIR = process.env.WT_HANDOFF_DIR || path.join(__dirname, '..', 'handoffs.test');
const CFG_FILE = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const SERVICE = 'duet-bridge';

async function hook(id, event, body = {}) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post('/api/hook', {
    data: { hook_event_name: event, ...body },
    headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
  await c.dispose();
  return r.status();
}
async function agentPost(id, route, body) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post(`/api/session/${id}/${route}`, { data: body, headers: { 'X-WT-Hook-Token': readHookToken() } });
  const out = { status: r.status(), json: await r.json().catch(() => ({})) };
  await c.dispose();
  return out;
}
async function rows(ctx) { return (await ctx.get('/api/sessions')).json(); }
async function rowOf(ctx, id) { return (await rows(ctx)).find((s) => s.id === id); }
async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A Claude-declared session that finished a turn, reported waiting on a third party, at 80% of a 1M
 *  window: big enough that the hand-off rule WOULD suggest it (only the idle time is short). */
async function bigIdleSession(ctx, name, extra = {}) {
  const r = await ctx.post('/api/sessions', { data: { name, agent: 'claude', autoCommand: LAUNCH, ...extra } });
  expect(r.status()).toBe(200);
  const id = (await r.json()).id;
  await until(async () => (await rowOf(ctx, id))?.agentReady === true, 'the session to be ready');
  const conv = crypto.randomUUID();
  expect(await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
  expect(await hook(id, 'Stop', { session_id: conv })).toBe(200);
  const rep = await agentPost(id, 'report', { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'PR review' } });
  expect(rep.status).toBe(200);
  const st = await ctx.post('/api/claude-status', { data: { session_id: conv, context_window: { context_window_size: 1_000_000, used_percentage: 80 } } });
  expect(st.status()).toBe(200);
  await until(async () => (await rowOf(ctx, id))?.status === 'idle', 'the session to go idle');
  return id;
}

test.describe('#770 service sessions - server', () => {
  test.setTimeout(120000);
  let ctx;
  /** @type {string[]} */
  let made = [];

  test.beforeEach(async () => { ctx = await authCtx(); made = []; });
  test.afterEach(async () => {
    for (const s of await rows(ctx)) {
      if (made.some((n) => s.name === n || s.name === `${n} (2)`)) await ctx.delete(`/api/sessions/${s.id}`);
    }
    await ctx.dispose();
  });

  test('create: a bad `service` is a 400 and NO session is made; a name is 200 and rides the row', async () => {
    const before = (await rows(ctx)).length;
    for (const bad of [true, 1, '', 'Duet', 'a b', 'x'.repeat(41), '1abc', 'duet_bridge', {}]) {
      const name = `svc-bad-${Date.now()}`; made.push(name);
      const r = await ctx.post('/api/sessions', { data: { name, service: bad } });
      expect({ bad, status: r.status() }).toEqual({ bad, status: 400 });
      expect((await r.json()).error).toContain('service');
    }
    expect((await rows(ctx)).length).toBe(before);

    const name = `svc-ok-${Date.now()}`; made.push(name);
    const r = await ctx.post('/api/sessions', { data: { name, service: SERVICE } });
    expect(r.status()).toBe(200);
    const body = await r.json();
    expect(body.service).toBe(SERVICE); // the keeper reads it from the answer
    expect((await rowOf(ctx, body.id)).service).toBe(SERVICE);
    // An ordinary session carries no `service` key at all.
    const plain = `svc-plain-${Date.now()}`; made.push(plain);
    const p = await (await ctx.post('/api/sessions', { data: { name: plain } })).json();
    expect(p.service).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(await rowOf(ctx, p.id), 'service')).toBe(false);
  });

  test('PATCH sets, null clears, a bad body is 400, an unknown id is 404, no login is 401', async () => {
    const name = `svc-patch-${Date.now()}`; made.push(name);
    const id = (await (await ctx.post('/api/sessions', { data: { name } })).json()).id;
    const set = await ctx.patch(`/api/sessions/${id}/service`, { data: { service: SERVICE } });
    expect(set.status()).toBe(200);
    expect(await set.json()).toEqual({ id, service: SERVICE });
    expect((await rowOf(ctx, id)).service).toBe(SERVICE);

    const clear = await ctx.patch(`/api/sessions/${id}/service`, { data: { service: null } });
    expect(clear.status()).toBe(200);
    expect(await clear.json()).toEqual({ id });
    expect(Object.prototype.hasOwnProperty.call(await rowOf(ctx, id), 'service')).toBe(false);

    // The key must be present (an empty body is not "clear"), and it must be a name.
    for (const data of [{}, { service: true }, { service: 'Bad Name' }, { service: 5 }]) {
      const r = await ctx.patch(`/api/sessions/${id}/service`, { data });
      expect({ data, status: r.status() }).toEqual({ data, status: 400 });
    }
    expect((await rowOf(ctx, id)).service).toBeUndefined(); // refused, nothing changed

    expect((await ctx.patch('/api/sessions/not-a-uuid/service', { data: { service: SERVICE } })).status()).toBe(404);
    const ghost = crypto.randomUUID();
    expect((await ctx.patch(`/api/sessions/${ghost}/service`, { data: { service: SERVICE } })).status()).toBe(404);

    const anon = await pwRequest.newContext({ baseURL: BASE });
    expect((await anon.patch(`/api/sessions/${id}/service`, { data: { service: SERVICE } })).status()).toBe(401);
    const hooky = await anon.patch(`/api/sessions/${id}/service`, { data: { service: SERVICE }, headers: { 'X-WT-Hook-Token': readHookToken() } });
    expect(hooky.status()).toBe(401); // the agent's hook token is not a login
    await anon.dispose();
    expect((await rowOf(ctx, id)).service).toBeUndefined();
  });

  test('D5: a child opened by a service session is an ordinary session', async () => {
    const name = `svc-parent-${Date.now()}`; made.push(name);
    const parent = (await (await ctx.post('/api/sessions', { data: { name, service: SERVICE } })).json()).id;
    const kid = `svc-kid-${Date.now()}`; made.push(kid);
    const k = await (await ctx.post('/api/sessions', { data: { name: kid, parentId: parent } })).json();
    expect(k.service).toBeUndefined();
    expect((await rowOf(ctx, k.id)).service).toBeUndefined();
    expect((await rowOf(ctx, parent)).service).toBe(SERVICE);
  });

  test('hand-off: the board says why not, a POST (even forced) is refused as `service`', async () => {
    const name = `svc-handoff-${Date.now()}`; made.push(name);
    const id = await bigIdleSession(ctx, name);
    // Without the flag the same session is only "recent" (a judgement gate that `force` skips).
    expect((await rowOf(ctx, id)).handoff).toMatchObject({ suggest: false, why: 'recent' });
    expect((await ctx.patch(`/api/sessions/${id}/service`, { data: { service: SERVICE } })).status()).toBe(200);
    const h = (await rowOf(ctx, id)).handoff;
    expect(h).toMatchObject({ suggest: false, why: 'service', run: null });
    for (const force of [false, true]) {
      const r = await ctx.post(`/api/sessions/${id}/handoff`, { data: { force } });
      expect({ force, status: r.status(), why: (await r.json()).why }).toEqual({ force, status: 409, why: 'service' });
    }
    expect((await rowOf(ctx, id)).handoff.run).toBeNull();
  });

  test('the automatic hand-off and the check-in scans skip a service, and say so in their logs', async () => {
    test.setTimeout(150000);
    const base = fs.existsSync(CFG_FILE) ? JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) : {};
    const before = fs.existsSync(CFG_FILE) ? fs.readFileSync(CFG_FILE, 'utf8') : null;
    // The hand-off's skip log is redirected by playwright.config.js; the other two sit in the hand-off folder.
    const FILES = {
      handoffSkips: process.env.WT_HANDOFF_SKIPS_FILE || path.join(HANDOFF_DIR, 'handoff-skips.jsonl'),
      handoffLog: path.join(HANDOFF_DIR, 'handoff-log.jsonl'),
      checkInSkips: path.join(HANDOFF_DIR, 'check-in-skips.jsonl'),
    };
    const logOf = (file, id) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => String(l.id).startsWith(id.slice(0, 8)));
    // The rule is the board's; only the idle gates are shortened, through the live config the server re-reads.
    const setCfg = async (extra) => { fs.writeFileSync(CFG_FILE, JSON.stringify({ ...base, ...extra }, null, 2)); await sleep(5500); }; // past LIVE_CONFIG_TTL
    // The two scans never run in the same tick (the check-in returns while the hand-off scan is busy), so one at a time.
    await setCfg({ handoff: { idleMin: 0.001, autoEveryMs: 300 } });
    try {
      const name = `svc-scan-${Date.now()}`; made.push(name);
      // Created AS a service: it never exists in a state the scans could take for an ordinary session.
      const id = await bigIdleSession(ctx, name, { service: SERVICE });
      await until(async () => logOf(FILES.handoffSkips, id).find((l) => l.reason === 'service'), 'the hand-off scan to skip it as a service', 30000);
      // Several scans on, it still has no run and no successor.
      await sleep(3000);
      expect((await rowOf(ctx, id)).handoff.run).toBeNull();
      expect((await rows(ctx)).filter((s) => s.name === `${name} (2)`)).toHaveLength(0);
      expect(logOf(FILES.handoffLog, id).filter((l) => l.event === 'started')).toHaveLength(0);
      // Then the check-in scan: it would ask this idle session about its external wait, and says why it did not.
      await setCfg({ handoff: { auto: false }, checkIn: { afterMin: 0.01, everyMs: 300, typingQuietMin: 0.01, externalMin: 0.01 } });
      await until(async () => logOf(FILES.checkInSkips, id).find((l) => l.reason === 'service'), 'the check-in scan to skip it as a service', 30000);
      // The check-in never typed its tag into it.
      const sb = await (await ctx.get(`/api/sessions/${id}/scrollback`)).text();
      expect(sb).not.toContain('[web-terminal check-in]');
    } finally {
      fs.writeFileSync(CFG_FILE, before === null ? '{}' : before);
      await sleep(6000); // let the short gates expire from the server's cache before the next test
    }
  });

  test('a gated prompt (the supervisor\'s route) still reaches a service session', async () => {
    const before = fs.existsSync(CFG_FILE) ? fs.readFileSync(CFG_FILE, 'utf8') : null;
    try {
      fs.writeFileSync(CFG_FILE, JSON.stringify({ ...(before ? JSON.parse(before) : {}), checkIn: { typingQuietMin: 0.01 } }, null, 2));
      await sleep(5500); // past LIVE_CONFIG_TTL
      const name = `svc-prompt-${Date.now()}`; made.push(name);
      const id = await bigIdleSession(ctx, name, { service: SERVICE });
      const d = await ctx.post(`/api/sessions/${id}/prompt`, { data: { text: 'your wait changed' } });
      expect({ status: d.status(), body: await d.json() }).toEqual({ status: 200, body: { delivered: true } });
      await until(async () => (await (await ctx.get(`/api/sessions/${id}/scrollback`)).text()).includes('your wait changed'), 'the prompt in the terminal');
    } finally {
      fs.writeFileSync(CFG_FILE, before === null ? '{}' : before);
      await sleep(6000);
    }
  });
});

// The server hands the flag to every rule that reads it. The rules are pinned in the lib specs (they take the field as
// an argument), so a caller that forgets to pass it would leave every one of those green: this pins each call site.
test.describe('#770 every server reader passes the flag to its rule', () => {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  // [n]: that many characters from the anchor, or the text up to the anchor [n] names.
  const from = (anchor, n) => {
    const i = SRC.indexOf(anchor); expect(i, `${anchor} in server.js`).toBeGreaterThan(-1);
    const end = typeof n === 'string' ? SRC.indexOf(n, i) : i + n; expect(end, `${n} after ${anchor}`).toBeGreaterThan(i);
    return SRC.slice(i, end);
  };
  const cases = [
    ['the row both shapers publish (supervisorRowFields)', 'function supervisorRowFields', 900, '...serviceFields(id)'],
    ['the hand-off row (handoffRowFor)', 'async function handoffRowFor', 'async function handoffDescendantRows', '...serviceFields(s.id)'],
    ['the restart hold\'s row (maintRowOf)', 'const maintRowOf', 200, '...serviceFields(row.id)'],
    ['the reaper sweep\'s row', 'const d = spawnReaper.shouldClose({', 300, '...serviceFields(s.id)'],
    ['the freeze\'s list of sessions to tell', 'freezeLib.startState(cur, ', 200, 'serviceFields(s.id)'],
    ['the supervisor\'s close', 'closeoutLib.closeRefusal({', 600, 'service: isService(serviceFields(id))'],
    ['the replacement mode', 'replacementLib.replaceMode({', 600, 'service: isService(serviceFields(id))'],
    ['a child\'s own hand-off note', 'handoffLib.selfNoteBlock(', 400, 'service: () => isService(serviceFields(id))'],
    ['an agent\'s own hand-off ask', 'handoffLib.askBlock(', 300, 'service: isService(serviceFields(id))'],
    ['the automatic hand-off scan', 'async function autoHandoffScan', 1500, "logHandoffSkip(s, 'service', 'scan')"],
    ['the check-in scan', 'async function checkInScan', 3000, "logCheckInSkip(s, 'service', 'list')"],
  ];
  for (const [what, anchor, n, needle] of cases) {
    test(what, () => { expect(from(anchor, n)).toContain(needle); });
  }
  test('the worker, its supervisor and its IPC never load the flag (a worker change would need the owner for a cold restart)', () => {
    for (const f of ['pty-worker.js', 'monitor.js', path.join('lib', 'ipc.js')]) {
      expect(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), f).not.toContain('service-session');
    }
  });
});
