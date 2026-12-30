// @ts-check
// #1021 - a prompt the SERVER typed is a bracketed paste (#626), and Claude Code writes one into the transcript inside
// `<pasted_content id="H">`: hand-offs and Duet's starts read as typed by the owner in the usage ledger.
const { test, expect } = require('@playwright/test');
const u = require('../lib/user-turn');
const w = require('../lib/usage-weights');
const { wakeCause } = require('../lib/usage-wake');
const { createSessionAccumulator } = require('../lib/usage-session');
const { describeTask } = require('../lib/mc-start');

const wrap = (t, id = 'ab12') => `<pasted_content id="${id}">\n${t}\n</pasted_content id="${id}">`;
const HANDOFF = `${u.HANDOFF_PROMPT_TAG} This session is being handed off.`;

test('a pasted prompt of ours is what its words say', () => {
  expect(u.classifyUserTurn(wrap(HANDOFF))).toMatchObject({ kind: 'system', from: 'Hand-off', body: 'This session is being handed off.' });
  expect(u.classifyUserTurn(`<system-reminder>note</system-reminder>\n${wrap(HANDOFF)}`).kind).toBe('system');
  expect(u.typedTextOf(wrap(HANDOFF))).toBe('');
  expect(w.promptClass(wrap(HANDOFF))).toBe('wt-automation');
  expect(wakeCause(wrap(HANDOFF), {})).toBe('hand-off');
  expect(wakeCause(wrap(`${u.CHECKIN_PROMPT_TAG} You have been idle.`), {})).toBe('check-in');
});

test("a person's paste stays theirs, and so does one of our prompts with a word of their own", () => {
  expect(u.classifyUserTurn(wrap('look at this log'))).toMatchObject({ kind: 'human', body: 'look at this log' });
  expect(u.typedTextOf(wrap('look at this log'))).toBe('look at this log');
  for (const t of [`why did I get this? ${wrap(HANDOFF)}`, `${wrap(HANDOFF)}\nwhat is it?`, `${wrap('a')}\n${wrap(HANDOFF)}`, wrap(HANDOFF).replace('</pasted_content id="ab12">', '</pasted_content id="zz">')]) {
    expect(u.classifyUserTurn(t).kind, t).toBe('human');
    expect(w.promptClass(t), t).toBe('human');
  }
});

test("a start nobody approved is no prompt of the owner's; an approved one is", () => {
  const mine = `${describeTask('Some Project', false)} fix the thing`;
  const duet = `${describeTask('Some Project', true)} fix the thing`;
  expect(w.promptClass(wrap(duet))).toBe('duet-start');
  expect(w.promptClass(duet)).toBe('duet-start');
  expect(wakeCause(wrap(duet), {})).toBe('message');
  expect(w.promptClass(wrap(mine))).toBe('human');
  expect(w.promptClass(`About "${u.DUET_START_WORDS}": why?`)).toBe('human');
});

test('the ledger counts them as automatic, and a session such a start opens keeps its class', () => {
  const a = createSessionAccumulator();
  const at = (i) => new Date(Date.UTC(2026, 11, 28, 8, i)).toISOString();
  const user = (i, content) => a.main({ type: 'user', timestamp: at(i), message: { role: 'user', content } });
  const says = (i) => a.main({ type: 'assistant', timestamp: at(i), message: { id: `m${i}`, model: 'claude-sonnet-5-6', usage: { input_tokens: 1, output_tokens: 1 }, content: [], stop_reason: 'end_turn' } });
  user(0, wrap(`${describeTask('Some Project', true)} fix it`)); says(1);
  user(2, wrap(HANDOFF)); says(3);
  user(4, wrap('my own paste')); says(5);
  const s = a.finish();
  expect(s && s.prompts).toEqual({ human: 1, auto: 2 });
  const { classOf } = require('../lib/usage-collector');
  expect(classOf({ facts: s && s.facts, wt: null, isOrchestrator: false })).toBe('interactive');
});
