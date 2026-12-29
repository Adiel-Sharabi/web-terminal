// @ts-check
// #1026 - an answer pressed on a notification can be minutes old, so it names the question it
// answers (`expect.toolUseId`) and the server types it only while THAT question is still the
// one on screen. Without `expect` the route is unchanged.
//
// Drives the real path: POST /api/hook -> server -> worker, then POST .../answer. The session
// is a plain shell, so what was "typed" is visible as the shell's own echo.
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');
const { validateAnswer, notePermissionAsk, expectRefusal } = require('../lib/answer-pace');
const { stripAnsi } = require('../lib/ansi');

const TOOL_INPUT = {
  questions: [{ header: 'Plan', question: 'Which one?', multiSelect: false, options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.describe('#1026 expect on an answer: the rules', () => {
  test('a well-formed expect is carried, a malformed one refused, none is none', () => {
    const frames = [{ keys: '1' }];
    expect(validateAnswer({ frames }, 100).expect).toBeUndefined();
    expect(validateAnswer({ frames, expect: { toolUseId: 'hook-a-1' } }, 100).expect).toEqual({ toolUseId: 'hook-a-1' });
    for (const bad of [null, 'x', 7, {}, { toolUseId: '' }, { toolUseId: 7 }, { toolUseId: 'a b' }, { toolUseId: 'x'.repeat(129) }]) {
      expect(validateAnswer({ frames, expect: bad }, 100).error, JSON.stringify(bad)).toBeTruthy();
    }
  });

  test('a permission stays open until THAT call is done, its agent stops, or a person types', () => {
    const asks = new Map();
    const note = (event, asker, tool, input, extra = {}) => notePermissionAsk(asks, { event, asker, tool, input, ...extra });
    const a = { command: 'rm a', timeout: 5 };
    const b = { command: 'rm b' };
    note('PermissionRequest', 'main', 'AskUserQuestion', {});
    expect(asks.size).toBe(0);

    // Two parallel calls of ONE agent: approving the first leaves the second's dialog on screen.
    note('PermissionRequest', 'sub-1', 'Bash', a);
    note('PermissionRequest', 'sub-1', 'Bash', b);
    note('PostToolUse', 'sub-1', 'Bash', a);
    expect(asks.size).toBe(1);
    // Its next call that needs no approval, the main batch's question and a system turn end nothing.
    note('PreToolUse', 'sub-1', 'Grep', { pattern: 'x' });
    note('PostToolUse', 'sub-1', 'Grep', { pattern: 'x' });
    note('PreToolUse', 'sub-1', 'Bash', b);
    note('PreToolUse', 'main', 'AskUserQuestion', {});
    note('UserPromptSubmit', 'main');
    note('PostToolUse', 'main', 'Bash', b); // another agent's same call
    expect(asks.size).toBe(1);
    note('PostToolUse', 'sub-1', 'Bash', b);
    expect(asks.size).toBe(0);

    // Two identical calls are two dialogs; the order of the input's keys does not matter.
    note('PermissionRequest', 'main', 'Bash', a);
    note('PermissionRequest', 'main', 'Bash', a);
    note('PostToolUse', 'main', 'Bash', { timeout: 5, command: 'rm a' });
    expect(asks.size).toBe(1);
    note('PostToolUse', 'main', 'Bash', a);
    expect(asks.size).toBe(0);

    // A stop ends that agent's own; a SubagentStop naming no agent is nobody's.
    note('PermissionRequest', 'main', 'Bash', a);
    note('PermissionRequest', 'sub-1', 'Edit', b);
    note('SubagentStop', 'main');
    expect(asks.size).toBe(2);
    note('Stop', 'main');
    expect(asks.size).toBe(1);
    note('SubagentStop', 'sub-1');
    expect(asks.size).toBe(0);

    note('PermissionRequest', 'sub-1', 'Bash', a);
    note('UserPromptSubmit', 'main', undefined, undefined, { typedPrompt: true });
    expect(asks.size).toBe(0);
  });

  test('the refusal names why, and the frames of one answer do not refuse each other', () => {
    const f = { toolUseId: 'q1', liveId: 'q1' };
    expect(expectRefusal(f)).toBeNull();
    expect(expectRefusal({ ...f, liveId: null })).toBe('question-changed');
    expect(expectRefusal({ ...f, liveId: 'q2' })).toBe('question-changed');
    expect(expectRefusal({ ...f, answeredId: 'q1' })).toBe('question-already-answered');
    expect(expectRefusal({ ...f, asks: new Map([['main', 'Bash']]) })).toBe('permission-pending');
  });
});

test.describe('#1026 POST /api/sessions/:id/answer with expect', () => {
  let ctx, raw, id;

  const hook = async (data) => {
    const r = await raw.post('/api/hook', { headers: { 'X-WT-Session-ID': id }, data });
    expect(r.status()).toBe(200);
  };
  const ask = () => hook({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: TOOL_INPUT });
  const permission = (tool, agent) => hook({
    hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: { command: 'ls' }, ...(agent ? { agent_id: agent } : {}),
  });
  const pending = async () => (await ctx.get(`/api/sessions/${id}/pending-question`)).json();
  const liveId = async () => (await pending()).question.toolUseId;
  const answer = (marker, toolUseId) => ctx.post(`/api/sessions/${id}/answer`, {
    data: { frames: [{ keys: `echo ${marker}\r` }], ...(toolUseId === undefined ? {} : { expect: { toolUseId } }) },
  });
  const output = async () => stripAnsi((await (await ctx.get(`/api/sessions/${id}/scrollback`)).json()).data || '');
  const typed = (marker) => expect.poll(async () => (await output()).includes(marker), { timeout: 15000 }).toBe(true);
  const neverTyped = async (marker) => { await sleep(1500); expect(await output()).not.toContain(marker); };
  const refused = async (res, code) => {
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toBe(code);
  };

  test.beforeAll(async () => {
    ctx = await authCtx();
    raw = await pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-WT-Hook-Token': readHookToken() } });
  });
  test.afterAll(async () => {
    if (ctx) await ctx.dispose();
    if (raw) await raw.dispose();
  });
  test.beforeEach(async () => {
    test.setTimeout(90000);
    id = (await (await ctx.post('/api/sessions', { data: { name: `A1026-${Date.now()}`, autoCommand: '' } })).json()).id;
    await expect.poll(async () => (await output()).length, { timeout: 15000 }).toBeGreaterThan(0);
    await sleep(1500); // the shell's own prompt
  });
  test.afterEach(async () => {
    if (id) await ctx.delete(`/api/sessions/${id}`);
    id = null;
  });

  test('a live question says it takes expect, and the answer naming it is typed once', async () => {
    await ask();
    const p = await pending();
    expect(p.answerExpect).toBe(true);
    expect((await answer('a1026ok', p.question.toolUseId)).status()).toBe(202);
    await typed('a1026ok');
    // The same id again, even once the first has finished typing: never sent twice.
    await refused(await answer('a1026twice', p.question.toolUseId), 'question-already-answered');
    await neverTyped('a1026twice');
  });

  test('an answer to a question that is gone or replaced types nothing', async () => {
    await ask();
    const old = await liveId();
    await ask(); // a new call, the same words
    await refused(await answer('a1026old', old), 'question-changed');
    const current = await liveId();
    await hook({ hook_event_name: 'Stop' });
    await refused(await answer('a1026gone', current), 'question-changed');
    await neverTyped('a1026old');
    expect(await output()).not.toContain('a1026gone');
  });

  test('an id answered from the app cannot be answered again from a notification', async () => {
    await ask();
    const q = await liveId();
    expect((await answer('a1026app')).status()).toBe(202); // no expect: the in-app card
    await typed('a1026app');
    await refused(await answer('a1026late', q), 'question-already-answered');
    await neverTyped('a1026late');
  });

  test('a permission for another tool blocks it: digit+CR could approve that instead', async () => {
    await permission('Bash', 'sub-1'); // a subagent's, on screen first
    await ask();
    await permission('AskUserQuestion'); // the question's own permission hook must not hide it
    const p = await pending();
    expect(p.answerExpect).toBeUndefined();
    await refused(await answer('a1026perm', p.question.toolUseId), 'permission-pending');
    await neverTyped('a1026perm');
    // The subagent's request is over: the question can be answered.
    await hook({ hook_event_name: 'SubagentStop', agent_id: 'sub-1' });
    expect((await pending()).answerExpect).toBe(true);
    expect((await answer('a1026free', p.question.toolUseId)).status()).toBe(202);
    await typed('a1026free');
  });

  test("the main agent's own approval, asked beside the question, blocks until that call ran", async () => {
    await permission('Bash');
    await ask();
    const p = await pending();
    expect(p.answerExpect).toBeUndefined();
    await refused(await answer('a1026batch', p.question.toolUseId), 'permission-pending');
    await hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect((await pending()).answerExpect).toBe(true);
  });

  test('a permission for a very large write is still seen', async () => {
    await ask();
    await hook({ hook_event_name: 'PermissionRequest', tool_name: 'Write', agent_id: 'sub-1', tool_input: { content: 'x'.repeat(600 * 1024) } });
    expect((await pending()).answerExpect).toBeUndefined();
  });

  test("the question's own permission hook blocks nothing", async () => {
    await ask();
    await permission('AskUserQuestion');
    expect((await pending()).answerExpect).toBe(true);
    expect((await answer('a1026own', await liveId())).status()).toBe(202);
    await typed('a1026own');
  });

  test('a question that ends between two frames stops the rest', async () => {
    await ask();
    const q = await liveId();
    const r = await ctx.post(`/api/sessions/${id}/answer`, {
      data: { frames: [{ keys: 'echo a1026half', delayMs: 2500 }, { keys: '-rest\r' }], expect: { toolUseId: q } },
    });
    expect(r.status()).toBe(202);
    await typed('a1026half');
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'something else' });
    await sleep(3500);
    expect(await output()).not.toContain('a1026half-rest');
  });
});
