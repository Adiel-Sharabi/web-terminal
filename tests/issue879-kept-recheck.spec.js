// @ts-check
// #879 - a session its hand-off left open ("kept") was never looked at again, so predecessors piled up side by
// side. Once nothing runs under it any more it is asked ONCE more whether it can close; a yes closes it, a second
// no is final. The rule (lib/handoff.js recheckBlock) first, then the server applying it end to end.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, AUTH, authCtx, readHookToken, claudeProjectsRoot } = require('./test-helpers');
const WebSocket = require('ws');
const H = require('../lib/handoff');

const T = 1_800_000_000_000;
const MIN = 60 * 1000;
const cfg = H.handoffConfig(null);
const SUCC = crypto.randomUUID();
const run = (over = {}) => ({ ...H.startRun(T - 20 * MIN, '/b', 'auto'), successorId: SUCC, successorName: 'job (2)',
  verdict: { canClose: false, why: 'a child session still runs' }, verdictAt: T - 5 * MIN, state: 'kept', reason: 'unsaved-work', at: T, ...over });
const entry = (over = {}, r = {}) => ({ turnAt: T - 10 * MIN, stoppedAt: T - 4 * MIN, handoff: run(r), ...over });
const clear = { successorLive: true, children: false, work: [], waitsOnOwner: false, viewers: 0, typing: false, draft: false, agentGone: false, gate: null };
const LATER = T + 61 * MIN;

test.describe('#879 when a kept session is asked again', () => {
  test('an hour after it was kept, with nothing running under it', () => {
    expect(H.recheckBlock(entry(), clear, LATER, cfg)).toBeNull();
    expect(H.recheckBlock(entry(), null, LATER, cfg)).toBeNull();
    expect(H.recheckBlock(entry({}, { reason: 'still-busy', verdict: { canClose: true, why: null } }), clear, LATER, cfg)).toBeNull();
    expect(H.recheckBlock(entry(), clear, T + 59 * MIN, cfg)).toBe('recent');
  });

  for (const [name, over, why] of [
    ['its successor is gone', { successorLive: false }, 'successor-gone'],
    ['a child session still runs', { children: true }, 'live-child'],
    ['its running work cannot be read', { work: null }, 'work-unknown'],
    ['a job still runs in it', { work: [{ kind: 'command' }] }, 'live-work'],
    ['it holds a question for the owner', { waitsOnOwner: true }, 'open-asks'],
    ['someone has it open', { viewers: 1 }, 'viewer'],
    ['someone typed in it just now', { typing: true }, 'typing'],
    ['unsent text is in its composer', { draft: true }, 'draft'],
    ['its agent has exited', { agentGone: true }, 'agent-gone'],
    ['it cannot take a prompt now', { gate: 'reason-menu' }, 'reason-menu'],
  ]) {
    test(`not while ${name}`, () => {
      expect(H.recheckBlock(entry(), { ...clear, ...over }, LATER, cfg)).toBe(why);
    });
  }

  test('a fact nobody read keeps it as it is', () => {
    for (const k of Object.keys(clear)) {
      const { [k]: _gone, ...rest } = clear;
      expect(H.recheckBlock(entry(), /** @type {any} */ (rest), LATER, cfg), k).toBeTruthy();
    }
  });

  test('never a session at work, one a person worked on in, a dead one, a failed run, or a second time', () => {
    expect(H.recheckBlock(entry({ turnAt: T + MIN }), clear, LATER, cfg)).toBe('not-kept');
    expect(H.recheckBlock(entry({}, { reason: 'in-use' }), clear, LATER, cfg)).toBe('not-kept');
    expect(H.recheckBlock(entry({}, { dead: true }), clear, LATER, cfg)).toBe('not-kept');
    expect(H.recheckBlock(entry({}, { state: 'failed' }), clear, LATER, cfg)).toBe('not-kept');
    expect(H.recheckBlock({}, clear, LATER, cfg)).toBe('not-kept');
    expect(H.recheckBlock(entry({}, { recheckAt: T - MIN }), clear, LATER, cfg)).toBe('asked');
  });

  test('recheckMin 0, automatic hand-off off, or hand-off off means never; unset is an hour', () => {
    expect(cfg.recheckMin).toBe(60);
    for (const c of [{ recheckMin: 0 }, { auto: false }, { enabled: false }]) {
      expect(H.recheckBlock(entry(), clear, LATER, H.handoffConfig(c)), JSON.stringify(c)).toBe('off');
    }
  });
});

