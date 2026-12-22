// @ts-check
// #659 - a new session's first prompt is typed by the SERVER once the agent can take it.
//
// A prompt too long for the 500-character launch command (#650) used to be pasted into the app's
// compose bar for the person to send. Now the companion sends it as `firstPrompt` on
// POST /api/sessions; the server holds it and types it (one line + CR) when the worker reports the
// agent ready (#147/#404) AND the agent's process is seen under the session - never before: a
// prompt written at the shell goes to bash, where it would run as a command.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { authCtx, emptyCwd } = require('./test-helpers');
const lib = require('../lib/first-prompt');

test.describe('lib/first-prompt', () => {
  test('firstPromptOf: absent or blank is no prompt; control characters become spaces', () => {
    for (const none of [undefined, null, '', '   ', '\n\t']) expect(lib.firstPromptOf(none)).toEqual({ ok: true, text: null });
    expect(lib.firstPromptOf('  line one\nline two\ttab  ')).toEqual({ ok: true, text: 'line one line two tab' });
    // C1 (U+009B is a one-byte CSI) and the Unicode line separators too.
    expect(lib.firstPromptOf(`a${String.fromCodePoint(0x9b)}201~b${String.fromCodePoint(0x2028)}c`)).toEqual({ ok: true, text: 'a 201~b c' });
    expect(lib.firstPromptOf('שלום world')).toEqual({ ok: true, text: 'שלום world' });
    // A leading `!` would switch Claude's composer to its bash mode.
    expect(lib.firstPromptOf('!rm -rf x')).toEqual({ ok: true, text: ' !rm -rf x' });
  });

  test('firstPromptOf: refused, never cut, past the limit or when not a string', () => {
    expect(lib.firstPromptOf('x'.repeat(lib.FIRST_PROMPT_MAX)).ok).toBe(true);
    const over = lib.firstPromptOf('x'.repeat(lib.FIRST_PROMPT_MAX + 1));
    expect(over.ok).toBe(false);
    expect(over.error).toContain(String(lib.FIRST_PROMPT_MAX));
    for (const bad of [42, true, {}, ['a']]) expect(lib.firstPromptOf(bad).ok).toBe(false);
  });

  test('firstPromptStep: types only when every gate is clear; each gate alone holds it', () => {
    const held = { text: 'go', at: 1000 };
    const clear = { now: 2000, draft: false, agentRunning: true, frozen: false, hold: false };
    expect(lib.firstPromptStep(held, { agentReady: true }, clear)).toBe('type');
    expect(lib.firstPromptStep(held, {}, clear)).toBe('type'); // no field: the worker's default, ready
    expect(lib.firstPromptStep(held, { agentReady: false }, clear)).toBe('wait');
    // Ready by the worker's 45 s ceiling, but no agent process: bash is at the prompt.
    for (const running of [false, undefined, null]) expect(lib.firstPromptStep(held, {}, { ...clear, agentRunning: running })).toBe('wait');
    for (const k of ['draft', 'frozen', 'hold']) expect(lib.firstPromptStep(held, {}, { ...clear, [k]: true }), k).toBe('wait');
    for (const k of ['blockedPrompt', 'inMenu', 'compacting']) expect(lib.firstPromptStep(held, { [k]: true }, clear), k).toBe('wait');
  });

  test('firstPromptStep: dropped when the session is gone, or stale with no selector waiting', () => {
    const held = { text: 'go', at: 1000 };
    const late = { now: held.at + lib.FIRST_PROMPT_WAIT_MS + 1, draft: false, agentRunning: false, frozen: false, hold: false };
    expect(lib.firstPromptStep(held, null, { ...late, now: 2000 })).toBe('drop');
    expect(lib.firstPromptStep(held, { agentReady: false }, late)).toBe('drop');
    // #763: our own hold or freeze is no sign that the agent failed, however long it lasts.
    for (const k of ['frozen', 'hold']) expect(lib.firstPromptStep(held, { agentReady: true }, { ...late, [k]: true }), k).toBe('wait');
    // A folder-trust selector still waits for the person: the prompt waits with it.
    expect(lib.firstPromptStep(held, { agentReady: false, blockedPrompt: { kind: 'trust' } }, late)).toBe('wait');
  });

  test('keptPrompts: only well-formed entries come back from disk', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const kept = lib.keptPrompts({ [id]: { text: 'go', at: 5 }, bad: { text: 'x', at: 1 }, [id.replace('1', '9')]: { text: '', at: 1 } }, (k) => k.length === 36);
    expect([...kept]).toEqual([[id, { text: 'go', at: 5 }]]);
    for (const junk of [null, [], 'x', 3]) expect(lib.keptPrompts(junk, () => true).size).toBe(0);
  });
});

