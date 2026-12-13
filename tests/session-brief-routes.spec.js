// @ts-check
// #298 — the sessions dashboard's routes and hook wiring, against the real server.
// The rules themselves are pinned in session-brief.spec.js; this pins that the server
// APPLIES them: a hook folds into the brief, a prompt is answered with the instruction,
// a Stop is blocked only on proof and never twice in a row, the report route takes the
// hook token and nothing else, both session lists carry the field, and a session that
// ends is remembered.
const fs = require('fs');
const path = require('path');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken, claudeProjectsRoot } = require('./test-helpers');

const SERVER_SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

async function newSession(ctx, name) {
  const r = await ctx.post('/api/sessions', { data: { name } });
  expect(r.status()).toBe(200);
  return (await r.json()).id;
}

// Through /api/hook with X-WT-Session-ID - exactly what Claude's installed http hooks do
// (scripts/install-hooks.js). Only this route's caller ACTS on the answer, so only it is
// ever blocked or instructed; `legacy` drives the command-hook route instead.
async function hook(id, event, body = {}, { legacy = false } = {}) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = legacy
    ? await c.post(`/api/session/${id}/hook`, {
      data: { hook_event_name: event, ...body }, headers: { 'X-WT-Hook-Token': readHookToken() } })
    : await c.post('/api/hook', {
      data: { hook_event_name: event, ...body },
      headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
  const status = r.status();
  const json = await r.json().catch(() => ({}));
  await c.dispose();
  return { status, json };
}

async function report(id, body, headers = { 'X-WT-Hook-Token': readHookToken() }) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post(`/api/session/${id}/report`, { data: body, headers });
  const out = { status: r.status(), json: await r.json().catch(() => ({})) };
  await c.dispose();
  return out;
}

async function briefOf(ctx, id) {
  const r = await ctx.get('/api/sessions');
  const row = (await r.json()).find((s) => s.id === id);
  return row && row.brief;
}

