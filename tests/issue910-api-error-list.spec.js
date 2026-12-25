// @ts-check
// #910 - the session list carries the standing API error, as it carries `compacting`: the
// live /ws/notify frame is missed by an app that was away, so without it a badge stays
// after the recovery and an error that began meanwhile is never shown.
const { test, expect, request: pwRequest } = require('@playwright/test');

const BASE = 'http://127.0.0.1:17681';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(read, what, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

test('both session lists say a session is in an API error, and that one is not', async () => {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  await ctx.post('/login', { form: { user: 'testuser', password: 'testpass:colon' } });
  const made = [];
  try {
    const open = async (name) => {
      const r = await ctx.post('/api/sessions', { data: { name, agent: 'claude', autoCommand: 'echo claude-probe', probe: true } });
      expect(r.status()).toBe(200);
      const id = (await r.json()).id;
      made.push(id);
      // The sniff reads Claude sessions only (the launch command says so), and the line is
      // typed only once the launch has run.
      await until(async () => (await (await ctx.get(`/api/sessions/${id}/scrollback`)).text()).includes('claude-probe'), 'the launch');
      return id;
    };
    const rowIn = async (path, id) => {
      const body = await (await ctx.get(path)).json();
      return (Array.isArray(body) ? body : body.sessions).find((s) => s.id === id);
    };
    const failed = await open(`apierr-list-${Date.now()}`);
    const fine = await open(`apierr-list-fine-${Date.now()}`);
    // Built from parts so this file is not itself the line (#138).
    const line = ['API', 'Error:', '529', 'Overloaded.'].join(' ');
    const typed = await ctx.post(`/api/sessions/${failed}/answer`, { data: { frames: [{ keys: `echo ${line}\r`, delayMs: 0 }] } });
    expect(typed.status()).toBe(202);

    for (const path of ['/api/sessions', '/api/cluster/sessions']) {
      const row = await until(async () => {
        const r = await rowIn(path, failed);
        return r && r.apiError === true ? r : null;
      }, `the error on ${path}`);
      // The start only: a line split over two PTY chunks is kept cut short.
      expect(row.apiErrorText, path).toContain('API Error');
      // Said, not left out: an absent field reads as "an older server" to the app.
      const other = await rowIn(path, fine);
      expect(other.apiError, path).toBe(false);
      expect(other.apiErrorText, path).toBe('');
    }
  } finally {
    for (const id of made) await ctx.delete(`/api/sessions/${id}`);
    await ctx.dispose();
  }
});
