// @ts-check
// #359 - the restart hold, end to end against the real test server and worker. The rules
// are pinned in maintenance.spec.js; this pins that the server APPLIES them: prepare
// tells the agent session through its PTY and leaves a plain shell alone, the verdict
// follows the hooks rather than anything the agent wrote, new sessions are refused while
// the hold is on, and cancelling it lifts the refusal.
//
// The "agent" is a bash session declared `claude` whose launch prints Claude's composer
// marker (#190), as in handoff-routes.spec.js.
const crypto = require('crypto');
const fs = require('fs');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');

// #626: a typed prompt is a bracketed paste, and bash redraws a pasted line: one send would count as two.
const LAUNCH = "bind 'set enable-active-region off'; printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const TAG = '[web-terminal restart]';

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

test.describe('#359 restart hold - server', () => {
  test.setTimeout(120000);
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  /** @type {string[]} */
  let made = [];

  const rowOf = async (id) => (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === id);
  const status = async () => (await ctx.get('/api/maintenance/status')).json();
  const verdictOf = async (id) => (await status()).sessions.find((s) => s.id === id);
  // #440: the hold's own entry for a session (tries, promptedAt, deliveredAt, answeredAt...),
  // read from the suite server's maintenance file - status serves only part of it.
  const holdEntryOf = (id) => {
    try { return JSON.parse(fs.readFileSync(process.env.WT_MAINTENANCE_FILE, 'utf8')).hold.sessions[id] || null; } catch (e) { return `unreadable: ${e.message}`; }
  };
  // #440: wait for a verdict, and on a timeout SAY what it was - "timed out" alone left
  // a CI failure with nothing to go on.
  async function untilVerdict(id, pred, what, ms) {
    let last;
    try {
      return await until(async () => { last = await verdictOf(id); return last && pred(last) ? last : null; }, what, ms);
    } catch (e) {
      throw new Error(`${e.message}; last verdict: ${last ? `${last.state} - ${last.why}` : 'none'}; hold entry at ${Date.now()}: ${JSON.stringify(holdEntryOf(id))}`);
    }
  }
  async function make(name, data) {
    const r = await ctx.post('/api/sessions', { data: { name, ...data } });
    expect(r.status()).toBe(200);
    const id = (await r.json()).id;
    made.push(id);
    return id;
  }

  test.beforeEach(async () => {
    ctx = await authCtx(); made = [];
    await ctx.delete('/api/maintenance');
  });
  test.afterEach(async () => {
    // ALWAYS lift the hold first: one left on refuses every session the rest of the suite creates.
    await ctx.delete('/api/maintenance');
    for (const id of made) await ctx.delete(`/api/sessions/${id}`);
    await ctx.dispose();
  });

  test('no hold: status says so, and sessions are created as usual', async () => {
    expect(await status()).toMatchObject({ hold: null, safeToRestart: null, sessions: [] });
  });

  test('prepare tells the agent, not the shell; the verdict follows the MAIN Stop; new sessions are refused', async () => {
    const agent = await make(`maint-agent-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    const shell = await make(`maint-shell-${Date.now()}`, { autoCommand: '' });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    const conv = crypto.randomUUID();
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await rowOf(agent))?.status === 'idle', 'the agent to go idle');

    const p = await ctx.post('/api/maintenance/prepare', { data: { reason: 'spec restart' } });
    expect(p.status()).toBe(200);
    const body = await p.json();
    expect(body.hold).toMatchObject({ reason: 'spec restart' });
    expect(body.safeToRestart).toBe(false);

    // The agent was told through its PTY; the plain shell never is.
    await until(async () => (await verdictOf(agent))?.promptedAt, 'the wrap-up prompt to be delivered');
    await until(async () => {
      const sb = await (await ctx.get(`/api/sessions/${agent}/scrollback`)).text();
      return sb.includes(TAG);
    }, 'the prompt in the agent\'s terminal');
    expect((await verdictOf(shell)).promptedAt).toBeNull();
    // Typed is not delivered: until the agent's own UserPromptSubmit carries it, it may not have landed.
    expect(await verdictOf(agent)).toMatchObject({ state: 'answering', why: 'prompt typed; waiting for the agent to take it' });

    // A second prepare does not start a second hold.
    expect((await ctx.post('/api/maintenance/prepare', { data: { reason: 'again' } })).status()).toBe(409);

    // Nothing new starts while the hold is on - unless forced.
    const refused = await ctx.post('/api/sessions', { data: { name: `maint-late-${Date.now()}` } });
    expect(refused.status()).toBe(503);
    expect((await refused.json()).restartHold).toMatchObject({ reason: 'spec restart' });
    const forced = await make(`maint-forced-${Date.now()}`, { force: true });
    // Forced through the hold: tracked, so it is told and judged like the rest.
    expect((await verdictOf(forced)).untracked).toBe(false);

    // A hand-off would boot a successor: refused too.
    const h = await ctx.post(`/api/sessions/${agent}/handoff`, { data: { force: true } });
    expect(h.status()).toBe(409);
    expect((await h.json()).why).toBe('restart-hold');

    // A Stop before delivery answers nothing; the tagged UserPromptSubmit is delivery.
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    expect((await verdictOf(agent)).answeredAt).toBeNull();
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: `${TAG} wrap up` })).toBe(200);
    await until(async () => (await verdictOf(agent))?.deliveredAt, 'the prompt to count as delivered');
    // A SUBAGENT's Stop is not the answer; the main agent's is.
    expect(await hook(agent, 'Stop', { session_id: conv, agent_id: 'sub-1' })).toBe(200);
    expect((await verdictOf(agent)).answeredAt).toBeNull();
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await verdictOf(agent))?.answeredAt, 'the main Stop to answer');
    // Turn over but it never SAID yes (#407): silence is not agreement.
    await until(async () => (await verdictOf(agent))?.state === 'answering' && (await verdictOf(agent)).why.includes('has not answered'), 'silence to read as not answered');
    expect((await ctx.post('/api/maintenance/answer', { data: { sessionId: agent, answer: 'yes' } })).status()).toBe(200);
    // Said yes, turn over and nothing running under it: ready (the process read may need a pass).
    await until(async () => (await verdictOf(agent))?.state === 'ready', 'the agent to be ready to restart');
    await until(async () => (await verdictOf(shell))?.state === 'ready', 'the idle shell to be ready');

    // Cancel lifts the refusal.
    expect(await (await ctx.delete('/api/maintenance')).json()).toMatchObject({ ok: true, cancelled: true });
    expect((await status()).hold).toBeNull();
    await make(`maint-after-${Date.now()}`, {});
    // The session it had asked is told the restart is off.
    await until(async () => (await (await ctx.get(`/api/sessions/${agent}/scrollback`)).text()).includes('is called off'), 'the called-off notice');
  });

  test('#770 a service session is never asked: the hold counts it ready ("service session"), types no tag, and still waits out its turn', async () => {
    const svc = await make(`maint-svc-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH, service: 'duet-bridge' });
    const plain = await make(`maint-svcplain-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    for (const id of [svc, plain]) {
      await until(async () => (await rowOf(id))?.agentReady === true, 'the agent to be ready');
      const conv = crypto.randomUUID();
      expect(await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
      expect(await hook(id, 'Stop', { session_id: conv })).toBe(200);
      await until(async () => (await rowOf(id))?.status === 'idle', 'the agent to go idle');
    }
    expect((await ctx.post('/api/maintenance/prepare', { data: { reason: 'spec service' } })).status()).toBe(200);
    // The ordinary agent is told - the proof that the hold ran its prompting pass - and is NOT ready until it answers.
    await until(async () => (await verdictOf(plain))?.promptedAt, 'the ordinary agent to be told');
    expect((await verdictOf(plain)).state).not.toBe('ready');
    // The service is counted ready at once, with its reason, and was never prompted.
    const v = await untilVerdict(svc, (r) => r.state === 'ready', 'the service to be counted ready', 30000);
    expect(v.why).toBe('service session (duet-bridge): never asked; its keeper recreates it');
    expect(v.promptedAt).toBeNull();
    expect(holdEntryOf(svc)).not.toMatchObject({ promptedAt: expect.anything() });
    expect((await (await ctx.get(`/api/sessions/${svc}/scrollback`)).text())).not.toContain(TAG);
    // A turn in flight finishes first: the owner sees it as working, not ready.
    const conv2 = crypto.randomUUID();
    expect(await hook(svc, 'UserPromptSubmit', { session_id: conv2, prompt: 'a bridge turn' })).toBe(200);
    const w = await untilVerdict(svc, (r) => r.state === 'working', 'the service mid-turn to read working', 30000);
    expect(w.why).toContain('service session (duet-bridge): finishing its turn');
    expect(await hook(svc, 'Stop', { session_id: conv2 })).toBe(200);
    await untilVerdict(svc, (r) => r.state === 'ready', 'the service to be ready again', 30000);
    expect((await (await ctx.get(`/api/sessions/${svc}/scrollback`)).text())).not.toContain(TAG);
  });

  test('a WORKING session is not told until its turn ends - never queued behind it', async () => {
    const agent = await make(`maint-busy-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    const conv = crypto.randomUUID();
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: 'long job' })).toBe(200);
    await until(async () => (await rowOf(agent))?.status === 'working', 'the agent to be working');
    expect((await ctx.post('/api/maintenance/prepare', { data: { reason: 'busy spec' } })).status()).toBe(200);
    // Several ticks pass; it stays untold while it works.
    await new Promise((r) => setTimeout(r, 7000));
    expect(await verdictOf(agent)).toMatchObject({ state: 'working', promptedAt: null });
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await verdictOf(agent))?.promptedAt, 'the prompt once the turn ended');
  });

  test('after the restart: the hold clears itself and the told session hears the machine is back', async () => {
    const agent = await make(`maint-back-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    const conv = crypto.randomUUID();
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await rowOf(agent))?.status === 'idle', 'the agent to go idle');
    // What a cold restart leaves behind: a hold that told this session, recorded against a
    // process it no longer runs in. bootAt null leaves only the process signal to decide.
    const hold = {
      reason: 'back spec', startedAt: Date.now() - 60000, bootAt: null,
      sessions: { [agent]: { name: 'x', pid: 1, agent: 'claude', promptedAt: Date.now() - 50000, deliveredAt: null, answeredAt: null, tries: 1 } },
    };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold } })).status()).toBe(200);
    await until(async () => (await status()).hold === null, 'the hold to clear itself');
    await until(async () => {
      const sb = await (await ctx.get(`/api/sessions/${agent}/scrollback`)).text();
      return sb.includes('The machine is back');
    }, 'the back notice in the agent\'s terminal');
    // Typed is not taken (#864): it stays owed until the agent's own report carries it.
    expect((await status()).back).toMatchObject({ pending: 1 });
    expect(await hook(agent, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: `${TAG} The machine is back` })).toBe(200);
    await until(async () => (await status()).back === null, 'the back list to empty');
    // Nothing is refused any more.
    await make(`maint-back-after-${Date.now()}`, {});
  });

  test('#844 a session the restart restored has had no hook yet, and hears it all the same', async () => {
    const agent = await make(`maint-back-restored-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    expect((await rowOf(agent)).status).toBe('active');
    const hold = {
      reason: 'back spec', startedAt: Date.now() - 60000, bootAt: null,
      sessions: { [agent]: { name: 'x', pid: 1, agent: 'claude', promptedAt: Date.now() - 50000, deliveredAt: null, answeredAt: null, tries: 1 } },
    };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold } })).status()).toBe(200);
    await until(async () => (await (await ctx.get(`/api/sessions/${agent}/scrollback`)).text()).includes('The machine is back'), 'the back notice');
    // Typed is not taken (#864): it stays owed until the agent's own report carries it.
    expect((await status()).back).toMatchObject({ pending: 1 });
    expect(await hook(agent, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: `${TAG} The machine is back` })).toBe(200);
    await until(async () => (await status()).back === null, 'the back list to empty');
  });

  // #864 - the Enter behind the notice can be lost. The fake agent reads two lines: the notice
  // (its Enter "lost": no hook follows), then whatever comes next. [between] is what it draws
  // after the first one.
  async function toldButNotTaken(name, between) {
    const agent = await make(`${name}-${Date.now()}`, { agent: 'claude', autoCommand: `printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude; read -r a; ${between}read -r b; echo "second-line[$b]"` });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    const back = { reason: 'lost enter', since: Date.now(), pending: [agent] };
    expect((await ctx.post('/api/test/maintenance-state', { data: { back } })).status()).toBe(200);
    const screen = async () => (await ctx.get(`/api/sessions/${agent}/scrollback`)).text();
    await until(async () => (await screen()).includes('The machine is back'), 'the back notice');
    return { agent, screen };
  }
  const taken = async (agent) => {
    expect(await hook(agent, 'UserPromptSubmit', { session_id: crypto.randomUUID(), prompt: `${TAG} The machine is back` })).toBe(200);
    await until(async () => (await status()).back === null, 'the back list to empty');
  };

  test('#864 a notice still in the input line gets the Enter again, alone, and is owed until it is taken', async () => {
    const { agent, screen } = await toldButNotTaken('maint-back-lost', '');
    await until(async () => (await screen()).includes('second-line[]'), 'a second Enter, alone');
    const out = await screen();
    expect(out).not.toContain('second-line[['); // the Enter alone, never the words again
    expect(out.split('The machine is back').length - 1).toBe(1);
    expect((await status()).back).toMatchObject({ pending: 1 }); // no report yet: still owed
    await taken(agent);
  });

  test('#864 no Enter once the box was drawn empty after the notice: it left the input line', async () => {
    const { agent, screen } = await toldButNotTaken('maint-back-left', "printf '\\xe2\\x9d\\xaf\\xc2\\xa0\\n'; ");
    await new Promise((r) => setTimeout(r, 17000)); // past the first check (10 s) and a tick
    expect(await screen()).not.toContain('second-line[]');
    expect((await status()).back).toMatchObject({ pending: 1 });
    await taken(agent);
  });

  test('#864 no Enter over what a person typed after the notice', async () => {
    const { agent, screen } = await toldButNotTaken('maint-back-draft', '');
    const cookie = (await ctx.storageState()).cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const ws = new (require('ws'))(`${BASE.replace('http', 'ws')}/ws/${agent}`, { headers: { Cookie: cookie } });
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({ mode: 'active', browserId: 'maint-draft' }));
    ws.send('mywords');
    await until(async () => (await screen()).includes('mywords'), 'the typed words to show');
    await new Promise((r) => setTimeout(r, 17000)); // past the first check (10 s) and a tick
    ws.close();
    expect(await screen()).not.toMatch(/second-line\[(?!\$b)/); // the launch line itself shows second-line[$b]
    expect((await status()).back).toMatchObject({ pending: 1 });
    await taken(agent);
  });

  test('#864 no Enter while the usage is frozen: it would start a turn', async () => {
    const { agent, screen } = await toldButNotTaken('maint-back-frozen', '');
    try {
      expect((await ctx.post('/api/usage-freeze', { data: { reason: 'maint spec' } })).status()).toBe(200);
      await new Promise((r) => setTimeout(r, 17000)); // past the first check (10 s) and a tick
      expect(await screen()).not.toMatch(/second-line\[(?!\$b)/); // the launch line itself shows second-line[$b]
      expect((await status()).back).toMatchObject({ pending: 1 });
    } finally { await ctx.delete('/api/usage-freeze'); } // a freeze left on refuses every later session
    await taken(agent);
  });

  test('#864 cancelling a later hold keeps a "back" notice still owed', async () => {
    const shell = await make(`maint-back-cancel-${Date.now()}`, { autoCommand: '' }); // never typed into: it stays owed
    const hold = { reason: 'later hold', startedAt: Date.now(), bootAt: null, sessions: {} };
    const back = { reason: 'earlier restart', since: Date.now(), pending: [shell] };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold, back } })).status()).toBe(200);
    expect((await (await ctx.delete('/api/maintenance')).json()).cancelled).toBe(true);
    expect((await status()).back).toMatchObject({ pending: 1 });
    await ctx.post('/api/test/maintenance-state', { data: {} });
  });

  test('#844 a restored session someone entered a line into, with no hook since, is not typed into', async () => {
    const agent = await make(`maint-back-used-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    const cookie = (await ctx.storageState()).cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const ws = new (require('ws'))(`${BASE.replace('http', 'ws')}/ws/${agent}`, { headers: { Cookie: cookie } });
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({ mode: 'active', browserId: 'maint-used' }));
    ws.send('echo entered-line\r');
    await until(async () => ((await (await ctx.get(`/api/sessions/${agent}/scrollback`)).text()).match(/entered-line/g) || []).length > 1, 'the line to run');
    ws.close();
    const hold = {
      reason: 'back spec', startedAt: Date.now() - 60000, bootAt: null,
      sessions: { [agent]: { name: 'x', pid: 1, agent: 'claude', promptedAt: Date.now() - 50000, deliveredAt: null, answeredAt: null, tries: 1 } },
    };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold } })).status()).toBe(200);
    await until(async () => (await status()).hold === null, 'the restart to be seen');
    await new Promise((r) => setTimeout(r, 7000)); // two ticks
    expect(await (await ctx.get(`/api/sessions/${agent}/scrollback`)).text()).not.toContain('The machine is back');
    expect((await status()).back).toMatchObject({ pending: 1 });
  });

  test('a hold whose sessions all still run in their own processes is NOT a restart (hot reload)', async () => {
    const shell = await make(`maint-hot-${Date.now()}`, { autoCommand: '' });
    expect((await ctx.post('/api/maintenance/prepare', { data: { reason: 'hot spec' } })).status()).toBe(200);
    await new Promise((r) => setTimeout(r, 4000));
    const s = await status();
    expect(s.hold).toMatchObject({ reason: 'hot spec' });
    expect(s.sessions.find((v) => v.id === shell)).toBeTruthy();
  });

  /** An agent session idle at its composer, with a finished turn behind it. */
  async function idleAgent(tag) {
    const agent = await make(`maint-${tag}-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    const conv = crypto.randomUUID();
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await rowOf(agent))?.status === 'idle', 'the agent to go idle');
    return { agent, conv };
  }
  const answer = (data) => ctx.post('/api/maintenance/answer', { data });
  const scrollbackOf = async (id) => (await ctx.get(`/api/sessions/${id}/scrollback`)).text();

  test('#407: the answer route - strict input, and each answer drives the verdict (silence never agrees)', async () => {
    // Behind auth like its siblings (a route above the auth middleware would be PUBLIC).
    const anon = await pwRequest.newContext({ baseURL: BASE });
    expect((await anon.post('/api/maintenance/answer', { data: { sessionId: 'x', answer: 'yes' } })).status()).toBe(401);
    await anon.dispose();
    // No hold: nothing to answer.
    expect((await answer({ sessionId: crypto.randomUUID(), answer: 'yes' })).status()).toBe(409);

    const { agent, conv } = await idleAgent('ans');
    const shell = await make(`maint-ans-shell-${Date.now()}`, { autoCommand: '' });
    expect((await ctx.post('/api/maintenance/prepare', { data: { reason: 'answer spec' } })).status()).toBe(200);
    await until(async () => (await verdictOf(agent))?.promptedAt, 'the question to be typed');
    // The agent takes it (its tagged UserPromptSubmit) AT ONCE, as a real agent does (#440):
    // the worker's submit window is 8 s, and a prompt not confirmed inside it is forgotten
    // (promptedAt reset) and retyped, so a delivery that lands later is ignored and the turn
    // never ends.
    const deliverAt = Date.now();
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: `${TAG} question` })).toBe(200);
    const sb = await until(async () => { const t = await scrollbackOf(agent); return t.includes(TAG) ? t : null; }, 'the question in the terminal');
    expect(sb).toContain('A question, not an order');
    // Strict: an enum, a number for minutes, text for the reason, a tracked and asked session.
    expect((await answer({ sessionId: agent, answer: 'maybe' })).status()).toBe(400);
    expect((await answer({ sessionId: agent, answer: 'later', minutes: 'soon' })).status()).toBe(400);
    expect((await answer({ sessionId: agent, answer: 'no', reason: { a: 1 } })).status()).toBe(400);
    expect((await answer({ answer: 'yes' })).status()).toBe(400);
    expect((await answer({ sessionId: crypto.randomUUID(), answer: 'yes' })).status()).toBe(404);
    expect((await answer({ sessionId: shell, answer: 'yes' })).status()).toBe(409); // a shell is never asked
    expect((await verdictOf(agent)).answer).toBeNull();

    // The turn the question started ends WITHOUT an answer: not ready, and it says why.
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await untilVerdict(agent, (v) => v.answeredAt, `the turn to end (delivered at ${deliverAt})`);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await verdictOf(agent)).toMatchObject({ state: 'answering', why: 'told; has not answered (yes, no or later)' });
    expect((await status()).safeToRestart).toBe(false);

    // no -> declined, with its reason, and the hold is not safe.
    expect(await (await answer({ sessionId: agent, answer: 'no', reason: 'mid long build' })).json()).toMatchObject({ ok: true, answer: 'no' });
    expect(await verdictOf(agent)).toMatchObject({ state: 'declined', answer: 'no', answerReason: 'mid long build' });
    expect((await verdictOf(agent)).why).toContain('mid long build');
    await until(async () => (await verdictOf(shell))?.state === 'ready', 'the idle shell to be ready');
    expect((await status()).safeToRestart).toBe(false);

    // later -> deferred, clamped to a sane number of minutes.
    expect(await (await answer({ sessionId: agent, answer: 'later', minutes: 1 })).json()).toMatchObject({ ok: true, answer: 'later', minutes: 5 });
    expect(await verdictOf(agent)).toMatchObject({ state: 'deferred', answer: 'later' });
    expect((await status()).safeToRestart).toBe(false);

    // yes, with its turn over and nothing running -> ready, and the hold is safe.
    expect((await answer({ sessionId: agent, answer: 'yes' })).status()).toBe(200);
    await untilVerdict(agent, (v) => v.state === 'ready', 'yes to make the agent ready');
    expect((await status()).safeToRestart).toBe(true);

    // The CLI reports the same answer with the session's own $WT_SESSION_ID.
    const { spawnSync } = require('child_process');
    const path = require('path');
    expect((await ctx.post('/api/cluster/client-token', { data: { label: 'maint-answer-cli-spec' } })).status()).toBe(200);
    const cli = (env, ...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'wt-maintenance.js'), ...a], {
      encoding: 'utf8', env: { ...process.env, WT_SESSION_PORT: new URL(BASE).port, ...env },
    });
    let r = cli({ WT_SESSION_ID: agent }, 'answer', 'no', '--reason', 'cli says no');
    expect(r.status, r.stderr).toBe(0);
    expect(await verdictOf(agent)).toMatchObject({ state: 'declined', answerReason: 'cli says no' });
    r = cli({ WT_SESSION_ID: agent }, 'answer', 'later', '--minutes', '45');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('45 min');
    expect(cli({ WT_SESSION_ID: '' }, 'answer', 'yes').status).toBe(2); // not inside a session
    expect(cli({ WT_SESSION_ID: agent }, 'answer', 'maybe').status).toBe(2);
    const text = cli({ WT_SESSION_ID: agent }, 'status');
    expect(text.stdout).toContain('answered later');
  });

  test('#407: a "later" whose time is up is asked again once the session is idle', async () => {
    const { agent } = await idleAgent('reask');
    const now = Date.now();
    const hold = {
      reason: 'reask spec', startedAt: Date.now() - 1000, bootAt: null,
      sessions: { [agent]: { name: 'x', pid: null, agent: 'claude', promptedAt: now - 60000, deliveredAt: now - 59000, answeredAt: now - 58000, tries: 1, asks: 1, answer: 'later', answerAt: now - 57000, until: now - 1000 } },
    };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold } })).status()).toBe(200);
    await until(async () => { const v = await verdictOf(agent); return v?.promptedAt > now && v.answer === null; }, 'the session to be asked again');
    expect(await verdictOf(agent)).toMatchObject({ state: 'answering', answer: null, answeredAt: null });
    await until(async () => (await scrollbackOf(agent)).includes('A question, not an order'), 'the second question in the terminal');
  });

  test('#407: a "later" that is not due yet is NOT asked again', async () => {
    const { agent } = await idleAgent('notyet');
    const now = Date.now();
    const hold = {
      reason: 'notyet spec', startedAt: Date.now() - 1000, bootAt: null,
      sessions: { [agent]: { name: 'x', pid: null, agent: 'claude', promptedAt: now - 60000, deliveredAt: now - 59000, answeredAt: now - 58000, tries: 1, asks: 1, answer: 'later', answerAt: now - 57000, until: now + 3600000 } },
    };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold } })).status()).toBe(200);
    await new Promise((r) => setTimeout(r, 7000));
    expect(await verdictOf(agent)).toMatchObject({ state: 'deferred', promptedAt: now - 60000 });
    expect(await scrollbackOf(agent)).not.toContain('A question, not an order');
  });

  test('#407: cancel tells every session the hold had asked that the restart is off - when it is idle', async () => {
    const { agent } = await idleAgent('off-idle');
    const busy = await make(`maint-off-busy-${Date.now()}`, { agent: 'claude', autoCommand: LAUNCH });
    await until(async () => (await rowOf(busy))?.agentReady === true, 'the busy agent to be ready');
    const conv = crypto.randomUUID();
    expect(await hook(busy, 'UserPromptSubmit', { session_id: conv, prompt: 'long job' })).toBe(200);
    await until(async () => (await rowOf(busy))?.status === 'working', 'the agent to be working');
    // Idle at its composer, so only the hold's own "never asked" can keep it from the notice.
    const { agent: never } = await idleAgent('off-never');
    const now = Date.now();
    const entry = (over = {}) => ({ name: 'x', pid: null, agent: 'claude', promptedAt: now - 5000, deliveredAt: null, answeredAt: null, tries: 1, asks: 1, answer: null, ...over });
    const hold = {
      reason: 'off spec', startedAt: Date.now() - 1000, bootAt: null,
      sessions: { [agent]: entry({ answer: 'no' }), [busy]: entry(), [never]: entry({ promptedAt: null, tries: 3 }) }, // tries spent: the tick will not ask it
    };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold } })).status()).toBe(200);
    expect(await (await ctx.delete('/api/maintenance')).json()).toMatchObject({ ok: true, cancelled: true });
    // A second cancel finds no hold and must not wipe the notices still owed.
    expect(await (await ctx.delete('/api/maintenance')).json()).toMatchObject({ ok: true, cancelled: false });
    // The idle session hears it; the working one is not interrupted...
    await until(async () => (await scrollbackOf(agent)).includes('is called off'), 'the called-off notice in the idle session');
    await new Promise((r) => setTimeout(r, 4000));
    expect(await scrollbackOf(busy)).not.toContain('is called off');
    // ...but gets it as soon as its turn ends. The session the hold never asked hears nothing.
    expect(await hook(busy, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await scrollbackOf(busy)).includes('is called off'), 'the called-off notice once the turn ended');
    expect(await scrollbackOf(never)).not.toContain('is called off');
    expect(await scrollbackOf(agent)).not.toContain('The machine is back');
  });

  test('#407: an agent that appears while the hold is on is tracked and asked - never ready unasked', async () => {
    const { agent } = await idleAgent('late');
    // A hold whose session list missed this agent (made between the refusal check and the list).
    const hold = { reason: 'late spec', startedAt: Date.now() - 1000, bootAt: null, sessions: {} };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold } })).status()).toBe(200);
    const first = await status();
    expect(first.safeToRestart).toBe(false);
    expect(first.sessions.find((v) => v.id === agent).state).not.toBe('ready');
    await until(async () => { const v = await verdictOf(agent); return v && !v.untracked && v.promptedAt; }, 'the tick to track and ask it');
    expect((await status()).safeToRestart).toBe(false);
    await until(async () => (await scrollbackOf(agent)).includes('A question, not an order'), 'the question in its terminal');
  });

  test('#406: a hold over NO sessions clears when it was made against another worker, and stays against this one', async () => {
    // What a cold restart leaves behind on an empty machine: a hold recorded against a
    // worker that is not the one answering now. No session can vote, bootAt is null.
    const old = { reason: 'empty spec', startedAt: Date.now() - 60000, bootAt: null, worker: { pid: 1, startedAt: 1 }, sessions: {} };
    expect((await ctx.post('/api/test/maintenance-state', { data: { hold: old } })).status()).toBe(200);
    await until(async () => (await status()).hold === null, 'the hold of another worker to clear itself');
    // A hold made now by prepare records THIS worker: ticks and status reads leave it alone.
    expect((await ctx.post('/api/maintenance/prepare', { data: { reason: 'same worker spec' } })).status()).toBe(200);
    await new Promise((r) => setTimeout(r, 7000));
    expect((await status()).hold).toMatchObject({ reason: 'same worker spec' });
  });

  test('#410: a yes still running work after NUDGE_AFTER_MS is asked about it ONCE, and status says what and since when', async () => {
    // Real work under the PTY: the launch leaves a NATIVE program running behind the prompt.
    // (An MSYS one like `sleep` is orphaned out of the Windows tree - its forked parent exits
    // on exec - so the process snapshot cannot see it; a native one keeps a bash stub above it.)
    const agent = await make(`maint-nudge-${Date.now()}`, { agent: 'claude', autoCommand: `${LAUNCH}; ping -n 120 127.0.0.1 > /dev/null &` });
    await until(async () => (await rowOf(agent))?.agentReady === true, 'the agent to be ready');
    const conv = crypto.randomUUID();
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await rowOf(agent))?.status === 'idle', 'the agent to go idle');
    // Said yes and its turn ended.
    const now = Date.now();
    const entry = { name: 'x', pid: null, agent: 'claude', promptedAt: now - 590000, deliveredAt: now - 589000, answeredAt: now - 580000, tries: 1, asks: 1, answer: 'yes', answerAt: now - 585000 };
    const setHold = (over) => ctx.post('/api/test/maintenance-state', { data: { hold: { reason: 'nudge spec', startedAt: now - 1000, bootAt: null, sessions: { [agent]: { ...entry, ...over } } } } });
    expect((await setHold({})).status()).toBe(200);
    // The tick stamps busySince once the process snapshot shows the work (a snapshot taken
    // before it started reads empty, and clears it). #440: wait for THE PING, not for any
    // busy: a snapshot is served for its TTL, and one taken while the login shell drew its
    // first prompt - before the launch started ping - shows only the prompt's own
    // `$(__git_ps1)` subshells, so it reads busy with git.exe.
    const PING = /^said yes, but still running: ping\.exe pid \d+ since \d\d:\d\d/i;
    await untilVerdict(agent, (r) => r.state === 'busy' && r.busySince && PING.test(r.why), 'the ping to be seen', 45000);
    expect((await verdictOf(agent)).nudgedAt).toBeNull(); // seen just now: not yet
    // Backdate it past NUDGE_AFTER_MS: the next tick asks.
    expect((await setHold({ busySince: now - 400000 })).status()).toBe(200);
    const asked = await untilVerdict(agent, (r) => r.nudgedAt, 'the follow-up', 30000);
    // busySince is asserted HERE, before the hooks: the UserPromptSubmit below makes the row
    // `working` until its Stop lands, and a tick in that window reads no work and clears
    // busySince (noteWork), so after the hooks it may be re-stamped to a fresh time.
    expect(asked).toMatchObject({ state: 'busy', busySince: now - 400000 });
    // Matched before column 80: the echoed line wraps past it.
    await until(async () => (await scrollbackOf(agent)).includes('Restart (nudge spec): you said yes, but'), 'the follow-up in the terminal');
    // The agent takes it (its own tagged UserPromptSubmit), and its turn ends. Delivered
    // BEFORE any further wait (#440): the worker's submit window is 8 s, and a follow-up not
    // confirmed inside it is typed again - which this spec would then count as a second one.
    expect(await hook(agent, 'UserPromptSubmit', { session_id: conv, prompt: `${TAG} Restart (nudge spec): you said yes` })).toBe(200);
    expect(await hook(agent, 'Stop', { session_id: conv })).toBe(200);
    await until(async () => (await rowOf(agent))?.status === 'idle', 'the agent to go idle again');
    // The follow-up is TYPED, so the shell redraws its prompt, and a snapshot taken during
    // that redraw lists the prompt's subshells beside the ping's (#440). The verdict is
    // rebuilt from each fresh snapshot, so it names the ping again within one TTL.
    const v = await untilVerdict(agent, (r) => PING.test(r.why), 'status to name the ping after the follow-up', 30000);
    expect(v.state).toBe('busy');
    expect(v.why).toMatch(/^said yes, but still running: ping\.exe pid \d+ since \d\d:\d\d; asked about it at \d\d:\d\d$/i);
    // Still busy, idle at its composer, several ticks and past the unconfirmed window: never a second one.
    await new Promise((r) => setTimeout(r, 10000));
    const sb = await scrollbackOf(agent);
    const typed = sb.split('Restart (nudge spec): you said yes, but').length - 1;
    expect(typed, `follow-up typed ${typed} times; last verdict: ${JSON.stringify(await verdictOf(agent))}`).toBe(1);
    expect(await verdictOf(agent)).toMatchObject({ state: 'busy', answer: 'yes' });
  });

  test('the CLI drives the same routes, and its exit code is the answer', async () => {
    const { spawnSync } = require('child_process');
    const path = require('path');
    // The CLI authenticates to the local server with a token from its api-tokens file -
    // the suite's own store (WT_API_TOKENS_FILE), so mint one there.
    expect((await ctx.post('/api/cluster/client-token', { data: { label: 'maint-cli-spec' } })).status()).toBe(200);
    const cli = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'wt-maintenance.js'), ...a], {
      encoding: 'utf8', env: { ...process.env, WT_SESSION_PORT: new URL(BASE).port },
    });
    let r = cli('status');
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('no restart hold');
    expect(cli('prepare').status).toBe(2); // a reason is required
    r = cli('prepare', 'cli', 'spec');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('restart hold "cli spec"');
    r = cli('status', '--json');
    expect([0, 1]).toContain(r.status);
    expect(JSON.parse(r.stdout).hold.reason).toBe('cli spec');
    r = cli('cancel');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('restart hold cancelled');
    expect((await status()).hold).toBeNull();
  });

  test('the routes are behind auth', async () => {
    const anon = await pwRequest.newContext({ baseURL: BASE });
    expect((await anon.get('/api/maintenance/status')).status()).toBe(401);
    expect((await anon.post('/api/maintenance/prepare', { data: { reason: 'x' } })).status()).toBe(401);
    expect((await anon.delete('/api/maintenance')).status()).toBe(401);
    await anon.dispose();
  });
});
