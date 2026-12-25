// @ts-check
// #296 - Claude Code records a pasted prompt, and hands it to its UserPromptSubmit hook, inside
// <pasted_content id="..."> tags, and our worker pastes every long body (#213). Without reading
// through the wrapper a long prompt showed its tags and a second "Queued" bubble, and web-terminal's
// own long prompts (hand-off, Duet) counted as typed by the person.
const crypto = require('crypto');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, readHookToken } = require('./test-helpers');
const { classifyUserTurn, typedTextOf, unwrapPastes, readablePrompt, USER_KINDS, DUET_PROMPT_TAG } = require('../lib/user-turn');
const { buildRecap } = require('../lib/recap');
const { lastTurns } = require('../lib/mc-questions');
const { parseTranscriptTurn } = require('../lib/transcript');

// The shape claude 2.1.358 recorded and sent to the hook for one bracketed paste.
const pasted = (body, id = '9c21') => `\n\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`;
const LONG = 'please look at the build and tell me why it is slow '.repeat(20).trim();

test.describe('#296 reading through the paste wrapper', () => {
  test('a long prompt is what the person typed', () => {
    expect(typedTextOf(pasted(LONG))).toBe(LONG);
    expect(classifyUserTurn(pasted(LONG))).toEqual({ kind: USER_KINDS.HUMAN, from: '', body: LONG });
  });

  test('a paste among typed words keeps both', () => {
    const t = `explain this: ${pasted('stack line 1\nstack line 2')}\nand why`;
    const typed = typedTextOf(t);
    expect(typed).not.toContain('pasted_content');
    expect(typed.replace(/\s+/g, ' ')).toBe('explain this: stack line 1 stack line 2 and why');
  });

  test('two pastes in one prompt are both unwrapped', () => {
    const t = `first${pasted('AAA', '948f')}then${pasted('BBB', '948f')}`;
    expect(unwrapPastes(t).replace(/\s+/g, ' ').trim()).toBe('first AAA then BBB');
  });

  test('a sentence that quotes the tag is left alone', () => {
    const quoted = 'why does <pasted_content id="9c21"> show up in the chat?';
    expect(unwrapPastes(quoted)).toBe(quoted);
    expect(typedTextOf(quoted)).toBe(quoted);
    const unclosed = '<pasted_content id="9c21">\nhalf a tag';
    expect(unwrapPastes(unclosed)).toBe(unclosed);
  });

  test("web-terminal's own long prompts are not the person's", () => {
    for (const p of [`[web-terminal hand-off] ${LONG}`, `${DUET_PROMPT_TAG} ${LONG}`, `[web-terminal supervisor] ${LONG}`]) {
      expect(classifyUserTurn(pasted(p)).kind).toBe(USER_KINDS.SYSTEM);
      expect(typedTextOf(pasted(p))).toBe('');
    }
  });

  test('pasted words that open like a harness wrapper stay the person\'s', () => {
    const p = `<task-notification> ${LONG}`;
    expect(classifyUserTurn(pasted(p)).kind).toBe(USER_KINDS.HUMAN);
  });

  test('a hand-off prompt the person pasted and asked about is theirs', () => {
    const t = `${pasted('[web-terminal hand-off] do the steps')}\nwhat does this do?`;
    expect(classifyUserTurn(t).kind).toBe(USER_KINDS.HUMAN);
  });

  test('a later reader is handed the words only when they still read as the same writer', () => {
    expect(readablePrompt(pasted(LONG))).toBe(LONG);
    const own = `[web-terminal hand-off] ${LONG}`;
    expect(readablePrompt(pasted(own))).toBe(own);
    for (const theirs of [
      pasted(`<task-notification> ${LONG}`),
      pasted(`Stop hook feedback: ${LONG}`),
      `${pasted('[web-terminal restart] pause now')}\nwhat is this?`,
    ]) {
      expect(readablePrompt(theirs)).toBe(theirs);
      expect(typedTextOf(readablePrompt(theirs))).not.toBe('');
    }
  });

  test('the recap and the question context keep a person whose paste opens like a wrapper', () => {
    const content = `${pasted('<task-notification><summary>build done</summary></task-notification>')}\nwhy did this one fail?`;
    const turn = parseTranscriptTurn(JSON.stringify({ type: 'user', message: { role: 'user', content } }));
    expect(turn.userKind).toBe('human');
    expect(buildRecap([turn]).prompt.text).toContain('why did this one fail?');
    expect(lastTurns([turn], Date.now()).text).toContain('why did this one fail?');
  });

  test('a typed opening tag does not hide the real paste after it, and is kept', () => {
    const t = `what is <pasted_content id="aaaa">\nhere?${pasted('BBB', 'bbbb')}`;
    expect(unwrapPastes(t)).toContain('<pasted_content id="aaaa">');
    expect(unwrapPastes(t)).not.toContain('bbbb');
    const trailing = 'what is <pasted_content id="aaaa">\nhere, hm\u2026';
    expect(unwrapPastes(trailing)).toBe(trailing);
  });

  test('a closing tag cut in half by the text cap leaves no fragment', () => {
    const body = 'x'.repeat(65496);
    const turn = parseTranscriptTurn(JSON.stringify({ type: 'user', message: { role: 'user', content: pasted(body) } }));
    expect(turn.text).not.toContain('pasted_co');
    expect(turn.text).not.toContain('</');
  });

  test('the transcript turn shows the words, typed or queued mid-turn', () => {
    const user = parseTranscriptTurn(JSON.stringify({ type: 'user', message: { role: 'user', content: pasted(LONG) } }));
    expect(user).toMatchObject({ text: LONG, typedText: LONG, userKind: 'human' });
    const queued = parseTranscriptTurn(JSON.stringify({ type: 'attachment',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: pasted(LONG) } }));
    expect(queued).toMatchObject({ text: LONG, typedText: LONG, userKind: 'human' });
    const handoff = parseTranscriptTurn(JSON.stringify({ type: 'user',
      message: { role: 'user', content: pasted(`[web-terminal hand-off] ${LONG}`) } }));
    expect(handoff).toMatchObject({ text: `[web-terminal hand-off] ${LONG}`, typedText: '', userKind: 'system' });
  });

  test('a turn cut by the text cap loses the opening tag too', () => {
    const huge = 'x'.repeat(70000);
    const turn = parseTranscriptTurn(JSON.stringify({ type: 'user', message: { role: 'user', content: pasted(huge) } }));
    expect(turn.text).not.toContain('pasted_content');
    expect(turn.typedText.startsWith('xxx')).toBe(true);
  });
});