test.describe('POST /api/sessions firstPrompt (#659)', () => {
  test('refused with nothing to tell ready, when too long, or when not a string', async () => {
    const ctx = await authCtx();
    try {
      const cwd = emptyCwd('fp659-refuse');
      const name = (k) => `fp659-${k}-${Date.now()}`;
      // A plain shell; Codex (no readiness marker: "ready" from birth); Claude with no command at all.
      for (const data of [{ autoCommand: 'echo hi' }, { agent: 'codex', autoCommand: 'codex' }, { agent: 'claude', autoCommand: ' ' }]) {
        const r = await ctx.post('/api/sessions', { data: { name: name('nope'), cwd, firstPrompt: 'go', ...data } });
        expect(r.status(), JSON.stringify(data)).toBe(400);
        expect((await r.json()).error).toContain('firstPrompt');
      }
      const long = await ctx.post('/api/sessions', { data: { name: name('long'), cwd, agent: 'claude', autoCommand: 'echo hi', firstPrompt: 'x'.repeat(lib.FIRST_PROMPT_MAX + 1) } });
      expect(long.status()).toBe(400);
      const notString = await ctx.post('/api/sessions', { data: { name: name('num'), cwd, agent: 'claude', autoCommand: 'echo hi', firstPrompt: 7 } });
      expect(notString.status()).toBe(400);
    } finally { await ctx.dispose(); }
  });

  test('a session created without one says nothing about it', async () => {
    const ctx = await authCtx();
    try {
      const r = await ctx.post('/api/sessions', { data: { name: `fp659-none-${Date.now()}`, cwd: emptyCwd('fp659-none'), agent: 'claude', autoCommand: 'echo hi' } });
      expect(r.status()).toBe(200);
      const body = await r.json();
      expect(body.firstPrompt).toBeUndefined();
      await ctx.delete(`/api/sessions/${body.id}`);
    } finally { await ctx.dispose(); }
  });

  test('typed only once the agent is ready AND its process is seen, and submitted', async () => {
    const ctx = await authCtx();
    const cwd = emptyCwd('fp659-typed');
    const got = path.join(cwd, 'got.txt');
    // A stand-in for Claude: up 3 s after launch, it draws the composer marker (U+276F U+00A0)
    // and the startup query that settles it (#404), then reads ONE submitted line.
    const launch = "sleep 3; printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; IFS= read -r line; printf 'GOT[%s]' \"$line\" > got.txt";
    // Longer than the launch command could carry, over the worker's 512-byte bracketing (#213),
    // with a newline and Hebrew: it arrives as one line.
    const prompt = `${'please do the long task '.repeat(30)}\nשלום and the end`;
    let id = null;
    try {
      const r = await ctx.post('/api/sessions', { data: { name: `fp659-typed-${Date.now()}`, cwd, agent: 'claude', autoCommand: launch, firstPrompt: prompt } });
      expect(r.status(), await r.text()).toBe(200);
      const body = await r.json();
      id = body.id;
      expect(body.firstPrompt).toBe('queued');
      expect(body.agentReady).toBe(false);
      // The marker is drawn (ready), but no agent process is seen under the session: nothing is typed.
      await ctx.post('/api/test/agent-process', { data: { id, found: false } });
      await expect.poll(async () => (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === id)?.agentReady,
        { timeout: 20000, message: 'the stand-in reads ready' }).toBe(true);
      await new Promise((res) => setTimeout(res, 3000));
      expect(fs.existsSync(got), 'typed with no agent process seen').toBe(false);
      // Its process is seen: the prompt is typed and submitted.
      await ctx.post('/api/test/agent-process', { data: { id, found: true } });
      await expect.poll(() => fs.existsSync(got), { timeout: 20000, message: 'the stand-in received a submitted line' }).toBe(true);
      // eslint-disable-next-line no-control-regex
      const line = fs.readFileSync(got, 'utf8').replace(/\x1b\[20[01]~/g, '');
      expect(line).toBe(`GOT[${lib.firstPromptOf(prompt).text}]`);
      // Never before ready: on screen, the typed words come AFTER the marker.
      const screen = (await (await ctx.get(`/api/sessions/${id}/scrollback`)).json()).data;
      const marker = screen.indexOf('\u276f\u00a0 ready');
      expect(marker).toBeGreaterThanOrEqual(0);
      expect(screen.indexOf('please do the long task')).toBeGreaterThan(marker);
    } finally {
      if (id) {
        await ctx.post('/api/test/agent-process', { data: { id, found: null } });
        await ctx.delete(`/api/sessions/${id}`);
      }
      await ctx.dispose();
    }
  });
});
