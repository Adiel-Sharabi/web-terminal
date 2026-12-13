// @ts-check
// #659 - a new session's first prompt is typed by the SERVER once the agent is ready.
//
// A prompt too long for the 500-character launch command (#650) used to be pasted into the app's
// compose bar for the person to send. Now the companion sends it as `firstPrompt` on
// POST /api/sessions; the server holds it and types it (one line + CR) when the worker reports the
// agent ready (#147/#404), never before - a prompt written at the shell goes to bash and is gone.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { authCtx, emptyCwd } = require('./test-helpers');
const lib = require('../lib/first-prompt');

test.describe('lib/first-prompt', () => {
  test('firstPromptOf: absent or blank is no prompt; control characters become spaces', () => {
    for (const none of [undefined, null, '', '   ', '\n\t']) expect(lib.firstPromptOf(none)).toEqual({ ok: true, text: null });
    expect(lib.firstPromptOf('  line one\nline two\ttab  ')).toEqual({ ok: true, text: 'line one line two tab' });
    expect(lib.firstPromptOf('שלום world')).toEqual({ ok: true, text: 'שלום world' });
  });

  test('firstPromptOf: refused, never cut, past the limit or when not a string', () => {
    expect(lib.firstPromptOf('x'.repeat(lib.FIRST_PROMPT_MAX)).ok).toBe(true);
    const over = lib.firstPromptOf('x'.repeat(lib.FIRST_PROMPT_MAX + 1));
    expect(over.ok).toBe(false);
    expect(over.error).toContain(String(lib.FIRST_PROMPT_MAX));
    for (const bad of [42, true, {}, ['a']]) expect(lib.firstPromptOf(bad).ok).toBe(false);
  });

  test('firstPromptStep: types only when ready and no draft; waits otherwise; drops a gone or stale one', () => {
    const held = { text: 'go', at: 1000 };
    const now = 2000;
    expect(lib.firstPromptStep(held, { agentReady: true }, { now, draft: false })).toBe('type');
    // A row without the field is ready (the worker's default for an undeclared agent).
    expect(lib.firstPromptStep(held, {}, { now, draft: false })).toBe('type');
    // Each gate alone holds it.
    expect(lib.firstPromptStep(held, { agentReady: false }, { now, draft: false })).toBe('wait');
    expect(lib.firstPromptStep(held, { agentReady: true }, { now, draft: true })).toBe('wait');
    expect(lib.firstPromptStep(held, null, { now, draft: false })).toBe('drop');
    expect(lib.firstPromptStep(held, { agentReady: false }, { now: held.at + lib.FIRST_PROMPT_WAIT_MS + 1, draft: false })).toBe('drop');
  });
});

test.describe('POST /api/sessions firstPrompt (#659)', () => {
  test('refused with no agent to wait for, when too long, or when not a string', async () => {
    const ctx = await authCtx();
    try {
      const cwd = emptyCwd('fp659-refuse');
      const noAgent = await ctx.post('/api/sessions', { data: { name: `fp659-shell-${Date.now()}`, cwd, autoCommand: 'echo hi', firstPrompt: 'go' } });
      expect(noAgent.status()).toBe(400);
      expect((await noAgent.json()).error).toContain('firstPrompt');
      const long = await ctx.post('/api/sessions', { data: { name: `fp659-long-${Date.now()}`, cwd, agent: 'claude', autoCommand: 'echo hi', firstPrompt: 'x'.repeat(lib.FIRST_PROMPT_MAX + 1) } });
      expect(long.status()).toBe(400);
      const notString = await ctx.post('/api/sessions', { data: { name: `fp659-num-${Date.now()}`, cwd, agent: 'claude', autoCommand: 'echo hi', firstPrompt: 7 } });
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

  test('typed after the agent is ready, never before, and submitted', async () => {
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
      await expect.poll(() => fs.existsSync(got), { timeout: 30000, message: 'the stand-in received a submitted line' }).toBe(true);
      // eslint-disable-next-line no-control-regex
      const line = fs.readFileSync(got, 'utf8').replace(/\x1b\[20[01]~/g, '');
      expect(line).toBe(`GOT[${lib.firstPromptOf(prompt).text}]`);
      // Never before ready: on screen, the typed words come AFTER the marker (a prompt typed
      // during the `sleep` would have been echoed before it).
      const screen = (await (await ctx.get(`/api/sessions/${id}/scrollback`)).json()).data;
      const marker = screen.indexOf('❯  ready');
      expect(marker).toBeGreaterThanOrEqual(0);
      expect(screen.indexOf('please do the long task')).toBeGreaterThan(marker);
    } finally {
      if (id) await ctx.delete(`/api/sessions/${id}`);
      await ctx.dispose();
    }
  });
});