test.describe('#879 the answer', () => {
  const asked = H.startRecheck(run(), LATER);
  const idle = { status: 'idle', turnAt: LATER + 1000, stoppedAt: LATER + MIN };

  test('asked: in flight again, and the old "no" is not read as the answer', () => {
    expect(H.isActive(asked)).toBe(true);
    expect(H.awaitsRecheck(asked)).toBe(true);
    expect(H.closeDecision(asked, idle, LATER + 2 * MIN, cfg)).toEqual({ action: 'wait' });
    // The old "yes" of a session kept for being busy is no answer either: it would close unasked.
    const busy = H.startRecheck(run({ reason: 'still-busy', verdict: { canClose: true, why: null } }), LATER);
    expect(H.closeDecision(busy, idle, LATER + 2 * MIN, cfg)).toEqual({ action: 'wait' });
  });

  test('no answer in time: kept, for the reason it had', () => {
    const late = LATER + cfg.wrapTimeoutMs + 1;
    expect(H.closeDecision(asked, idle, late, cfg)).toEqual({ action: 'keep', reason: 'unsaved-work' });
    expect(H.closeDecision(H.startRecheck(run({ reason: 'still-busy' }), LATER), idle, late, cfg)).toEqual({ action: 'keep', reason: 'still-busy' });
  });

  test('a yes closes it once its turn is over; a no keeps it; a turn after the yes keeps it', () => {
    const at = LATER + 30 * 1000;
    const yes = H.transition(asked, 'closing', at, { verdict: { canClose: true, why: 'child done' }, verdictAt: at });
    expect(H.awaitsRecheck(yes)).toBe(false);
    expect(H.closeDecision(yes, { ...idle, stoppedAt: null }, LATER + MIN, cfg)).toEqual({ action: 'wait' });
    expect(H.closeDecision(yes, idle, LATER + 2 * MIN, cfg)).toEqual({ action: 'kill' });
    expect(H.closeDecision(yes, { ...idle, turnAt: at + 1, stoppedAt: at + 2 }, LATER + 2 * MIN, cfg)).toEqual({ action: 'keep', reason: 'in-use' });
    const no = H.transition(asked, 'closing', at, { verdict: { canClose: false, why: 'unpushed' }, verdictAt: at });
    expect(H.closeDecision(no, idle, LATER + 2 * MIN, cfg)).toEqual({ action: 'keep', reason: 'unsaved-work' });
  });

  test('before a yes closes it, every fact is read again', () => {
    const facts = { ...clear, personAt: LATER - MIN };
    const yes = H.transition(asked, 'closing', LATER + 1000, { verdict: { canClose: true, why: null }, verdictAt: LATER + 1000 });
    const end = (over, now = LATER + MIN) => H.recheckClose(yes, { ...facts, ...over }, now, cfg);
    expect(end({})).toEqual({ action: 'kill' });
    expect(end({ personAt: LATER + 1 })).toMatchObject({ action: 'keep', reason: 'in-use' });
    for (const over of [{ viewers: 1 }, { typing: true }, { draft: true }]) expect(end(over), JSON.stringify(over)).toMatchObject({ action: 'keep', reason: 'in-use' });
    for (const over of [{ successorLive: false }, { children: true }, { work: [{}] }, { waitsOnOwner: true }, { agentGone: true }]) {
      expect(end(over), JSON.stringify(over)).toMatchObject({ action: 'keep', reason: 'unsaved-work' });
    }
    expect(end({ work: null })).toEqual({ action: 'wait' });
    expect(end({ work: null }, LATER + 1000 + cfg.closeTimeoutMs + 1)).toMatchObject({ action: 'keep', reason: 'unsaved-work' });
  });

  test('a question that was perhaps never typed may be asked again; an answered or a typed one may not', () => {
    expect(H.endRecheck({ ...asked, typed: false }, 'unsaved-work', LATER + MIN)).not.toHaveProperty('recheckAt');
    expect(H.endRecheck(asked, 'unsaved-work', LATER + MIN).recheckAt).toBe(LATER);
    expect(H.endRecheck({ ...asked, typed: false, verdictAt: LATER + 5 }, 'unsaved-work', LATER + MIN).recheckAt).toBe(LATER);
  });

  test('sameRun: an answered recheck is not the one that still waits', () => {
    expect(H.sameRun({ ...asked, verdictAt: LATER + 5 }, asked)).toBe(false);
    expect(H.sameRun({ ...asked }, asked)).toBe(true);
  });

  test('the question is one tagged line that names the successor and the old reason', () => {
    const p = H.recheckPrompt({ run: run({ verdict: { canClose: false, why: 'child "x"\nstill runs' } }), scriptPath: 'C:\\w\\scripts\\wt-handoff.js' });
    expect(p).toMatch(/^\[web-terminal hand-off\] /);
    expect(p).not.toMatch(/[\r\n]/);
    expect(p).toContain('"job (2)"');
    expect(p).toContain("child 'x' still runs");
    expect(p).toContain('node "C:/w/scripts/wt-handoff.js"');
  });
});

