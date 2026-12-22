// #821 - the Duet bridge's Claude runs with its own config dir, so its conversations are not under
// the host's ~/.claude/projects. The server refused them, /transcript was a 404, and the app hid the
// Chat view of the bridge session. An isolated server hosts a made-up bridge here.
const { test, expect } = require('@playwright/test');
const { startServer, bearer } = require('./supervisor-rig');
const { claudeProjectDirName } = require('../lib/transcript');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

test.describe('the Duet bridge conversation in the chat view', () => {
  test.setTimeout(120000);
  let dir; let bridge; let claudeHome; let srv; let ctx;
  const made = [];

  const lines = (text) => [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello bridge' }] }, timestamp: '2026-12-22T06:00:00Z' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, timestamp: '2026-12-22T06:00:01Z' },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  /** A conversation [conv] the bridge's claude wrote for the bridge folder. */
  function converse(conv, text) {
    const d = path.join(claudeHome, 'projects', claudeProjectDirName(bridge));
    fs.mkdirSync(d, { recursive: true });
    const file = path.join(d, `${conv}.jsonl`);
    fs.writeFileSync(file, lines(text));
    return file;
  }
  /** Its name is its own: the same name + folder inside 2 s is a 409 (the dedup window). */
  async function session(extra = {}) {
    const r = await ctx.post('/api/sessions', { data: { name: `Bridge ${made.length + 1}`, cwd: bridge, agent: 'claude', ...extra } });
    expect(r.status(), await r.text()).toBe(200);
    const { id } = await r.json();
    made.push(id);
    return id;
  }
  async function hook(id, data) {
    const r = await ctx.post('/api/hook', { headers: { 'X-WT-Session-ID': id }, data: { hook_event_name: 'UserPromptSubmit', prompt: 'hello bridge', ...data } });
    expect(r.status(), await r.text()).toBe(200);
  }

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-821-'));
    bridge = path.join(dir, 'bridge');
    claudeHome = path.join(bridge, 'claude-home');
    fs.mkdirSync(claudeHome, { recursive: true });
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'rig-821', claudeHome: home }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: '821-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    srv = await startServer(dir, 17800 + Math.floor(Math.random() * 40), '821', { WT_BRIDGE_HOME: bridge });
    ctx = await bearer(srv.base, token);
  });
  test.afterAll(async () => {
    if (ctx) {
      for (const id of made) await ctx.delete(`/api/sessions/${id}`).catch(() => {});
      await ctx.dispose();
    }
    if (srv) await srv.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a hook that names the bridge\'s transcript makes it readable', async () => {
    const conv = crypto.randomUUID();
    const file = converse(conv, 'answer by hook');
    const id = await session();
    expect((await ctx.get(`/api/sessions/${id}/transcript`)).status()).toBe(404); // nothing known yet
    await hook(id, { session_id: conv, transcript_path: file });
    const r = await ctx.get(`/api/sessions/${id}/transcript`);
    expect(r.status()).toBe(200);
    expect(await r.text()).toContain('answer by hook');
  });

  test('with only the conversation id known (as after a server restart) it is still found', async () => {
    const conv = crypto.randomUUID();
    converse(conv, 'answer by id');
    const id = await session();
    await hook(id, { session_id: conv }); // the worker keeps the id; no path was ever stashed
    const r = await ctx.get(`/api/sessions/${id}/transcript`);
    expect(r.status()).toBe(200);
    expect(await r.text()).toContain('answer by id');
  });

  test('nothing else in the bridge folder becomes a transcript', async () => {
    for (const file of [path.join(claudeHome, 'history.jsonl'), path.join(bridge, 'x.jsonl'), path.join(claudeHome, 'projects-x', 'y.jsonl')]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, lines('must stay private'));
      const id = await session();
      await hook(id, { transcript_path: file });
      expect((await ctx.get(`/api/sessions/${id}/transcript`)).status(), path.relative(dir, file)).toBe(404);
    }
  });

  // Reading the transcript also reads its background work: a wait that the bridge's last process left
  // behind has no end in the file, and nobody is asked about a service session.
  test('a wait the bridge left unfinished does not hold a restart', async () => {
    const conv = crypto.randomUUID();
    const file = converse(conv, 'waiting');
    const at = new Date().toISOString();
    fs.appendFileSync(file, [
      { timestamp: at, message: { content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__wt__wt_wait', input: { ids: ['x'] } }] } },
      { timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text',
        text: 'MCP tool "wt/wt_wait" is still running after 120s. It was moved to the background as task k7abc and keeps running; you\'ll receive a notification with the result when it completes.' }] }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const id = await session({ service: 'duet-bridge' });
    await hook(id, { session_id: conv, transcript_path: file });
    await hook(id, { hook_event_name: 'Stop', session_id: conv });
    const row = async () => (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === id);
    await expect.poll(async () => ((await row()).backgroundTasks || []).map((t) => t.kind), { timeout: 20000 }).toEqual(['mcp']); // it IS seen as running
    expect((await ctx.post('/api/maintenance/prepare', { data: { reason: 'spec 821' } })).status()).toBe(200);
    const verdict = async () => { const v = (await (await ctx.get('/api/maintenance/status')).json()).sessions.find((s) => s.id === id); return v && `${v.state}: ${v.why}`; };
    await expect.poll(verdict, { timeout: 40000 }).toMatch(/^ready: service session/);
  });
});
