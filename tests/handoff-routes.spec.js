// @ts-check
// #340 — the hand-off, end to end against the real test server and worker. The rules
// are pinned in handoff.spec.js; this pins that the server APPLIES them: the board's
// rule gates the POST, the wrap-up is typed into the old session, the verdict route
// takes the hook token and a real brief file, a successor is created in the same folder
// and proven up by its own hook, and the old session closes ONLY on a clean verdict.
// Every failure path must leave the old session alive.
//
// The "agent" here is a bash session declared `claude` whose launch prints Claude's
// composer marker (#190: U+276F then U+00A0), so the worker reads it as ready exactly
// as it reads the real TUI. Hooks, the status line and the agent's posts are driven
// through the same routes Claude itself uses.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');

const SERVER_SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const HANDOFF_DIR = process.env.WT_HANDOFF_DIR || path.join(__dirname, '..', 'handoffs.test');
// printf of the marker's UTF-8 bytes, then a word that makes the registry read the
// command as launching claude (lib/agents.js programMatcher).
const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";

async function hook(id, event, body = {}) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post('/api/hook', {
    data: { hook_event_name: event, ...body },
    headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
  await c.dispose();
  return r.status();
}

async function agentPost(id, route, body, headers = { 'X-WT-Hook-Token': readHookToken() }) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post(`/api/session/${id}/${route}`, { data: body, headers });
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

/** A Claude-declared session that has finished a turn, reported waiting on a third
 *  party, and sits at 60% of a 1M window. Only the idle time is short - `force` skips
 *  that judgement gate. */
async function bigIdleSession(ctx, name) {
  const r = await ctx.post('/api/sessions', { data: { name, agent: 'claude', autoCommand: LAUNCH } });
  expect(r.status()).toBe(200);
  const id = (await r.json()).id;
  await until(async () => (await rowOf(ctx, id))?.agentReady === true, 'the old session to be ready');
  const conv = crypto.randomUUID();
  expect(await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
  expect(await hook(id, 'Stop', { session_id: conv })).toBe(200);
  const rep = await agentPost(id, 'report', { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'PR review' } });
  expect(rep.status).toBe(200);
  const st = await ctx.post('/api/claude-status', { data: { session_id: conv, context_window: { context_window_size: 1_000_000, used_percentage: 80 } } });
  expect(st.status()).toBe(200);
  await until(async () => (await rowOf(ctx, id))?.status === 'idle', 'the old session to go idle');
  return id;
}

function writeBrief(id, text = '# brief\nnext: wait for the PR\n') {
  fs.mkdirSync(HANDOFF_DIR, { recursive: true });
  fs.writeFileSync(path.join(HANDOFF_DIR, `handoff-${id}.md`), text);
}

test.describe('#340 hand-off — server', () => {
  test.setTimeout(120000);
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  /** @type {string[]} */
  let made = [];

  test.beforeEach(async () => { ctx = await authCtx(); made = []; });
  test.afterEach(async () => {
    // Sessions this test made, including any successor (named "<name> (2)").
    for (const s of await rows(ctx)) {
      if (made.some((n) => s.name === n || s.name === `${n} (2)`)) await ctx.delete(`/api/sessions/${s.id}`);
    }
    await ctx.dispose();
  });

  test('the row says why not; a POST obeys the same rule; force skips only judgement', async () => {
    const name = `handoff-gate-${Date.now()}`; made.push(name);
    const id = await bigIdleSession(ctx, name);
    const h = (await rowOf(ctx, id)).handoff;
    expect(h).toMatchObject({ suggest: false, why: 'recent', ctxTokens: 800000, run: null });
    const r = await ctx.post(`/api/sessions/${id}/handoff`, { data: {} });
    expect(r.status()).toBe(409);
    expect((await r.json()).why).toBe('recent');
    // While it runs, nothing else may start one.
    expect((await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBe(200);
    const again = await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } });
    expect(again.status()).toBe(409);
    expect((await again.json()).why).toBe('in-progress');
  });

  // #889 - the row is read across awaits; what the session does meanwhile must still be seen.
  for (const [what, event, body, status] of [
    ['a turn began', 'UserPromptSubmit', { prompt: 'one more thing' }, 'working'],
    ['a question was asked', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'toolu_889',
      tool_input: { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'a' }, { label: 'b' }] }] } }, 'waiting'],
  ]) {
    test(`#889 nothing is typed when ${what} while the row was being read`, async () => {
      const name = `handoff-fresh-${status}-${Date.now()}`; made.push(name);
      const id = await bigIdleSession(ctx, name);
      const hold = (release) => ctx.post('/api/test/handoff-row-hold', { data: { id, release } }).then((r) => r.json());
      await hold(false);
      try {
        const start = ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } });
        await until(async () => (await hold(false)).held > 0, 'the row read to be held');
        expect(await hook(id, event, body)).toBe(200);
        await until(async () => (await rowOf(ctx, id))?.status === status, `the session to read ${status}`);
        await hold(true);
        const r = await start;
        expect(r.status()).toBe(409);
        expect((await r.json()).why).toBe('not-idle');
        expect((await rowOf(ctx, id)).handoff.run).toBeNull();
      } finally { await hold(true); }
    });
  }

  test('a clean verdict: successor created in the same folder, proven up, old session closed', async () => {
    const name = `handoff-ok-${Date.now()}`; made.push(name);
    const id = await bigIdleSession(ctx, name);
    const old = await rowOf(ctx, id);
    const start = await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } });
    expect(start.status()).toBe(200);
    expect((await start.json()).handoff.state).toBe('wrapping');
    expect((await rowOf(ctx, id)).handoff.run.state).toBe('wrapping');

    // The verdict route: hook token only, a brief that exists, a well-formed verdict.
    expect((await agentPost(id, 'handoff-report', { canClose: true }, {})).status).toBe(401);
    const noBrief = await agentPost(id, 'handoff-report', { canClose: true });
    expect(noBrief.status).toBe(400);
    expect(noBrief.json.error).toMatch(/write the brief/);
    writeBrief(id);
    expect((await agentPost(id, 'handoff-report', { canClose: false })).status).toBe(400); // no why
    const ok = await agentPost(id, 'handoff-report', { canClose: true, why: 'all pushed' });
    expect(ok.status).toBe(200);
    // A second verdict is refused: the run has moved on.
    expect((await agentPost(id, 'handoff-report', { canClose: true })).status).toBe(409);

    const succ = await until(async () => (await rows(ctx)).find((s) => s.name === `${name} (2)`), 'the successor');
    expect(succ.cwd).toBe(old.cwd);
    expect(succ.agent).toBe('claude');
    expect(succ.autoCommand).toBe(LAUNCH);
    await until(async () => (await rowOf(ctx, id))?.handoff?.run?.state === 'verifying', 'the successor prompt');
    expect((await rowOf(ctx, id)).handoff.run.successorId).toBe(succ.id);

    // Proven up = the successor's own agent starts a turn.
    expect(await hook(succ.id, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: 'read the brief' })).toBe(200);
    await until(async () => !(await rowOf(ctx, id)), 'the old session to close');
    expect(await rowOf(ctx, succ.id)).toBeTruthy();
    // Written on the worker's sessionExited event, which the server handles on its own: read at
    // once it can race the row leaving the list under full-suite load.
    const closed = await until(async () =>
      (await (await ctx.get('/api/dashboard/closed')).json()).closed.find((c) => c.id === id), 'the closed record', 15000);
    expect(closed.handedOffTo).toEqual({ id: succ.id, name: `${name} (2)` });
  });

  test('a dirty verdict: the successor starts, the old session is KEPT and says why', async () => {
    const name = `handoff-kept-${Date.now()}`; made.push(name);
    const id = await bigIdleSession(ctx, name);
    expect((await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBe(200);
    writeBrief(id);
    expect((await agentPost(id, 'handoff-report', { canClose: false, why: 'unpushed branch fix/x' })).status).toBe(200);
    const succ = await until(async () => (await rows(ctx)).find((s) => s.name === `${name} (2)`), 'the successor');
    await until(async () => (await rowOf(ctx, id))?.handoff?.run?.state === 'verifying', 'the successor prompt');
    expect(await hook(succ.id, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: 'go' })).toBe(200);
    const kept = await until(async () => {
      const r = await rowOf(ctx, id);
      return r?.handoff?.run?.state === 'kept' && r.handoff.run;
    }, 'the run to end kept');
    expect(kept).toMatchObject({ reason: 'unsaved-work', keptBecause: 'unpushed branch fix/x', successorId: succ.id });
    // Dismiss clears it; the session is still there.
    expect((await ctx.delete(`/api/sessions/${id}/handoff`)).status()).toBe(200);
    expect((await rowOf(ctx, id)).handoff.run).toBeNull();
  });

  test('a session prompted AFTER its verdict is kept, never killed', async () => {
    // The verdict comes from inside the wrap-up turn; a person may type into the old
    // session while the successor boots. Killing it then would lose that turn.
    const name = `handoff-inuse-${Date.now()}`; made.push(name);
    const id = await bigIdleSession(ctx, name);
    expect((await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBe(200);
    writeBrief(id);
    expect((await agentPost(id, 'handoff-report', { canClose: true, why: 'all pushed' })).status).toBe(200);
    expect(await hook(id, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: 'one more thing' })).toBe(200);
    const succ = await until(async () => (await rows(ctx)).find((s) => s.name === `${name} (2)`), 'the successor');
    await until(async () => (await rowOf(ctx, id))?.handoff?.run?.state === 'verifying', 'the successor prompt');
    expect(await hook(succ.id, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: 'go' })).toBe(200);
    const kept = await until(async () => {
      const r = await rowOf(ctx, id);
      return r?.handoff?.run?.state === 'kept' && r.handoff.run;
    }, 'the run to end kept');
    expect(kept.reason).toBe('in-use');
    expect(await rowOf(ctx, id)).toBeTruthy();
  });

  test('cancel before closing: the run is gone and a late verdict is refused', async () => {
    const name = `handoff-cancel-${Date.now()}`; made.push(name);
    const id = await bigIdleSession(ctx, name);
    expect((await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBe(200);
    expect((await ctx.delete(`/api/sessions/${id}/handoff`)).status()).toBe(200);
    expect((await rowOf(ctx, id)).handoff.run).toBeNull();
    writeBrief(id);
    expect((await agentPost(id, 'handoff-report', { canClose: true })).status).toBe(409);
    expect((await ctx.delete(`/api/sessions/${id}/handoff`)).status()).toBe(404);
    expect(await rowOf(ctx, id)).toBeTruthy();
  });

  test('#345 the server starts a hand-off ON ITS OWN, and a Cancel stands until a person types again', async () => {
    // The rule is the board's; only the idle gate is shortened here, through the live
    // config the server re-reads (LIVE_CONFIG_TTL), and restored at the end.
    const cfgFile = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
    const before = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null;
    const base = before ? JSON.parse(before) : {};
    fs.writeFileSync(cfgFile, JSON.stringify({ ...base, handoff: { idleMin: 0.001, autoEveryMs: 300 } }, null, 2));
    const logFile = path.join(HANDOFF_DIR, 'handoff-log.jsonl');
    const logOf = (id) => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').split('\n')
      .filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.id === id);
    const name = `handoff-auto-${Date.now()}`; made.push(name);
    try {
      const id = await bigIdleSession(ctx, name);
      const run = await until(async () => (await rowOf(ctx, id))?.handoff?.run, 'an automatic start', 20000);
      expect(run).toMatchObject({ state: 'wrapping', trigger: 'auto' });
      expect(logOf(id).find((l) => l.event === 'started')).toMatchObject({ trigger: 'auto', name, ctxTokens: 800000 });

      expect((await ctx.delete(`/api/sessions/${id}/handoff`)).status()).toBe(200);
      expect(logOf(id).find((l) => l.event === 'cancelled')).toBeTruthy();
      // Several scans later it has not started again...
      await new Promise((r) => setTimeout(r, 8000));
      expect((await rowOf(ctx, id)).handoff).toMatchObject({ suggest: true, run: null });
      // ...and a person typing into the session is what lifts that (a new turn that ends
      // back at a boundary). Same session, same config: only the prompt differs.
      const conv = crypto.randomUUID();
      expect(await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'carry on' })).toBe(200);
      expect(await hook(id, 'Stop', { session_id: conv })).toBe(200);
      expect((await ctx.post('/api/claude-status', { data: { session_id: conv, context_window: { context_window_size: 1_000_000, used_percentage: 80 } } })).status()).toBe(200);
      expect((await agentPost(id, 'report', { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'PR review' } })).status).toBe(200);
      let last;
      const again = await until(async () => { last = await rowOf(ctx, id); return last?.handoff?.run; }, 'a second automatic start', 20000)
        .catch((e) => { throw new Error(`${e.message}: ${JSON.stringify({ status: last?.status, handoff: last?.handoff, reason: last?.reason })}`); });
      expect(again).toMatchObject({ state: 'wrapping', trigger: 'auto' });
      expect(again.startedAt).toBeGreaterThan(run.startedAt);
      expect((await ctx.delete(`/api/sessions/${id}/handoff`)).status()).toBe(200);
    } finally {
      // Never delete it: a missing file is skipped by _refreshLiveConfig, which would pin
      // the short idle gate in the server's cache for the rest of the run.
      fs.writeFileSync(cfgFile, before === null ? '{}' : before);
      // ...and let the cache (LIVE_CONFIG_TTL, 5s) expire before the next test.
      await new Promise((r) => setTimeout(r, 6000));
    }
  });

  // The successor's size is 105k, over the 100k threshold. `at`: which moment records its start.
  for (const { title, at } of [
    { title: 'an automatic successor starts from its size at its first Stop, not mid-turn', at: 'stop' },
    { title: 'an automatic successor whose reading trails its Stop is still held', at: 'late' },
    { title: 'the successor of a pressed hand-off is not held', at: 'pressed' },
  ]) {
    test(title, async () => {
      const cfgFile = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
      const before = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null;
      const base = before ? JSON.parse(before) : {};
      const armAuto = () => fs.writeFileSync(cfgFile, JSON.stringify({ ...base, handoff: { idleMin: 0.001, autoEveryMs: 300, ctxThreshold: 100_000 } }, null, 2));
      if (at !== 'pressed') armAuto();
      const name = `handoff-loop-${at}-${Date.now()}`; made.push(name);
      const conv = crypto.randomUUID();
      const size = async (tokens) => expect((await ctx.post('/api/claude-status', { data: { session_id: conv,
        context_window: { context_window_size: 1_000_000, used_percentage: 80, total_input_tokens: tokens } } })).status()).toBe(200);
      try {
        const id = await bigIdleSession(ctx, name);
        if (at === 'pressed') expect((await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBeLessThan(300);
        await until(async () => (await rowOf(ctx, id))?.handoff?.run?.state === 'wrapping', 'the start', 20000);
        writeBrief(id);
        expect((await agentPost(id, 'handoff-report', { canClose: true, why: 'all pushed' })).status).toBe(200);
        const succ = await until(async () => (await rows(ctx)).find((s) => s.name === `${name} (2)`), 'the successor');
        await until(async () => (await rowOf(ctx, id))?.handoff?.run?.state === 'verifying', 'the successor prompt');
        await until(async () => (await rowOf(ctx, succ.id))?.agentReady === true, 'the successor to be ready');
        expect(await hook(succ.id, 'UserPromptSubmit', { session_id: conv, prompt: 'read the brief' })).toBe(200);
        await until(async () => !(await rowOf(ctx, id)), 'the old session to close');
        if (at === 'stop') {
          await size(40_000); // its first request, seen by a tool hook inside the first turn
          expect(await hook(succ.id, 'PreToolUse', { session_id: conv, tool_name: 'Read', tool_input: {} })).toBe(200);
          await size(105_000);
          expect(await hook(succ.id, 'Stop', { session_id: conv })).toBe(200);
          await size(140_000); // +35k since that Stop: still held
        } else {
          expect(await hook(succ.id, 'Stop', { session_id: conv })).toBe(200);
          await size(105_000);
        }
        if (at === 'pressed') armAuto();
        expect((await agentPost(succ.id, 'report', { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'PR review' } })).status).toBe(200);
        if (at !== 'pressed') {
          // The board offers a hand-off, the server does not start one.
          await until(async () => (await rowOf(ctx, succ.id))?.handoff?.suggest === true, 'the offer', 20000);
          await new Promise((r) => setTimeout(r, 8000));
          expect((await rowOf(ctx, succ.id)).handoff).toMatchObject({ suggest: true, run: null });
          await size(160_000); // grown: the same session, same config, is now handed off
        }
        const run = await until(async () => (await rowOf(ctx, succ.id))?.handoff?.run, 'an automatic start', 20000);
        expect(run).toMatchObject({ state: 'wrapping', trigger: 'auto' });
        expect((await ctx.delete(`/api/sessions/${succ.id}/handoff`)).status()).toBe(200);
      } finally {
        fs.writeFileSync(cfgFile, before === null ? '{}' : before);
        await new Promise((r) => setTimeout(r, 6000));
      }
    });
  }

  test('a plain shell has no hand-off at all', async () => {
    const name = `handoff-shell-${Date.now()}`; made.push(name);
    const r = await ctx.post('/api/sessions', { data: { name } });
    const id = (await r.json()).id;
    expect((await rowOf(ctx, id)).handoff).toBeNull();
    expect((await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBe(409);
  });

  test('starting or cancelling a hand-off needs a login; a hook token is not one', async () => {
    // The first cut registered these two above the auth middleware, beside the agent's
    // token-only routes, so anyone who could reach the port could type into a session.
    const name = `handoff-auth-${Date.now()}`; made.push(name);
    const r = await ctx.post('/api/sessions', { data: { name, agent: 'claude', autoCommand: LAUNCH } });
    const id = (await r.json()).id;
    const anon = await pwRequest.newContext({ baseURL: BASE });
    expect((await anon.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBe(401);
    expect((await anon.delete(`/api/sessions/${id}/handoff`)).status()).toBe(401);
    const hooky = { headers: { 'X-WT-Hook-Token': readHookToken() } };
    expect((await anon.post(`/api/sessions/${id}/handoff`, { data: { force: true }, ...hooky })).status()).toBe(401);
    await anon.dispose();
  });

  test('the capability is advertised', async () => {
    const v = await (await ctx.get('/api/version')).json();
    expect(v.capabilities).toContain('session-handoff');
  });
});

test.describe('#340 both shapers carry `handoff`', () => {
  test('it is stamped by addSessionReasons, which both shapers call', () => {
    const fn = SERVER_SRC.slice(SERVER_SRC.indexOf('function addSessionReasons'));
    expect(fn.slice(0, fn.indexOf('\n}'))).toContain('r.handoff = handoffLib.handoffCandidate(');
    expect((SERVER_SRC.match(/addSessionReasons\((shaped|localShaped)\)/g) || []).length).toBe(2);
  });
});

// #630 - a child past the child size is told once, on its own PostToolUse, to ask for its hand-off at a
// finished step; the ask is only recorded, and the ordinary hand-off starts once that turn has ended. The
// rules are in handoff.spec.js. Each "no note" here has a positive control that differs by one input.
test.describe('#630 a big child hands itself off — server', () => {
  test.setTimeout(150000);
  const cfgFile = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  /** @type {string[]} */
  let made = [];
  let before = null;
  const setHandoff = async (handoff) => {
    const base = before ? JSON.parse(before) : {};
    fs.writeFileSync(cfgFile, JSON.stringify({ ...base, handoff }, null, 2));
    await sleep(6000); // LIVE_CONFIG_TTL
  };
  const FAST = { idleMin: 0.001, autoEveryMs: 300 };

  test.beforeAll(async () => { before = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null; });
  test.afterAll(async () => { fs.writeFileSync(cfgFile, before === null ? '{}' : before); await sleep(6000); });
  test.beforeEach(async () => { ctx = await authCtx(); made = []; await setHandoff(FAST); });
  test.afterEach(async () => {
    fs.rmSync(process.env.WT_USAGE_FREEZE_FILE, { force: true });
    for (const s of await rows(ctx)) if (made.includes(s.name)) await ctx.delete(`/api/sessions/${s.id}`);
    await ctx.dispose();
  });

  async function hookJson(id, event, body = {}) {
    const c = await pwRequest.newContext({ baseURL: BASE });
    const r = await c.post('/api/hook', {
      data: { hook_event_name: event, ...body },
      headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
    const j = await r.json();
    await c.dispose();
    return j;
  }
  const noteOf = (j) => (j.hookSpecificOutput && j.hookSpecificOutput.additionalContext) || '';
  const toolDone = (s, extra = {}) => hookJson(s.id, 'PostToolUse', { session_id: s.conv, tool_name: 'Bash', tool_input: { command: 'ls' }, ...extra });
  const size = async (s, used) => expect((await ctx.post('/api/claude-status', {
    data: { session_id: s.conv, context_window: { context_window_size: 1_000_000, used_percentage: used } } })).status()).toBe(200);

  async function make(label, parentId = null) {
    const name = `h630-${label}-${Date.now()}`; made.push(name);
    const r = await ctx.post('/api/sessions', { data: { name, agent: 'claude', autoCommand: LAUNCH, ...(parentId ? { parentId } : {}) } });
    expect(r.status()).toBe(200);
    const id = (await r.json()).id;
    await until(async () => (await rowOf(ctx, id))?.agentReady === true, `${label} to be ready`);
    return id;
  }
  /** Mid-turn, at [used] percent of a 1M window (null: no status line yet). */
  async function working(label, parentId, used = 25) {
    const s = { id: await make(label, parentId), conv: crypto.randomUUID() };
    expect(await hook(s.id, 'UserPromptSubmit', { session_id: s.conv, prompt: 'work' })).toBe(200);
    if (used !== null) await size(s, used);
    return s;
  }
  const ask = (id) => agentPost(id, 'handoff-ask', {});
  const runOf = async (id) => (await rowOf(ctx, id))?.handoff?.run || null;

  test('told once, asks mid-turn, handed off when the turn ends - and a Cancel then stands', async () => {
    const lead = await make('lead');
    const kid = await working('kid', lead);
    // A subagent's tool call is not the session's step, and no other hook carries the note.
    expect(noteOf(await toolDone(kid, { agent_id: 'sub-1' }))).toBe('');
    expect(noteOf(await hookJson(kid.id, 'PreToolUse', { session_id: kid.conv, tool_name: 'Bash' }))).toBe('');
    const first = await toolDone(kid);
    expect(first.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(noteOf(first)).toContain('wt-handoff.js" ask');
    expect(noteOf(first)).toContain('200k');
    expect(noteOf(await toolDone(kid))).toBe('');

    // The real script, as the agent runs it.
    const out = require('child_process').execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'wt-handoff.js'), 'ask'], {
      encoding: 'utf8', windowsHide: true,
      env: { ...process.env, WT_SESSION_ID: kid.id, WT_SESSION_PORT: new URL(BASE).port, WT_HOOK_TOKEN: readHookToken() } });
    expect(out).toContain('recorded');
    // A nested `claude -p` inherits the hook variables: its Stop idles the row but ends no turn of ours.
    expect(await hook(kid.id, 'Stop', { session_id: crypto.randomUUID() })).toBe(200);
    await until(async () => (await rowOf(ctx, kid.id))?.status === 'idle', 'the row to go idle');
    await sleep(8000); // several scans
    expect(await runOf(kid.id)).toBeNull();

    expect(await hook(kid.id, 'Stop', { session_id: kid.conv })).toBe(200);
    const run = await until(() => runOf(kid.id), 'the asked hand-off to start');
    expect(run).toMatchObject({ state: 'wrapping', trigger: 'self' });
    const log = fs.readFileSync(path.join(HANDOFF_DIR, 'handoff-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(log.find((l) => l.id === kid.id && l.event === 'started')).toMatchObject({ trigger: 'self' });

    expect((await ctx.delete(`/api/sessions/${kid.id}/handoff`)).status()).toBe(200);
    const again = await ask(kid.id);
    expect(again).toMatchObject({ status: 409, json: { why: 'declined' } });
  });

  test('the successor, itself a child, is handed off in its turn - once it has grown since it started', async () => {
    const lead = await make('lead4');
    const kid = await working('gen', lead);
    const name = made[made.length - 1];
    made.push(`${name} (2)`, `${name} (3)`);
    expect(noteOf(await toolDone(kid))).toContain('ask');
    expect((await ask(kid.id)).status).toBe(200);
    expect(await hook(kid.id, 'Stop', { session_id: kid.conv })).toBe(200);
    await until(() => runOf(kid.id), 'the first hand-off');
    writeBrief(kid.id);
    expect((await agentPost(kid.id, 'handoff-report', { canClose: true, why: 'clean' })).status).toBe(200);
    const next = await until(async () => (await rows(ctx)).find((s) => s.name === `${name} (2)`), 'the successor');
    await until(async () => (await runOf(kid.id))?.state === 'verifying', 'its first prompt');
    const second = { id: next.id, conv: crypto.randomUUID() };
    expect(await hook(second.id, 'UserPromptSubmit', { session_id: second.conv, prompt: 'continue' })).toBe(200);
    await until(async () => !(await rowOf(ctx, kid.id)), 'the old session to close');

    // First seen at 190k: past 200k is not enough, it must also have grown 50k.
    await size(second, 19);
    expect(noteOf(await toolDone(second))).toBe('');
    await size(second, 21);
    expect(noteOf(await toolDone(second))).toBe('');
    await size(second, 25);
    expect(noteOf(await toolDone(second))).toContain('ask');
    // One long first turn: the size at this Stop must not read as "has not grown".
    expect((await ask(second.id)).status).toBe(200);
    expect(await hook(second.id, 'Stop', { session_id: second.conv })).toBe(200);
    expect(await until(() => runOf(second.id), 'the second hand-off')).toMatchObject({ trigger: 'self' });
  });

  test('a new turn drops the ask; asking again at the next finished step works', async () => {
    const lead = await make('lead2');
    const kid = await working('kid2', lead);
    expect(noteOf(await toolDone(kid))).toContain('ask');
    expect((await ask(kid.id)).status).toBe(200);
    expect(await hook(kid.id, 'UserPromptSubmit', { session_id: kid.conv, prompt: 'one more thing' })).toBe(200);
    expect(await hook(kid.id, 'Stop', { session_id: kid.conv })).toBe(200);
    await sleep(8000);
    expect(await runOf(kid.id)).toBeNull();

    expect(await hook(kid.id, 'UserPromptSubmit', { session_id: kid.conv, prompt: 'go on' })).toBe(200);
    expect((await ask(kid.id)).status).toBe(200);
    expect(await hook(kid.id, 'Stop', { session_id: kid.conv })).toBe(200);
    expect(await until(() => runOf(kid.id), 'the second ask to start it')).toMatchObject({ trigger: 'self' });
  });

  test('no note without a lead, under the size, with no size, frozen, or switched off; only a told session may ask', async () => {
    const lead = await make('lead3');

    const solo = await working('solo', null);
    expect(noteOf(await toolDone(solo))).toBe('');
    expect(await ask(solo.id)).toMatchObject({ status: 409, json: { why: 'not-asked' } });
    const anon = await pwRequest.newContext({ baseURL: BASE });
    expect((await anon.post(`/api/session/${solo.id}/handoff-ask`, { data: {} })).status()).toBe(401);
    await anon.dispose();

    const small = await working('small', lead, 10);
    expect(noteOf(await toolDone(small))).toBe('');
    await size(small, 25);
    expect(noteOf(await toolDone(small))).toContain('ask');

    const unknown = await working('unknown', lead, null);
    expect(noteOf(await toolDone(unknown))).toBe('');
    await size(unknown, 25);
    expect(noteOf(await toolDone(unknown))).toContain('ask');

    const frozen = await working('frozen', lead);
    fs.writeFileSync(process.env.WT_USAGE_FREEZE_FILE, JSON.stringify({ since: new Date().toISOString(), reason: 'spec', by: 'spec' }));
    expect(noteOf(await toolDone(frozen))).toBe('');
    fs.rmSync(process.env.WT_USAGE_FREEZE_FILE, { force: true });
    expect(noteOf(await toolDone(frozen))).toContain('ask');

    const off = await working('off', lead);
    await setHandoff({ ...FAST, auto: false });
    expect(noteOf(await toolDone(off))).toBe('');
    await setHandoff(FAST);
    expect(noteOf(await toolDone(off))).toContain('ask');
  });
});