test.describe('#296 the hook', () => {
  test('the card keeps the words of a long prompt, and not our own long prompts', async () => {
    const api = await authCtx();
    const made = await api.post('/api/sessions', { data: { name: 'wt-296-paste', cwd: __dirname } });
    const { id } = await made.json();
    const hook = async (prompt) => {
      const c = await pwRequest.newContext({ baseURL: BASE });
      const r = await c.post('/api/hook', {
        data: { hook_event_name: 'UserPromptSubmit', session_id: crypto.randomUUID(), prompt },
        headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
      await c.dispose();
      return r.status();
    };
    const card = async () => (await (await api.get('/api/sessions')).json()).find((s) => s.id === id)?.brief?.prompt?.text;
    try {
      expect(await hook(pasted('fix the slow build'))).toBe(200);
      await expect.poll(card).toBe('fix the slow build');
      expect(await hook(pasted(`[web-terminal hand-off] ${LONG}`))).toBe(200);
      expect(await card()).toBe('fix the slow build');
      // Pasted words that open like a wrapper or our own tag, with a question typed around them, are theirs.
      expect(await hook(`${pasted('[web-terminal hand-off] do the steps')}\nwhat does this do?`)).toBe(200);
      await expect.poll(card).toContain('what does this do?');
      expect(await hook(pasted('<task-notification> why did this one fail?'))).toBe(200);
      await expect.poll(card).toContain('why did this one fail?');
    } finally {
      await api.delete(`/api/sessions/${id}`);
      await api.dispose();
    }
  });
});