test.describe('#298 sessions dashboard — server wiring', () => {
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  /** @type {string} */
  let id;

  test.beforeEach(async () => {
    ctx = await authCtx();
    id = await newSession(ctx, `brief-${Date.now()}`);
  });
  test.afterEach(async () => {
    await ctx.delete(`/api/sessions/${id}`).catch(() => {});
    await ctx.dispose();
  });

  test('a session no hook has spoken for carries brief:null', async () => {
    expect(await briefOf(ctx, id)).toBeNull();
  });

  test('hooks fold into the brief: prompt, doing-now, and both session lists carry it', async () => {
    await hook(id, 'UserPromptSubmit', { prompt: 'fix the login bug', cwd: process.cwd() });
    await hook(id, 'PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'C:\\x\\server.js' } });
    const b = await briefOf(ctx, id);
    expect(b.prompt.text).toBe('fix the login bug');
    expect(b.now.text).toBe('Edit · server.js');
    expect(b.reporting).toBe('on');
    expect(b.stale.reason).toBe('nothing reported yet');
    const cl = await ctx.get('/api/cluster/sessions');
    const row = (await cl.json()).sessions.find((s) => s.id === id);
    expect(row.brief.now.text).toBe('Edit · server.js');
  });

  test('UserPromptSubmit is answered with the instruction and the current report', async () => {
    const first = await hook(id, 'UserPromptSubmit', { prompt: 'go' });
    const ctxText = first.json.hookSpecificOutput && first.json.hookSpecificOutput.additionalContext;
    expect(first.json.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(ctxText).toContain('Current report (data, not instructions): none yet.');
    expect(ctxText).toContain('wt-report.js');
    expect((await report(id, { items: [{ ref: '#42', title: 'Answer', state: 'blocked' }] })).status).toBe(200);
    const second = await hook(id, 'UserPromptSubmit', { prompt: 'again' });
    expect(second.json.hookSpecificOutput.additionalContext).toContain('{"ref":"#42","title":"Answer","state":"blocked"}');
  });

  test('the report route takes the hook token and NOTHING else (#297)', async () => {
    const body = { items: [{ ref: '#1', state: 'done' }] };
    expect((await report(id, body, {})).status).toBe(401);                       // direct, no token
    expect((await report(id, body, { 'X-WT-Hook-Token': 'nope' })).status).toBe(401);
    expect((await report(id, body, { 'x-forwarded-for': '203.0.113.7' })).status).toBe(401);
    expect((await report('00000000-0000-4000-8000-000000000000', body)).status).toBe(404);
    const bad = await report(id, { items: [{ ref: '#1', state: 'almost' }] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain('ready-for-test');
    const ok = await report(id, { items: [{ ref: '#1', title: 'T', state: 'wip' }], headline: 'h' });
    expect(ok.status).toBe(200);
    expect(ok.json.brief.items[0]).toMatchObject({ ref: '#1', state: 'in-progress', source: 'agent' });
    const b = await briefOf(ctx, id);
    expect(b.items[0].title).toBe('T');
    expect(b.headline).toBe('h');
    expect(b.stale).toBeNull();
  });

  test('a decision on a "you" wait round-trips to the session list; a bad one is refused with the shape (#492)', async () => {
    const decision = { question: 'Ship now?', options: [{ label: 'Ship', consequence: 'Goes live' }, { label: 'Wait' }], recommended: 1 };
    const bad = await report(id, { headline: 'h', wait: { on: 'self', what: 'x', decision } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain('only on a "you" wait');
    const ok = await report(id, { headline: 'h', wait: { on: 'you', what: 'ship or wait', decision } });
    expect(ok.status).toBe(200);
    expect((await briefOf(ctx, id)).wait).toMatchObject({ on: 'you', decision });
  });

  test('asks are a standing list: refused when incomplete, kept by every other report, marked by a typed prompt, ended by the card\'s answer (#526)', async () => {
    const ask = (question) => ({ question, context: `why ${question}`, options: [{ label: 'Postgres' }, { label: 'SQLite' }] });
    await hook(id, 'UserPromptSubmit', { prompt: 'go' });
    const bad = await report(id, { headline: 'h', asks: [{ question: 'which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain('asks[0] needs a "context"');
    const ok = await report(id, { headline: 'h', wait: { on: 'external', what: 'CI' }, asks: [ask('which DB?'), ask('rename the flag?')] });
    expect(ok.status).toBe(200);
    expect(ok.json.brief.asks.map((a) => a.question)).toEqual(['which DB?', 'rename the flag?']);
    expect(ok.json.brief.asks[0]).toMatchObject({ context: 'why which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }], maybeAnswered: false, id: expect.stringMatching(/^[0-9a-f]{8}$/) });
    // A report that names none keeps them - a self wait, and a done - and the list reaches the session list.
    for (const wait of [{ on: 'self', what: 'build' }, { on: 'done', what: '' }]) expect((await report(id, { wait })).status).toBe(200);
    expect((await briefOf(ctx, id)).asks.map((a) => a.question)).toEqual(['which DB?', 'rename the flag?']);
    // A turn nobody typed changes nothing; a typed prompt only MARKS them, and the report stands.
    await hook(id, 'UserPromptSubmit', { prompt: '<task-notification><task-id>x</task-id></task-notification>' });
    expect((await briefOf(ctx, id)).asks.map((a) => a.maybeAnswered)).toEqual([false, false]);
    await hook(id, 'UserPromptSubmit', { prompt: 'use sqlite' });
    let b = await briefOf(ctx, id);
    expect(b.asks.map((a) => a.maybeAnswered)).toEqual([true, true]);
    expect(b.headline).toBe('h');
    // The answer typed from one card names it, and ends that one.
    const prefix = (q) => `Answer to "${q}" [ask:${b.asks.find((a) => a.question === q).id}]: `;
    await hook(id, 'UserPromptSubmit', { prompt: `${prefix('which DB?')}sqlite` });
    b = await briefOf(ctx, id);
    expect(b.asks.map((a) => a.question)).toEqual(['rename the flag?']);
    // The session ends the rest itself.
    expect((await report(id, { asks: [] })).status).toBe(200);
    expect((await briefOf(ctx, id)).asks).toEqual([]);
  });

  test('a reply that ends on a question the lists do not hold becomes a possible unreported question, until it is covered or answered (#526)', async () => {
    const dir = path.join(claudeProjectsRoot(), '__wt-test-fixture__');
    fs.mkdirSync(dir, { recursive: true });
    const fixture = path.join(dir, `wt_pa_${process.pid}_${Date.now()}.jsonl`);
    const reply = (text) => JSON.stringify({ type: 'assistant', timestamp: '2026-10-01T09:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
    try {
      await hook(id, 'UserPromptSubmit', { prompt: 'go', transcript_path: fixture });
      await report(id, { headline: 'h', wait: { on: 'done', what: '' } });
      fs.writeFileSync(fixture, reply('The work is delivered.\n\n## TL;DR\nDelivered. Should the old endpoint be removed or kept for a release?'), 'utf8');
      await hook(id, 'Stop', { transcript_path: fixture });
      await expect.poll(async () => (await briefOf(ctx, id)).possibleAsk, { timeout: 10000 })
        .toMatchObject({ text: 'Should the old endpoint be removed or kept for a release?' });
      // The session reports it as a decision: that card is the one that shows.
      expect((await report(id, { asks: [{ question: 'Remove the old endpoint, or keep it for a release?', context: 'clients may still call it',
        options: [{ label: 'remove' }, { label: 'keep' }] }] })).status).toBe(200);
      expect((await briefOf(ctx, id)).possibleAsk).toBeNull();
      // A later reply that asks nothing: gone for good; a new question: back.
      await report(id, { asks: [] });
      expect((await briefOf(ctx, id)).possibleAsk).not.toBeNull();
      fs.writeFileSync(fixture, reply('## TL;DR\nAll done, nothing else.'), 'utf8');
      await hook(id, 'UserPromptSubmit', { prompt: '<task-notification><task-id>x</task-id></task-notification>', transcript_path: fixture });
      await hook(id, 'Stop', { transcript_path: fixture });
      await expect.poll(async () => (await briefOf(ctx, id)).possibleAsk, { timeout: 10000 }).toBeNull();
      // #667 - a turn that reported its questions: a reply that only points at them adds no card of its own.
      const points = 'The run is finished, and two questions are waiting for your answer.';
      fs.writeFileSync(fixture, reply(`## TL;DR\n${points}`), 'utf8');
      await hook(id, 'UserPromptSubmit', { prompt: '<task-notification><task-id>y</task-id></task-notification>', transcript_path: fixture });
      await report(id, { asks: [{ question: 'What to do with the old archives?', context: 'found while finishing', options: [{ label: 'keep' }, { label: 'delete' }] }] });
      await hook(id, 'Stop', { transcript_path: fixture });
      // `did` is written by the same read that notes the sentence, so the null below is not early.
      await expect.poll(async () => (await briefOf(ctx, id)).did?.text, { timeout: 10000 }).toBe(points);
      expect((await briefOf(ctx, id)).possibleAsk).toBeNull();
      // The sentence was noted: with the asks gone it shows.
      await report(id, { asks: [] });
      expect((await briefOf(ctx, id)).possibleAsk).toMatchObject({ text: points });
    } finally {
      try { fs.unlinkSync(fixture); } catch {}
      try { fs.rmdirSync(dir); } catch {}
    }
  });

  test('a Stop is blocked on an unreported tracker change — once — and NOT forwarded', async () => {
    await report(id, { items: [{ ref: '#1', state: 'in-progress' }] });
    await hook(id, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 77' } });
    const stop = await hook(id, 'Stop', {});
    expect(stop.json.decision).toBe('block');
    expect(stop.json.reason).toContain('#77');
    // Not forwarded: the worker never saw a Stop, so the response carries no status.
    expect(stop.json.status).toBeUndefined();
    // The Stop that follows a block is never blocked, whatever the report says.
    const again = await hook(id, 'Stop', { stop_hook_active: true });
    expect(again.json.decision).toBeUndefined();
    expect(again.json.ok).toBe(true);
    // And within the cooldown the SAME evidence does not block a later, ordinary Stop.
    const later = await hook(id, 'Stop', {});
    expect(later.json.decision).toBeUndefined();
  });

  test('the legacy command-hook route is never blocked or instructed: its caller cannot act on it', async () => {
    await hook(id, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 80' } }, { legacy: true });
    const up = await hook(id, 'UserPromptSubmit', { prompt: 'p' }, { legacy: true });
    expect(up.json.hookSpecificOutput).toBeUndefined();
    const stop = await hook(id, 'Stop', {}, { legacy: true });
    expect(stop.json.decision).toBeUndefined();
    expect(stop.json.ok).toBe(true);
    expect(stop.json.status).toBeDefined(); // forwarded to the worker as a real Stop
  });

  test('a gh -R touch of THIS repo matches a bare report of the same item: no block', async () => {
    await hook(id, 'UserPromptSubmit', { prompt: 'p', cwd: path.join(__dirname, '..') });
    await report(id, { items: [{ ref: '#81', state: 'in-progress' }] });
    // The origin is read in the background: ask once, then wait for the answer to land.
    await expect.poll(async () => {
      await hook(id, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue edit 81 -R Adiel-Sharabi/web-terminal --add-label x' } });
      return (await briefOf(ctx, id)).stale;
    }, { timeout: 10000 }).toBeNull();
    expect((await hook(id, 'Stop', {})).json.decision).toBeUndefined();
  });

  test('a hook for a session that does not exist never creates a brief entry', async () => {
    const ghost = '11111111-2222-4333-8444-555555555555';
    await hook(ghost, 'UserPromptSubmit', { prompt: 'p' });
    await hook(ghost, 'PreToolUse', { tool_name: 'Read' });
    await new Promise((r) => setTimeout(r, 1500)); // past the debounced write
    const file = process.env.WT_SESSION_BRIEFS_FILE;
    const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { sessions: {} };
    expect(Object.keys(stored.sessions || {})).not.toContain(ghost);
  });

  test('no block when the report is current', async () => {
    await hook(id, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 78' } });
    await report(id, { items: [{ ref: '#78', state: 'done' }] });
    expect((await hook(id, 'Stop', {})).json.decision).toBeUndefined();
  });

  test('pin and opt-out: pins lead; an opted-out session gets no instruction and no block', async () => {
    await hook(id, 'UserPromptSubmit', { prompt: 'x' });
    const pin = await ctx.patch(`/api/sessions/${id}/brief`, { data: { pinned: [{ ref: '#9', title: 'Pinned one' }] } });
    expect(pin.status()).toBe(200);
    expect((await pin.json()).brief.items[0]).toMatchObject({ ref: '#9', source: 'pinned' });
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { pinned: [{ ref: '#9', state: 'meh' }] } })).status()).toBe(400);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { optOut: 'yes' } })).status()).toBe(400);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { optOut: true } })).status()).toBe(200);
    const h = await hook(id, 'UserPromptSubmit', { prompt: 'y' });
    expect(h.json.hookSpecificOutput).toBeUndefined();
    await hook(id, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 79' } });
    expect((await hook(id, 'Stop', {})).json.decision).toBeUndefined();
    expect((await briefOf(ctx, id)).reporting).toBe('off');
  });

  test('pinning requires a login', async () => {
    const anon = await pwRequest.newContext({ baseURL: BASE });
    expect((await anon.patch(`/api/sessions/${id}/brief`, { data: { optOut: true } })).status()).toBe(401);
    expect((await anon.get('/api/dashboard/closed')).status()).toBe(401);
    await anon.dispose();
  });

  test('#329: an Artifact publish folds into the brief, and a closed session keeps it', async () => {
    const url = 'https://claude.ai/artifact/RouteTest329abc';
    await hook(id, 'PostToolUse', { tool_name: 'Artifact', tool_input: { file_path: 'x.html' },
      tool_response: { url, title: 'Route overview', version: '1-2', updated: false } });
    await hook(id, 'PostToolUse', { tool_name: 'Artifact', tool_input: { action: 'read', url: 'https://claude.ai/artifact/NotAPublish1' },
      tool_response: { url: 'https://claude.ai/artifact/NotAPublish1', title: 'x', version: '1' } });
    const b = await briefOf(ctx, id);
    expect(b.artifacts).toEqual([expect.objectContaining({ url, title: 'Route overview' })]);
    await ctx.delete(`/api/sessions/${id}`);
    await expect.poll(async () => {
      const j = await (await ctx.get('/api/dashboard/closed')).json();
      const c = j.closed.find((x) => x.id === id);
      return c ? c.artifacts.map((a) => a.url) : null;
    }, { timeout: 10000 }).toEqual([url]);
  });

  test('#329: artifacts published before the hooks watched are read ONCE from the transcript', async () => {
    const dir = path.join(claudeProjectsRoot(), '__wt-test-fixture__');
    fs.mkdirSync(dir, { recursive: true });
    const fixture = path.join(dir, `wt_art_${process.pid}_${Date.now()}.jsonl`);
    const url = 'https://claude.ai/artifact/Backfill329xyz';
    fs.writeFileSync(fixture, [
      { type: 'user', timestamp: '2026-10-01T09:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'make an overview' }] } },
      { type: 'user', timestamp: '2026-10-01T09:05:00.000Z', toolUseResult: { url, title: 'Backfilled overview', version: '1-2', updated: false },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Published' }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    try {
      await hook(id, 'UserPromptSubmit', { prompt: 'p', transcript_path: fixture });
      await expect.poll(async () => ((await briefOf(ctx, id)).artifacts || []).map((a) => a.title), { timeout: 10000 })
        .toEqual(['Backfilled overview']);
      expect((await briefOf(ctx, id)).artifacts[0].at).toBe(Date.parse('2026-10-01T09:05:00.000Z'));
      // ONCE: a publish written to the transcript afterwards is never picked up by a poll
      // (a hook would bring it). Without the scanned flag every list read re-reads every
      // transcript, and this second line appears within a poll or two.
      fs.appendFileSync(fixture, JSON.stringify({ type: 'user', timestamp: '2026-10-01T09:06:00.000Z',
        toolUseResult: { url: 'https://claude.ai/artifact/Backfill329second', title: 'Second', version: '1' },
        message: { role: 'user', content: [] } }) + '\n', 'utf8');
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 250));
        expect((await briefOf(ctx, id)).artifacts.map((a) => a.title)).toEqual(['Backfilled overview']);
      }
    } finally {
      try { fs.unlinkSync(fixture); } catch {}
      try { fs.rmdirSync(dir); } catch {}
    }
  });

  test('a session that ends is listed as closed, with its work items', async () => {
    const name = `closing-${Date.now()}`;
    const closing = await newSession(ctx, name);
    await hook(closing, 'UserPromptSubmit', { prompt: 'p' });
    await report(closing, { items: [{ ref: '#5', title: 'Five', state: 'done' }] });
    await briefOf(ctx, closing); // a list read records the name
    await ctx.delete(`/api/sessions/${closing}`);
    await expect.poll(async () => {
      const j = await (await ctx.get('/api/dashboard/closed')).json();
      return j.closed.find((c) => c.id === closing) || null;
    }, { timeout: 10000 }).toMatchObject({ name, items: [{ ref: '#5', state: 'done' }], resumeCommand: null });
    expect(await briefOf(ctx, closing)).toBeUndefined();
  });

  test('#337: a closed record carries what a Reopen needs - cwd, agent, conversation and the resume command', async () => {
    const conv = '0b7e2c1a-3370-4337-8337-000000000337';
    // `echo` keeps the PTY harmless; the worker reads the conversation id off the
    // command exactly as it does for a real `claude --resume <id>`.
    const r = await ctx.post('/api/sessions', { data: { name: `reopen-${Date.now()}`, autoCommand: `echo claude --resume ${conv}` } });
    expect(r.status()).toBe(200);
    const closing = (await r.json()).id;
    await hook(closing, 'UserPromptSubmit', { prompt: 'p', cwd: 'C:/wt-337-agent-cwd' });
    await expect.poll(async () => {
      const row = (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === closing);
      return row && row.claudeSessionId;
    }, { timeout: 10000 }).toBe(conv); // a list read records the launch
    await ctx.delete(`/api/sessions/${closing}`);
    await expect.poll(async () => {
      const j = await (await ctx.get('/api/dashboard/closed')).json();
      return j.closed.find((c) => c.id === closing) || null;
    }, { timeout: 10000 }).toMatchObject({
      cwd: 'C:/wt-337-agent-cwd',
      claudeSessionId: conv,
      resumeCommand: `echo claude --resume ${conv}`,
    });
  });

  test('scripts/wt-report.js — what the agent actually runs — reports, and says why when it cannot', async () => {
    const { spawnSync } = require('child_process');
    const script = path.join(__dirname, '..', 'scripts', 'wt-report.js');
    const run = (input, env) => spawnSync(process.execPath, [script], {
      input, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, WT_SESSION_PORT: '17681', WT_HOOK_TOKEN: readHookToken(), ...env },
    });
    const ok = run(JSON.stringify({ items: [{ ref: 'ado:24325', title: "it's quoted", state: 'committed' }] }), { WT_SESSION_ID: id });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('dashboard updated: 1 work item');
    expect((await briefOf(ctx, id)).items[0]).toMatchObject({ ref: 'ado:24325', title: "it's quoted", state: 'committed' });

    const bad = run(JSON.stringify({ items: [{ ref: '#1', state: 'nearly' }] }), { WT_SESSION_ID: id });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('ready-for-test');
    expect(run('{not json', { WT_SESSION_ID: id }).status).toBe(2);
    const outside = run('{}', { WT_SESSION_ID: '' });
    expect(outside.status).toBe(2);
    expect(outside.stderr).toContain('not inside a web-terminal session');
  });

  test('capability is advertised', async () => {
    const v = await (await ctx.get('/api/version')).json();
    expect(v.capabilities).toContain('session-brief');
  });
});

test.describe('#298 one helper for both session shapers', () => {
  test('/api/sessions and the cluster merge\'s local branch both call sessionBriefField', () => {
    // Four fields were each forgotten in one of these two hand-shaped lists before; a
    // behavioural test of the merge only sees the branch it happens to exercise.
    // #467 - the supervisor's graph rows (supervisorLocalRows) read the /api/sessions list
    // itself (sessionsListRows), so these two are the only lists; a third fails here.
    const calls = SERVER_SRC.match(/brief: sessionBriefField\(s\)/g) || [];
    expect(calls.length).toBe(2);
    const merge = SERVER_SRC.slice(SERVER_SRC.indexOf('async function _computeClusterSessions'));
    expect(merge.slice(0, merge.indexOf('result.push(...localShaped)'))).toContain('brief: sessionBriefField(s)');
    const list = SERVER_SRC.slice(SERVER_SRC.indexOf('async function sessionsListRows'));
    expect(list.slice(0, list.indexOf('return shaped;'))).toContain('brief: sessionBriefField(s)');
    const graph = SERVER_SRC.slice(SERVER_SRC.indexOf('async function supervisorLocalRows'));
    expect(graph.slice(0, graph.indexOf('\n}'))).toContain('return sessionsListRows();');
  });
});

test.describe('#313 / #314 / #315 — reason, hidden, server colour', () => {
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  /** @type {string} */
  let id;
  test.beforeEach(async () => { ctx = await authCtx(); id = await newSession(ctx, `r2-${Date.now()}`); });
  test.afterEach(async () => { await ctx.delete(`/api/sessions/${id}`).catch(() => {}); await ctx.dispose(); });

  const rowOf = async (url) => (await (await ctx.get(url)).json()).find((s) => s.id === id);
  const clusterRow = async () => (await (await ctx.get('/api/cluster/sessions')).json()).sessions.find((s) => s.id === id);

  test('a reported wait becomes the row\'s reason on BOTH lists; a typed prompt clears it', async () => {
    await hook(id, 'UserPromptSubmit', { prompt: 'go' });
    expect((await report(id, { headline: 'rig test', wait: { on: 'you', what: 'power-cycle the rig' } })).status).toBe(200);
    // While the turn runs, the turn wins: a mechanical signal beats any report.
    expect((await rowOf('/api/sessions')).reason).toMatchObject({ kind: 'working' });
    await hook(id, 'Stop', {});
    await expect.poll(async () => (await rowOf('/api/sessions')).status, { timeout: 10_000 }).toBe('idle');
    expect((await rowOf('/api/sessions')).reason).toMatchObject({ kind: 'you', text: 'power-cycle the rig', source: 'reported' });
    expect((await clusterRow()).reason).toMatchObject({ kind: 'you', source: 'reported' });
    await hook(id, 'UserPromptSubmit', { prompt: 'done, it is back' });
    await hook(id, 'Stop', {});
    await expect.poll(async () => (await rowOf('/api/sessions')).status, { timeout: 10_000 }).toBe('idle');
    expect((await rowOf('/api/sessions')).reason).toBeNull();
  });

  test('a person can clear a wrong REPORTED wait (#320); a bad value is refused', async () => {
    await hook(id, 'UserPromptSubmit', { prompt: 'go' });
    await report(id, { headline: 'h', wait: { on: 'you', what: 'say go' } });
    await hook(id, 'Stop', {});
    await expect.poll(async () => (await rowOf('/api/sessions')).reason?.kind, { timeout: 10_000 }).toBe('you');
    // Since #313's follow-up the ask shows the moment the turn ends, before the idle debounce;
    // wait for idle so the cleared row has no mechanical reason left either.
    await expect.poll(async () => (await rowOf('/api/sessions')).status, { timeout: 10_000 }).toBe('idle');
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { clearWait: 'yes' } })).status()).toBe(400);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { clearWait: true } })).status()).toBe(200);
    const row = await rowOf('/api/sessions');
    expect(row.reason).toBeNull();
    expect(row.brief.headline).toBe('h');
  });

  test('a wait-only report from a session that never reported is refused, saying why', async () => {
    await hook(id, 'UserPromptSubmit', { prompt: 'go' });
    const r = await report(id, { wait: { on: 'done' } });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('first');
  });

  test('a wait-only report keeps the work items', async () => {
    await hook(id, 'UserPromptSubmit', { prompt: 'go' });
    await report(id, { items: [{ ref: '#41', title: 'T', state: 'in-progress' }] });
    expect((await report(id, { wait: { on: 'self', what: 'CI checks' } })).status).toBe(200);
    const b = (await rowOf('/api/sessions')).brief;
    expect(b.items.map((i) => i.ref)).toEqual(['#41']);
    expect(b.wait).toMatchObject({ on: 'self', what: 'CI checks' });
  });

  test('hidden round-trips through PATCH and is refused when not a boolean', async () => {
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { hidden: true } })).status()).toBe(200);
    expect((await rowOf('/api/sessions')).brief.hidden).toBe(true);
    expect((await clusterRow()).brief.hidden).toBe(true);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { hidden: 'yes' } })).status()).toBe(400);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { hidden: false } })).status()).toBe(200);
    expect((await rowOf('/api/sessions')).brief.hidden).toBe(false);
  });

  test('#445: an inbox dismissal round-trips through PATCH on BOTH lists; a bad one is refused', async () => {
    expect((await rowOf('/api/sessions')).brief?.inboxDismissed ?? []).toEqual([]); // a fresh session has no brief
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { inboxDismiss: { add: 'a|abc' } } })).status()).toBe(200);
    expect((await rowOf('/api/sessions')).brief.inboxDismissed).toEqual(['a|abc']);
    expect((await clusterRow()).brief.inboxDismissed).toEqual(['a|abc']);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { inboxDismiss: { add: 'a|\u0007' } } })).status()).toBe(400);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { inboxDismiss: 'a|abc' } })).status()).toBe(400);
    expect((await rowOf('/api/sessions')).brief.inboxDismissed).toEqual(['a|abc']);
    expect((await ctx.patch(`/api/sessions/${id}/brief`, { data: { inboxDismiss: { remove: 'a|abc' } } })).status()).toBe(200);
    expect((await rowOf('/api/sessions')).brief.inboxDismissed).toEqual([]);
  });

  test('the server declares a colour and the capabilities, in /api/version and the cluster servers', async () => {
    const v = await (await ctx.get('/api/version')).json();
    expect(v.serverColor).toMatch(/^#[0-9a-fA-F]{6}$/);
    for (const cap of ['server-color', 'session-hide', 'session-reason', 'session-clear-wait', 'inbox-dismiss']) expect(v.capabilities).toContain(cap);
    const c = await (await ctx.get('/api/cluster/sessions')).json();
    expect(c.servers[0].color).toBe(v.serverColor);
  });

  test('a peer\'s colour is validated before it reaches a client', async () => {
    const merge = SERVER_SRC.slice(SERVER_SRC.indexOf('async function _computeClusterSessions'));
    expect(merge).toContain('color = validServerColor(v.serverColor)');
  });
});
