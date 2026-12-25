// @ts-check
// Usage freeze (lib/usage-freeze.js): the rules, then the server applying them against the
// real test server and worker. The freeze FILE is the one record - the suite's server reads
// WT_USAGE_FREEZE_FILE (playwright.config.js), never the real ~/.claude/usage-freeze.json.
//
// The "agent" is a bash session declared `claude` whose launch prints Claude's composer
// marker (#190), as in maintenance-routes.spec.js.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');
const F = require('../lib/usage-freeze');
const { classifyUserTurn, USER_KINDS, USAGE_FREEZE_PROMPT_TAG } = require('../lib/user-turn');
const safePrompt = require('../lib/safe-prompt');
const { createCliRunner } = require('../lib/model-cli');

const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const TAG = '[web-terminal usage-freeze]';

async function hook(id, event, body = {}) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post('/api/hook', {
    data: { hook_event_name: event, ...body },
    headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
  await c.dispose();
  return r.status();
}

async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

test.describe('usage freeze - rules', () => {
  const tmp = () => path.join(os.tmpdir(), `wt-freeze-${crypto.randomUUID()}.json`);

  test('the file decides: absent = not frozen, present = frozen, unreadable = STILL frozen', () => {
    const f = tmp();
    expect(F.readFreeze(f)).toBeNull();
    fs.writeFileSync(f, '{ half written');
    expect(F.readFreeze(f)).toMatchObject({ unreadable: true });
    expect(F.isFrozen(f)).toBe(true);
    fs.writeFileSync(f, JSON.stringify({ since: '2026-12-07T12:00:00.000Z', reason: 'burst\u0007', by: 'usage-monitor', windowM: 12.5, top: [{ id: 'abcd1234', M: 3, cls: 'headless' }] }));
    expect(F.readFreeze(f)).toEqual({ since: '2026-12-07T12:00:00.000Z', reason: 'burst', by: 'usage-monitor', windowM: 12.5, top: [{ id: 'abcd1234', M: 3, cls: 'headless' }], unreadable: false });
    fs.unlinkSync(f);
  });

  test('a freeze is never overwritten (its since keys whom the server told); resume removes it', () => {
    const f = tmp();
    expect(F.writeFreeze(F.freezeRecord({ reason: 'first', by: 'a', now: 1000 }), f)).toBe(true);
    expect(F.writeFreeze(F.freezeRecord({ reason: 'second', by: 'b', now: 2000 }), f)).toBe(false);
    expect(F.readFreeze(f).reason).toBe('first');
    expect(F.removeFreeze(f)).toBe(true);
    expect(F.removeFreeze(f)).toBe(false);
    expect(F.readFreeze(f)).toBeNull();
  });

  test('the prompts: one line, under 512 bytes, tagged, a SYSTEM turn, and no restart wording', () => {
    const idle = F.freezePrompt({ working: false, script: 'C:\\x\\wt-freeze.js' });
    const working = F.freezePrompt({ working: true });
    for (const p of [idle, working, F.liftedPrompt()]) {
      expect(p.startsWith(TAG)).toBe(true);
      expect(Buffer.byteLength(p, 'utf8')).toBeLessThan(512);
      expect(p).not.toMatch(/[\r\n]/);
      // Shell-inert: typed into a shell by mistake (or by the suite's fake agent), a backtick
      // or a $ would run a command - `claude -p` in a freeze notice would SPEND - and a lone
      // quote would swallow what is typed after it.
      expect(p).not.toMatch(/[`$']/);
      expect(p.toLowerCase()).not.toContain('restart');
      expect(classifyUserTurn(p)).toMatchObject({ kind: USER_KINDS.SYSTEM, from: 'Usage freeze' });
    }
    expect(USAGE_FREEZE_PROMPT_TAG).toBe(TAG);
    // A working session finishes its step; an idle one starts nothing ("finish" would read as
    // "continue") and checks status on a wake. Lifting is never the agent's to do.
    expect(working).toContain('Finish only the step');
    expect(idle).toContain('Start no work now');
    expect(idle).toContain('node "C:/x/wt-freeze.js" status');
    for (const p of [idle, working]) expect(p).toContain('never lift it yourself');
  });

  test('told while idle OR working; never into a selector, a menu, a startup prompt, a boot or a compact', () => {
    const ok = { agent: 'claude', agentReady: true, status: 'idle' };
    expect(F.tellBlock(ok)).toBeNull();
    expect(F.tellBlock({ ...ok, status: 'working' })).toBeNull();
    expect(F.tellBlock({ ...ok, agent: null })).toBe('no-agent');
    expect(F.tellBlock({ ...ok, agentReady: false })).toBe('not-ready');
    expect(F.tellBlock({ ...ok, status: 'waiting' })).toBe('not-idle');
    expect(F.tellBlock({ ...ok, blockedPrompt: { kind: 'trust' } })).toBe('blocked-prompt');
    expect(F.tellBlock({ ...ok, inMenu: true })).toBe('menu');
    expect(F.tellBlock({ ...ok, waitingFor: 'permission' })).toBe('waiting');
    expect(F.tellBlock({ ...ok, compacting: 'hook' })).toBe('compacting');
    // Never wakes what a freeze must not wake, nor a shell its agent left.
    expect(F.tellBlock({ ...ok, capBlocked: true })).toBe('capped');
    expect(F.tellBlock({ ...ok, limitPromptAt: 5 })).toBe('capped');
    expect(F.tellBlock({ ...ok, apiError: true })).toBe('api-error');
    expect(F.tellBlock({ ...ok, agentGone: true })).toBe('agent-gone');
    // Mid-turn is told - but never past the same screens (promptBlock stops at not-idle before them).
    const busy = { ...ok, status: 'working' };
    expect(F.tellBlock({ ...busy, inMenu: true })).toBe('menu');
    expect(F.tellBlock({ ...busy, blockedPrompt: { kind: 'trust' } })).toBe('blocked-prompt');
    expect(F.tellBlock({ ...busy, compacting: 'hook' })).toBe('compacting');
    expect(F.tellBlock({ ...busy, waitingFor: 'permission' })).toBe('waiting');
  });

  test('who is told: the agents there when it froze; an unconfirmed notice is typed again, at most MAX_TRIES', () => {
    const fz = { since: 'S1' };
    let st = F.startState(fz, [{ id: 'a', agent: 'claude' }, { id: 'sh', agent: null }], 5);
    expect(Object.keys(st.sessions)).toEqual(['a']);
    expect(F.sameFreeze(st, { since: 'S1' })).toBe(true);
    expect(F.sameFreeze(st, { since: 'S2' })).toBe(false);
    expect(F.sameFreeze(st, { unreadable: true, since: null })).toBe(true); // a mangled file never re-tells everyone
    const row = { agent: 'claude', status: 'working' };
    for (let i = 0; i < F.MAX_TRIES; i++) {
      expect(F.shouldTell(st.sessions.a, row)).toBe(true);
      st = F.noteTold(st, 'a', 10 + i, 'working');
      expect(F.shouldTell(st.sessions.a, row)).toBe(false);
      expect(F.noteUnconfirmed(st, 'a', 5)).toBe(st); // a submit older than the notice is not about it
      st = F.noteUnconfirmed(st, 'a', 10 + i);
    }
    expect(F.shouldTell(st.sessions.a, row)).toBe(false); // out of tries
    st = F.noteTold(st, 'a', 99, 'working');
    // Delivered (the agent's own tagged UserPromptSubmit): a later unconfirmed submit is the person's.
    expect(F.noteHook(st, 'a', 'UserPromptSubmit', { prompt: 'work' }, 100)).toBe(st);
    expect(F.noteHook(st, 'a', 'UserPromptSubmit', { prompt: `${TAG} x`, agent_id: 'sub' }, 100)).toBe(st);
    st = F.noteHook(st, 'a', 'UserPromptSubmit', { prompt: `${TAG} x` }, 100);
    expect(F.noteUnconfirmed(st, 'a', 200)).toBe(st);
    expect(F.liftedList(st, 100)).toEqual({ since: 100, pending: ['a'] });
    // "Lifted" goes only to a session told while WORKING: an idle one has nothing to carry on with.
    const st2 = F.noteTold(F.startState(fz, [{ id: 'i', agent: 'claude' }], 5), 'i', 9, 'idle');
    expect(F.liftedList(st2, 10)).toBeNull();
    // A closed session leaves the list; a state made from an unreadable read (since null) is the
    // same freeze once the file reads whole (never told twice).
    expect(Object.keys(F.dropGone(st, []).sessions)).toEqual([]);
    expect(F.dropGone(st, ['a'])).toBe(st);
    expect(F.sameFreeze({ since: null, sessions: {} }, { since: 'S9' })).toBe(true);
  });

  test('a test process that forgot to redirect never reaches the real freeze file', () => {
    const real = path.join(os.homedir(), '.claude', 'usage-freeze.json');
    expect(F.freezeFile({ WT_TEST: '1' })).not.toBe(real);
    expect(F.freezeFile({})).toBe(real);
    expect(F.freezeFile({ WT_TEST: '1', WT_USAGE_FREEZE_FILE: 'x.json' })).toBe('x.json');
  });

  test('no model call of our own starts while frozen, queued ones included (lib/model-cli.js)', async () => {
    const f = tmp();
    const was = process.env.WT_USAGE_FREEZE_FILE;
    process.env.WT_USAGE_FREEZE_FILE = f;
    const spawned = [];
    const spawn = (exe) => {
      spawned.push(exe);
      const child = new EventEmitter();
      child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.stdin = Object.assign(new EventEmitter(), { end() { setImmediate(() => child.emit('close', 0)); } });
      child.kill = () => {};
      return child;
    };
    try {
      const runner = createCliRunner({ spawn, scratchDir: () => os.tmpdir(), limits: { maxRunning: 1, maxQueued: 1 } });
      expect(await runner.run(['m'], 'p', 1000)).toMatchObject({ ok: true });
      // a job that was queued before the freeze is read at the spawn, not when it queued
      const first = await runner.acquire();
      const queued = runner.acquire();
      F.writeFreeze(F.freezeRecord({ reason: 'burst', by: 'spec' }), f);
      first();
      const slot = await queued;
      expect(await runner.run(['m'], 'p', 1000)).toEqual({ ok: false, reason: 'usage-freeze' });
      slot();
      expect(spawned).toHaveLength(1);
      F.removeFreeze(f);
      expect(await runner.run(['m'], 'p', 1000)).toMatchObject({ ok: true });
      expect(spawned).toHaveLength(2);
    } finally {
      F.removeFreeze(f);
      if (was === undefined) delete process.env.WT_USAGE_FREEZE_FILE; else process.env.WT_USAGE_FREEZE_FILE = was;
    }
  });

  test('a failed run keeps what the child printed: { ok:false, reason:error, text } (#764, lib/model-cli.js)', async () => {
    const spawn = () => {
      const child = new EventEmitter();
      child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.stdin = Object.assign(new EventEmitter(), {
        end() { setImmediate(() => { child.stdout.emit('data', '{"is_error":true,"api_error":"no_credential"}'); child.emit('close', 1); }); },
      });
      child.kill = () => {};
      return child;
    };
    const runner = createCliRunner({ spawn, scratchDir: () => os.tmpdir(), limits: { maxRunning: 1, maxQueued: 1 } });
    expect(await runner.run(['m'], 'p', 1000)).toEqual({ ok: false, reason: 'error', text: '{"is_error":true,"api_error":"no_credential"}' });
  });

  test('the gated prompt refuses while frozen, whatever the row', () => {
    expect(safePrompt.REASONS).toContain('usage-freeze');
    expect(safePrompt.promptRefusal({ agent: 'claude', status: 'idle' }, { freeze: true })).toBe('usage-freeze');
  });
});

test.describe('usage freeze - server', () => {
  test.setTimeout(120000);
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  /** @type {string[]} */
  let made = [];
  const rowOf = async (id) => (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === id);
  const scrollback = async (id) => (await ctx.get(`/api/sessions/${id}/scrollback`)).text();
  async function make(name, data) {
    const r = await ctx.post('/api/sessions', { data: { name, ...data } });
    expect(r.status()).toBe(200);
    const id = (await r.json()).id;
    made.push(id);
    return id;
  }
  /** A fake Claude that is ready and has had a turn: idle at its composer. */
  async function idleAgent(name, extra = {}) {
    const id = await make(name, { agent: 'claude', autoCommand: LAUNCH, ...extra });
    await until(async () => (await rowOf(id))?.agentReady === true, 'the agent to be ready');
    const conv = crypto.randomUUID();
    expect(await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
    expect(await hook(id, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await rowOf(id))?.status === 'idle', 'the agent to go idle');
    return id;
  }

  test.beforeEach(async () => {
    ctx = await authCtx(); made = [];
    expect(process.env.WT_USAGE_FREEZE_FILE, 'playwright.config.js must redirect the freeze file').toBeTruthy();
    expect(path.resolve(process.env.WT_USAGE_FREEZE_FILE)).not.toBe(path.resolve(os.homedir(), '.claude', 'usage-freeze.json'));
    await ctx.delete('/api/usage-freeze');
  });
  test.afterEach(async () => {
    // ALWAYS resume first: a freeze left on refuses every session the rest of the suite creates.
    await ctx.delete('/api/usage-freeze');
    for (const id of made) await ctx.delete(`/api/sessions/${id}`);
    await ctx.dispose();
  });

  test('freeze: new sessions refused (force passes), the agent told, the gated prompt refused; resume: lifted and told', async () => {
    const agent = await idleAgent(`freeze-agent-${Date.now()}`);
    // A second one mid-turn: told to finish its step, and the only one told it is lifted.
    const busy = await idleAgent(`freeze-busy-${Date.now()}`);
    const busyConv = crypto.randomUUID();
    expect(await hook(busy, 'UserPromptSubmit', { session_id: busyConv, prompt: 'more work' })).toBe(200);
    await until(async () => (await rowOf(busy))?.status === 'working', 'the second agent to be working');

    const p = await ctx.post('/api/usage-freeze', { data: { reason: 'spec burst' } });
    expect(p.status()).toBe(200);
    const body = await p.json();
    expect(body).toMatchObject({ frozen: true, already: false, usageFreeze: { reason: 'spec burst' } });
    expect(F.readFreeze(process.env.WT_USAGE_FREEZE_FILE)).toMatchObject({ reason: 'spec burst' });
    // A second freeze keeps the first (never overwritten).
    expect(await (await ctx.post('/api/usage-freeze', { data: { reason: 'again' } })).json()).toMatchObject({ already: true, usageFreeze: { reason: 'spec burst' } });

    // The agent is told through its PTY, once.
    await until(async () => (await scrollback(agent)).includes(TAG), 'the freeze notice in the agent\'s terminal');
    await until(async () => (await scrollback(busy)).includes(TAG), 'the freeze notice in the busy agent terminal');
    expect(await scrollback(agent)).toContain('Start no work now'); // idle: "finish" would read as "continue"
    expect(await scrollback(busy)).toContain('Finish only the step');
    // It finishes its step and stops, as told: idle now, waiting for the resume.
    expect(await hook(busy, 'Stop', { session_id: busyConv })).toBe(200);
    await until(async () => (await rowOf(busy))?.status === 'idle', 'the busy agent to stop');
    expect((await (await ctx.get('/api/usage-freeze')).json()).usageFreeze).toMatchObject({ told: 2, pending: 0 });
    // On the wire for the companion.
    expect((await (await ctx.get('/api/version')).json()).usageFreeze).toMatchObject({ reason: 'spec burst', told: 2 });

    // Nothing new starts - unless forced (a person taking action).
    const refused = await ctx.post('/api/sessions', { data: { name: `freeze-late-${Date.now()}` } });
    expect(refused.status()).toBe(503);
    expect((await refused.json()).usageFreeze).toMatchObject({ reason: 'spec burst' });
    await make(`freeze-forced-${Date.now()}`, { force: true });

    // A hand-off (it boots a successor) and a replacement are refused too.
    const h = await ctx.post(`/api/sessions/${agent}/handoff`, { data: {} });
    expect(h.status()).toBe(409);
    expect((await h.json()).why).toBe('usage-freeze');
    const rp = await ctx.post(`/api/sessions/${agent}/replace`, { data: {} });
    expect((await rp.json()).refused).toBe('usage-freeze');

    // The gated prompt (the supervisor's wake) types nothing.
    const g = await ctx.post(`/api/sessions/${agent}/prompt`, { data: { text: 'wake up' } });
    expect(g.status()).toBe(409);
    expect(await g.json()).toMatchObject({ delivered: false, refused: 'usage-freeze' });

    // Resume: the file goes, sessions are created again, and the told agent hears it is lifted.
    const r = await ctx.delete('/api/usage-freeze');
    expect(await r.json()).toMatchObject({ resumed: true, frozen: false });
    expect(F.readFreeze(process.env.WT_USAGE_FREEZE_FILE)).toBeNull();
    await until(async () => (await scrollback(busy)).includes('freeze on this machine is lifted'), 'the lifted notice');
    // Told while IDLE: nothing to carry on with, so no "carry on" (it would start work).
    expect(await scrollback(agent)).not.toContain('freeze on this machine is lifted');
    // #864 - typed is not taken: owed until the agent's own report carries the freeze tag.
    const lifting = async () => (await (await ctx.get('/api/usage-freeze')).json()).lifting;
    expect(await lifting()).toBe(1);
    expect(await hook(busy, 'UserPromptSubmit', { session_id: busyConv, prompt: `${TAG} The usage freeze on this machine is lifted` })).toBe(200);
    await until(async () => (await lifting()) === 0, 'the lifted notice to be taken');
    await make(`freeze-after-${Date.now()}`, {});
    expect((await (await ctx.get('/api/version')).json()).usageFreeze).toBeNull();
  });

  test('#770 a freeze is never typed into a service session, and the freeze does not count it as "to tell"', async () => {
    const plain = await idleAgent(`freeze-plain-${Date.now()}`);
    const svc = await idleAgent(`freeze-svc-${Date.now()}`, { service: 'duet-bridge' });
    expect((await ctx.post('/api/usage-freeze', { data: { reason: 'spec service' } })).status()).toBe(200);
    // The ordinary agent is told - the proof that the freeze ran its telling pass.
    await until(async () => (await scrollback(plain)).includes(TAG), 'the freeze notice in the ordinary agent\'s terminal');
    await until(async () => (await (await ctx.get('/api/usage-freeze')).json()).usageFreeze.told === 1, 'the one told session to be counted');
    expect((await (await ctx.get('/api/usage-freeze')).json()).usageFreeze).toMatchObject({ told: 1, pending: 0 });
    // A few more ticks on, the service has still been told nothing: a running bridge keeps running.
    await new Promise((r) => setTimeout(r, 4000));
    expect(await scrollback(svc)).not.toContain(TAG);
    expect((await (await ctx.get('/api/usage-freeze')).json()).usageFreeze).toMatchObject({ told: 1, pending: 0 });
    await ctx.delete('/api/usage-freeze');
    expect(await scrollback(svc)).not.toContain(TAG);
    expect(await scrollback(svc)).not.toContain('freeze on this machine is lifted');
  });

  test('a freeze file written by someone else (the usage monitor) is noticed without any call', async () => {
    const agent = await idleAgent(`freeze-file-${Date.now()}`);
    fs.writeFileSync(process.env.WT_USAGE_FREEZE_FILE, JSON.stringify({ since: new Date().toISOString(), reason: 'monitor burst', by: 'usage-monitor', windowM: 30, top: [] }));
    await until(async () => (await scrollback(agent)).includes(TAG), 'the freeze notice from the file alone', 20000);
    const refused = await ctx.post('/api/sessions', { data: { name: `freeze-file-late-${Date.now()}` } });
    expect(refused.status()).toBe(503);
    // Present but unreadable is still frozen.
    fs.writeFileSync(process.env.WT_USAGE_FREEZE_FILE, 'not json');
    expect((await (await ctx.get('/api/usage-freeze')).json())).toMatchObject({ frozen: true, usageFreeze: { unreadable: true } });
    expect((await ctx.post('/api/sessions', { data: { name: `freeze-file-late2-${Date.now()}` } })).status()).toBe(503);
  });

  test('wt-freeze.js: freeze, status, resume against the server (exit codes as documented)', async () => {
    const { spawnSync } = require('child_process');
    expect((await ctx.post('/api/cluster/client-token', { data: { label: 'freeze-cli-spec' } })).status()).toBe(200);
    const cli = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'wt-freeze.js'), ...a], {
      encoding: 'utf8', env: { ...process.env, WT_SESSION_PORT: new URL(BASE).port }, timeout: 60000 });
    expect(cli('status').status).toBe(1); // not frozen
    const f = cli('freeze', 'cli', 'spec', '--json');
    expect(f.status).toBe(0);
    expect(JSON.parse(f.stdout)).toMatchObject({ frozen: true, usageFreeze: { reason: 'cli spec' } });
    const st = cli('status');
    expect(st.status).toBe(0);
    expect(st.stdout).toContain('FROZEN');
    expect(cli('freeze').status).toBe(2); // a reason is required
    const r = cli('resume');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('resumed');
    expect(F.readFreeze(process.env.WT_USAGE_FREEZE_FILE)).toBeNull();
  });

  test('the routes are behind auth and validate the reason', async ({ request }) => {
    for (const [m, u] of [['get', '/api/usage-freeze'], ['post', '/api/usage-freeze'], ['delete', '/api/usage-freeze']]) {
      const r = await request[m](`http://127.0.0.1:17681${u}`, { maxRedirects: 0 });
      expect([401, 302, 303]).toContain(r.status());
    }
    expect((await ctx.post('/api/usage-freeze', { data: { reason: 42 } })).status()).toBe(400);
    expect(F.readFreeze(process.env.WT_USAGE_FREEZE_FILE)).toBeNull();
  });
});