test.describe('#879 on the real server', () => {
  test.setTimeout(150000);
  const HANDOFF_DIR = process.env.WT_HANDOFF_DIR || path.join(__dirname, '..', 'handoffs.test');
  const CFG_FILE = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
  const LAUNCH = "bind 'set enable-active-region off'; printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
  const ASK = 'Check once more whether anything would be lost';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  /** @type {string[]} */
  let made = [];
  /** @type {string|null} */
  let before = null;

  test.beforeEach(async () => {
    ctx = await authCtx(); made = [];
    before = fs.existsSync(CFG_FILE) ? fs.readFileSync(CFG_FILE, 'utf8') : null;
    fs.writeFileSync(CFG_FILE, JSON.stringify({ ...(before ? JSON.parse(before) : {}), handoff: { idleMin: 0.001, autoEveryMs: 300, recheckMin: 0.001 } }, null, 2));
    await sleep(5500); // past LIVE_CONFIG_TTL
  });
  test.afterEach(async () => {
    for (const id of made) await ctx.delete(`/api/sessions/${id}`).catch(() => {});
    fs.writeFileSync(CFG_FILE, before === null ? '{}' : before);
    await ctx.dispose();
    await sleep(5500);
  });

  const rows = async () => (await ctx.get('/api/sessions')).json();
  const rowOf = async (id) => (await rows()).find((s) => s.id === id);
  const screen = async (id) => (await (await ctx.get(`/api/sessions/${id}/scrollback?limit=200000`)).json()).data.replace(/\s+/g, ' ');
  async function until(fn, what, ms = 40000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(300);
    }
  }
  async function agent(route, id, data) {
    const c = await pwRequest.newContext({ baseURL: BASE });
    const r = await c.post(route, { data, headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
    const out = { status: r.status(), json: await r.json().catch(() => ({})) };
    await c.dispose();
    return out;
  }
  const hook = (id, event, body) => agent('/api/hook', id, { hook_event_name: event, ...body });
  const verdict = (id, canClose, why) => agent(`/api/session/${id}/handoff-report`, id, { canClose, why });

  /** A session that was kept at its hand-off because a child of it still ran: `{id, conv, child, succ}`. */
  async function keptWithChild(name) {
    const r = await ctx.post('/api/sessions', { data: { name, agent: 'claude', autoCommand: LAUNCH } });
    const id = (await r.json()).id; made.push(id);
    await until(async () => (await rowOf(id))?.agentReady === true, 'the old session to be ready');
    const conv = crypto.randomUUID();
    await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' });
    await hook(id, 'Stop', { session_id: conv });
    await agent(`/api/session/${id}/report`, id, { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'PR review' } });
    await until(async () => (await rowOf(id))?.status === 'idle', 'the old session to go idle');
    expect((await ctx.post(`/api/sessions/${id}/handoff`, { data: { force: true } })).status()).toBe(200);
    // Started now: a live child would have held the hand-off back.
    const child = (await (await ctx.post('/api/sessions', { data: { name: `${name} child`, parentId: id } })).json()).id; made.push(child);
    fs.mkdirSync(HANDOFF_DIR, { recursive: true });
    fs.writeFileSync(path.join(HANDOFF_DIR, `handoff-${id}.md`), '# brief\n');
    expect((await verdict(id, false, 'a child session still runs')).status).toBe(200);
    const succ = (await until(async () => (await rows()).find((s) => s.name === `${name} (2)`), 'the successor')).id; made.push(succ);
    await until(async () => (await rowOf(id))?.handoff?.run?.state === 'verifying', 'the successor prompt');
    await hook(succ, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: 'go' });
    await until(async () => (await rowOf(id))?.handoff?.run?.state === 'kept', 'the run to end kept');
    return { id, conv, child, succ };
  }

  test('asked only once its child has ended; a yes closes it and leaves the successor', async () => {
    const { id, conv, child, succ } = await keptWithChild(`p879-yes-${Date.now()}`);
    await sleep(8000); // several scans
    expect((await rowOf(id)).handoff.run.state).toBe('kept');
    expect(await screen(id)).not.toContain(ASK);
    await ctx.delete(`/api/sessions/${child}`);
    await until(async () => (await rowOf(id))?.handoff?.run?.state === 'closing', 'the second question');
    await until(async () => (await screen(id)).includes(ASK), 'the question on screen');
    // The agent takes the question, answers from inside that turn, and the turn ends.
    await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: '[web-terminal hand-off] again' });
    expect(await verdict(id, true, 'the child is done')).toMatchObject({ status: 200, json: { ok: true, canClose: true, recheck: true } });
    await sleep(4000); // a ticker pass
    expect(await rowOf(id), 'closed in the middle of its own turn').toBeTruthy();
    await hook(id, 'Stop', { session_id: conv });
    await until(async () => !(await rowOf(id)), 'the old session to close');
    expect(await rowOf(succ)).toBeTruthy();
  });

  test('a second no is final: kept with the new reason, and never asked again', async () => {
    const { id, conv, child } = await keptWithChild(`p879-no-${Date.now()}`);
    await ctx.delete(`/api/sessions/${child}`);
    await until(async () => (await rowOf(id))?.handoff?.run?.state === 'closing', 'the second question');
    await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: '[web-terminal hand-off] again' });
    expect((await verdict(id, false, 'unpushed branch')).status).toBe(200);
    await hook(id, 'Stop', { session_id: conv });
    const kept = await until(async () => { const r = (await rowOf(id))?.handoff?.run; return r?.state === 'kept' && r; }, 'kept again');
    expect(kept).toMatchObject({ reason: 'unsaved-work', keptBecause: 'unpushed branch' });
    await sleep(8000);
    expect((await rowOf(id)).handoff.run.state).toBe('kept');
    expect((await verdict(id, true, 'late')).status).toBe(409);
  });

  test('a successor that ended before the answer keeps the old session', async () => {
    const { id, conv, child, succ } = await keptWithChild(`p879-gone-${Date.now()}`);
    await ctx.delete(`/api/sessions/${child}`);
    await until(async () => (await rowOf(id))?.handoff?.run?.state === 'closing', 'the second question');
    await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: '[web-terminal hand-off] again' });
    await ctx.delete(`/api/sessions/${succ}`);
    expect((await verdict(id, true, 'all done')).status).toBe(200);
    await hook(id, 'Stop', { session_id: conv });
    const kept = await until(async () => { const r = (await rowOf(id))?.handoff?.run; return r?.state === 'kept' && r; }, 'kept');
    expect(kept.reason).toBe('unsaved-work');
  });

  async function cookie() {
    const res = await fetch(`${BASE}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ user: AUTH.user, password: AUTH.password }) });
    return (res.headers.get('set-cookie') || '').split(';')[0];
  }
  /** A person's terminal on [id]: keys go through the real WS input path. */
  async function person(id) {
    const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws/${id}`, { headers: { Cookie: await cookie() } });
    await new Promise((res, rej) => { ws.once('open', () => res(null)); ws.once('error', rej); });
    ws.send(JSON.stringify({ mode: 'active' }));
    await sleep(500);
    return ws;
  }
  const state = async (id) => (await rowOf(id))?.handoff?.run?.state;

  test('not asked while someone has it open, unsent text is in it, a job runs, or it asks the owner something; then asked', async () => {
    const { id, conv, child } = await keptWithChild(`p879-hold-${Date.now()}`);
    const FIXTURE = path.join(claudeProjectsRoot(), `__wt-879-${process.pid}__`, 't.jsonl');
    const line = (type, content, extra = {}) => JSON.stringify({ type, timestamp: new Date().toISOString(), message: { role: type, content }, ...extra });
    const ws = await person(id);
    try {
      await ctx.delete(`/api/sessions/${child}`);
      await sleep(5000);
      expect(await state(id), 'asked while it was open in a terminal').toBe('kept');
      ws.send('half a thought');
      await sleep(500);
      ws.close();
      await sleep(5000);
      expect(await state(id), 'asked over unsent text').toBe('kept');
      const w2 = await person(id);
      // A Monitor starts in the transcript before the line is cleared, so only it holds the question back.
      fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
      fs.writeFileSync(FIXTURE, [
        line('assistant', [{ type: 'tool_use', id: 'tu_m', name: 'Monitor', input: { command: 'node w.js', description: 'watch CI', timeout_ms: 3600000 } }]),
        line('user', [{ type: 'tool_result', tool_use_id: 'tu_m', content: 'Monitor started (task cm1).' }], { toolUseResult: { taskId: 'cm1', timeoutMs: 3600000, persistent: false } }),
      ].join('\n') + '\n');
      await hook(id, 'Stop', { session_id: conv, transcript_path: FIXTURE }); // no new turn: only where its transcript is
      await until(async () => ((await rowOf(id))?.backgroundTasks || []).some((t) => t.id === 'cm1'), 'the monitor to be live work');
      w2.send(String.fromCodePoint(3)); // an idle Ctrl-C clears the line
      await sleep(500);
      w2.close();
      await until(async () => !(await rowOf(id)).composerDraft, 'the line to be clear');
      await sleep(5000);
      expect(await state(id), 'asked while a job ran').toBe('kept');
      await agent(`/api/session/${id}/report`, id, { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'PR review' },
        asks: [{ question: 'Keep the branch?', context: 'it is old', options: [{ label: 'Keep', consequence: 'stays' }, { label: 'Drop', consequence: 'gone' }], recommended: 0 }] });
      fs.appendFileSync(FIXTURE, line('user', '<task-notification>\n<task-id>cm1</task-id>\n<status>completed</status>\n</task-notification>') + '\n');
      await until(async () => !((await rowOf(id))?.backgroundTasks || []).length, 'the monitor to end');
      await sleep(5000);
      expect(await state(id), 'asked while it holds a question for the owner').toBe('kept');
      await agent(`/api/session/${id}/report`, id, { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait: { on: 'external', what: 'PR review' }, asks: [] });
      await until(async () => (await state(id)) === 'closing', 'the question once nothing holds it');
    } finally { fs.rmSync(path.dirname(FIXTURE), { recursive: true, force: true }); ws.close(); }
  });

  test('unsent text typed after the question keeps the session, though its agent said yes', async () => {
    const { id, conv, child } = await keptWithChild(`p879-draft-${Date.now()}`);
    await ctx.delete(`/api/sessions/${child}`);
    await until(async () => (await state(id)) === 'closing', 'the second question');
    await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: '[web-terminal hand-off] again' });
    const ws = await person(id);
    ws.send('wait, one more thing');
    await sleep(500);
    ws.close();
    await sleep(500);
    expect((await verdict(id, true, 'all done')).status).toBe(200);
    await hook(id, 'Stop', { session_id: conv });
    const kept = await until(async () => { const r = (await rowOf(id))?.handoff?.run; return r?.state === 'kept' && r; }, 'kept');
    expect(kept.reason).toBe('in-use');
  });

  test('a child opened after the question keeps the session, though its agent said yes', async () => {
    const name = `p879-child-${Date.now()}`;
    const { id, conv, child } = await keptWithChild(name);
    await ctx.delete(`/api/sessions/${child}`);
    await until(async () => (await state(id)) === 'closing', 'the second question');
    await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: '[web-terminal hand-off] again' });
    made.push((await (await ctx.post('/api/sessions', { data: { name: `${name} child 2`, parentId: id } })).json()).id);
    expect((await verdict(id, true, 'all done')).status).toBe(200);
    await hook(id, 'Stop', { session_id: conv });
    const kept = await until(async () => { const r = (await rowOf(id))?.handoff?.run; return r?.state === 'kept' && r; }, 'kept');
    expect(kept.reason).toBe('unsaved-work');
  });
});
