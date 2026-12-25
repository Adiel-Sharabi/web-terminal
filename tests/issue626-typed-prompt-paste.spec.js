// @ts-check
// #626 - a prompt the SERVER types (hand-off, check-in, restart hold, gated prompt) goes as a
// bracketed paste. The worker writes the CR `submit.gapMs` after the text, but a Claude that is
// not reading for longer than that takes both in one read, and the CR becomes a newline in its
// composer: no turn. Measured with scripts/rig/probe-stalled-cr.js: a stalled reader keeps the
// words unsent 3/3 plain, and submits 3/3 bracketed.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');
const { typedPromptFrame } = require('../lib/submit-frames');
const agents = require('../lib/agents');

const ESC = String.fromCodePoint(0x1b);
const CR = String.fromCodePoint(0x0d);
const open = `${ESC}[200~`;
const close = `${ESC}[201~`;
const frame = (text, agent) => typedPromptFrame(text, agents.submitPolicy(agent)).toString('utf8');

test.describe('#626 the frame', () => {
  test('claude: a short one-line prompt is bracketed, its CR outside the paste', () => {
    expect(frame('[web-terminal hand-off] carry on', 'claude')).toBe(`${open}[web-terminal hand-off] carry on${close}${CR}`);
  });
  test('newlines are folded to spaces first', () => {
    expect(frame('one\r\ntwo\nthree', 'claude')).toBe(`${open}one two three${close}${CR}`);
  });
  test('an agent with no measured bracketed paste gets the plain line', () => {
    expect(frame('hello there', 'codex')).toBe(`hello there${CR}`);
    expect(frame('hello there', null)).toBe(`hello there${CR}`);
  });
  test('a slash command stays plain: unmeasured as a paste, and the submit watch must see it is one (#179)', () => {
    expect(frame('/compact now', 'claude')).toBe(`/compact now${CR}`);
  });
  test('a body holding ESC is written as is, never wrapped or sanitised', () => {
    expect(frame(`a${ESC}b`, 'claude')).toBe(`a${ESC}b${CR}`);
  });
});

test('#626 every server prompt names the target agent', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const calls = src.split('\n').filter((l) => l.includes('typePrompt(') && !l.includes('function typePrompt'));
  expect(calls.length).toBeGreaterThanOrEqual(7);
  for (const l of calls) expect(l).toMatch(/typePrompt\([\w.]+, \w+\.agent, /);
});

test.describe('#626 the server applies it', () => {
  test.setTimeout(90000);
  const CFG_FILE = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Claude's composer and settle query (#147/#404), then a reader that SHOWS the bytes it gets.
  const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude; stty raw -echo; cat -v";

  async function until(fn, what, ms = 30000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(300);
    }
  }
  async function hook(id, event, body) {
    const c = await pwRequest.newContext({ baseURL: BASE });
    const r = await c.post('/api/hook', { data: { hook_event_name: event, ...body },
      headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
    await c.dispose();
    return r.status();
  }

  test('the gated prompt reaches the terminal inside a bracketed paste', async () => {
    const ctx = await authCtx();
    const cfgBefore = fs.existsSync(CFG_FILE) ? fs.readFileSync(CFG_FILE, 'utf8') : null;
    let id = null;
    try {
      // As in supervisor-routes: the typing gate counts from the server's start.
      fs.writeFileSync(CFG_FILE, JSON.stringify({ ...(cfgBefore ? JSON.parse(cfgBefore) : {}), checkIn: { typingQuietMin: 0.01 } }, null, 2));
      await sleep(5500); // past LIVE_CONFIG_TTL
      const r = await ctx.post('/api/sessions', { data: { name: `p626-${crypto.randomUUID().slice(0, 8)}`, agent: 'claude', autoCommand: LAUNCH } });
      id = (await r.json()).id;
      await until(async () => (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === id)?.agentReady === true, 'ready');
      const conv = crypto.randomUUID();
      expect(await hook(id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' })).toBe(200);
      expect(await hook(id, 'Stop', { session_id: conv })).toBe(200);
      await until(async () => (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === id)?.status === 'idle', 'idle');
      await sleep(1000); // stty and cat are up
      const d = await ctx.post(`/api/sessions/${id}/prompt`, { data: { text: 'bracket me' } });
      expect(await d.json()).toEqual({ delivered: true });
      const seen = await until(async () => {
        const t = (await (await ctx.get(`/api/sessions/${id}/scrollback?limit=65536`)).json()).data;
        return t.includes('bracket me') && t.includes('^M') ? t : null;
      }, 'the prompt and its CR');
      expect(seen).toContain('^[[200~[web-terminal supervisor] bracket me^[[201~^M');
    } finally {
      if (id) await ctx.delete(`/api/sessions/${id}`).catch(() => {});
      fs.writeFileSync(CFG_FILE, cfgBefore === null ? '{}' : cfgBefore);
      await ctx.dispose();
      await sleep(5500);
    }
  });
});
