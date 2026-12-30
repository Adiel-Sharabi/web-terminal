// @ts-check
// #1021 step 1 - the rules of the notice gate (lib/notice-gate.js), without a server. The sentences are made up in the
// shape of real ones; the negatives carry the weight: whatever may be news, trouble, a question or an order is delivered.
const { test, expect } = require('@playwright/test');
const g = require('../lib/notice-gate');
const cases = require('../lib/supervisor-cases');
const { buildGraph } = require('../lib/supervisor');

const note = (result, summary = 'Agent "Verifier #12" is waiting on its own background work') => `<task-notification>
<task-id>a1b2</task-id>
<status>completed</status>
<summary>${summary}</summary>
<note>This agent stopped with background work of its own still running.</note>
<result>${result}</result>
</task-notification>`;
const NOW = 1_800_000_000_000;
const MIN = 60e3;

test.describe('#1021 a subagent that only waits', () => {
  test('its note is read, and a plain "still waiting" is held', () => {
    expect(g.waitingNote(note('Still waiting for the server tests.'))).toEqual({ taskId: 'a1b2', agent: 'Verifier #12', text: 'Still waiting for the server tests.' });
    for (const t of [
      'Still waiting for the server tests.',
      'The test run is queued behind another build. I will continue when it reports.',
      "The runs are going in the background: the new tests, then the four full projects. I'll report when they finish.",
      'Waiting for the build lease and the test runs.',
    ]) expect(g.onlyWaiting(t), t).toBe(true);
  });

  test('news, trouble, a question, a verdict, silence and a long text are delivered', () => {
    for (const t of [
      'The build failed with 2 errors. Waiting for the other project.',
      'Check 2 passed. The full run is still running.',
      'The pre-fix run gave 6 of 22. Waiting for the rest.',
      'Still waiting for the lease. Should I skip the VM test?',
      'The first run did not compile: a wrong namespace. A second run is queued.',
      'I could not get the lease; still waiting.',
      'The run is stuck behind item 12, still waiting.',
      'Waiting for the owner to pick a machine.',
      'VERDICT: PASS. My last wait is still running.',
      'The fix is applied.', '',
      `Still waiting. ${'The queue is long. '.repeat(40)}`,
    ]) expect(g.onlyWaiting(t), t).toBe(false);
  });

  test('any other notification, or two at once, is not a waiting note', () => {
    expect(g.waitingNote(note('x', 'Agent "Verifier #12" finished'))).toBeNull();
    expect(g.waitingNote(note('x', 'Background command "wait" completed (exit code 0)'))).toBeNull();
    expect(g.waitingNote(`${note('Still waiting.')}\n${note('Still waiting.')}`)).toBeNull();
    expect(g.waitingNote(`${note('Still waiting.')}\nand do this too`)).toBeNull();
    expect(g.waitingNote('please read this: ' + note('Still waiting.'))).toBeNull();
    expect(g.waitingNote(undefined)).toBeNull();
    expect(g.taskIdOf(note('x', 'Agent "Verifier #12" finished'))).toBe('a1b2');
    expect(g.taskIdOf('a1b2')).toBeNull();
  });
});

test.describe('#1021 messages from another session', () => {
  test('a change of lead that changes nothing is plain; news or an order beside it is not', () => {
    for (const t of [
      'I am now the lead of this hunt, in session abcd1234. Send reports to me. Nothing else changes.',
      'New lead: session abcd1234. Orders unchanged.',
      'Lead handed over: your standing orders and holds stay as last sent.',
    ]) expect(g.plainRelay(t), t).toBe(true);
    for (const t of [
      'RESUME: the owner answered the card. Start new items again. No reply needed.',
      'FYI: the web terminal on the third machine answers 502. No reply needed.',
      'I am now the lead. Nothing else changes: item 12 comes first, item 13 waits for the hold and 14 is off the list.',
      'I am now the lead. Nothing else changes. Reply with one line.',
      'I am now the lead. Nothing changes. Did you push?',
      'New lead: session abcd1234. Hold new items.',
      'Nothing changes.', '',
    ]) expect(g.plainRelay(t), t).toBe(false);
  });

  test('a repeat is the same words from the same sender, read by a turn since, with nothing in between', () => {
    const text = 'Hold new items; running work goes on.';
    const last = { words: text, from: 'lead', at: NOW - 10 * MIN };
    const at = { turnAt: NOW - 9 * MIN, now: NOW };
    expect(g.repeated(`  Hold new items;  running work goes on. `, 'lead', last, at)).toBe(true);
    expect(g.repeated(text, 'other', last, at)).toBe(false);
    expect(g.repeated('Hold lifted; new items may go on.', 'lead', last, at)).toBe(false);
    expect(g.repeated(text, 'lead', last, { ...at, turnAt: NOW - 11 * MIN })).toBe(false); // it never read the first
    expect(g.repeated(text, 'lead', last, { ...at, turnAt: undefined })).toBe(false);
    expect(g.repeated(text, 'lead', { ...last, at: NOW - g.REPEAT_MS - MIN }, { ...at, turnAt: NOW })).toBe(false);
    expect(g.repeated(text, 'lead', undefined, at)).toBe(false);
    const ask = 'Is the build green?';
    expect(g.repeated(ask, 'lead', { ...last, words: ask }, at)).toBe(false); // asked again on purpose
  });

  test("another session's message is read out of Claude's wrapper; a person's words are not one", () => {
    expect(g.peerMessage('<cross-session-message from="uds:x" from-name="Lead 2">Orders unchanged.</cross-session-message>')).toEqual({ from: 'Lead 2', text: 'Orders unchanged.' });
    expect(g.peerMessage('Orders unchanged.')).toBeNull();
  });
});

test.describe('#1021 supervisor cases', () => {
  const k = { rule: 'R4', id: 's1', key: 'R4|s1|1' };
  const options = [{ label: 'a', consequence: 'x' }, { label: 'b', consequence: 'y' }];
  // through the supervisor's own graph: it keeps only some of a wait's fields, and the rule reads those
  const nodeWith = (wait) => buildGraph([{ name: 'alpha', ok: true, sessions: [{ id: '11111111-1111-4111-8111-111111111111', status: 'idle', brief: { wait: { on: 'you', at: NOW, ...wait } } }] }], NOW).nodes[0];
  test('a question that already stands before the owner opens none; bare words do', () => {
    expect(g.caseHeld(k, nodeWith({ what: 'which?', decision: { question: 'which?', options } }), { now: NOW })).toBe('own-question');
    expect(g.caseHeld(k, nodeWith({ what: 'unlock it', kind: 'action', steps: ['unlock'] }), { now: NOW })).toBe('own-question');
    expect(g.caseHeld(k, nodeWith({ what: 'which?' }), { now: NOW })).toBeNull();
    expect(g.caseHeld(k, nodeWith({ what: 'unlock it', kind: 'action' }), { now: NOW })).toBeNull();
    expect(g.caseHeld(k, nodeWith({ what: 'which?', decision: { question: 'which?', options: [] } }), { now: NOW })).toBeNull();
  });

  test('a repeat of a case closed with nothing sent, within a day; another number is another matter', () => {
    const closed = [{ rule: 'R4', sessionId: 's1', what: 'unlock the tablet and leave it idle for PR 12', resolvedAt: NOW - 60 * MIN }];
    const held = (what, c = closed, id = 's1') => g.caseHeld({ ...k, id }, { wait: { on: 'you', what } }, { now: NOW, closed: c });
    expect(held('Unlock the tablet, and leave it idle for PR 12.')).toBe('repeat');
    expect(held('unlock the tablet and leave it idle for PR 13')).toBeNull();
    expect(held('approve the release')).toBeNull();
    expect(held(closed[0].what, closed, 's2')).toBeNull();
    expect(held(closed[0].what, [{ ...closed[0], resolvedAt: NOW - 25 * 60 * MIN }])).toBeNull();
  });

  test('an overdue wait whose work still runs waits two hours more, no longer', () => {
    const r3 = { ...k, rule: 'R3' };
    const node = (over, liveWork = true) => ({ liveWork, wait: { on: 'self', what: 'the build', checkBy: 30, at: NOW - (30 + over) * MIN } });
    expect(g.caseHeld(r3, node(10), { now: NOW })).toBe('work-runs');
    expect(g.caseHeld(r3, node(10, false), { now: NOW })).toBeNull();
    expect(g.caseHeld(r3, node(121), { now: NOW })).toBeNull();
  });

  test('a lost lead, a hung turn, a dead agent and a failure that keeps coming back are never held', () => {
    for (const rule of ['R2', 'R6', 'R7', 'R9']) {
      expect(g.caseHeld({ ...k, rule }, { liveWork: true, wait: { on: 'you', at: NOW, what: 'q', ask: { question: 'q', options: ['a', 'b'] } } }, { now: NOW, closed: [] }), rule).toBeNull();
    }
  });

  test('a case keeps the words of the wait it was opened on', () => {
    expect(cases.openCase({ key: 'x', rule: 'R4', id: 's1', what: 'unlock it' }, 'aaaaaaaa', NOW).what).toBe('unlock it');
  });
});

test.describe('#1021 the switches and what is kept', () => {
  test('on unless switched off, each on its own', () => {
    const on = { waiting: true, relays: true, cases: true };
    const off = { waiting: false, relays: false, cases: false };
    for (const raw of [null, undefined, {}, 'yes', { enabled: true }]) expect(g.gateConfig(raw)).toEqual(on);
    for (const raw of [false, { enabled: false }]) expect(g.gateConfig(raw)).toEqual(off);
    expect(g.gateConfig({ cases: false })).toEqual({ ...on, cases: false });
  });

  test('riders reach the session and its successor, five at a time, and nobody else', () => {
    const riders = [...Array(6).keys()].map((i) => ({ id: 's1', at: NOW + i, from: 'lead', text: `t${i}` }));
    const s = { ...g.cleanState(null), riders: [...riders, { id: 's2', at: NOW, from: 'x', text: 'other' }] };
    const one = g.takeRiders(s, ['s9', 's1']);
    expect(one.note).toContain('t0'); expect(one.note).toContain('t4'); expect(one.note).not.toContain('t5'); expect(one.note).not.toContain('other');
    expect(one.state.riders.map((r) => r.text)).toEqual(['t5', 'other']);
    expect(g.takeRiders(s, ['s3'])).toEqual({ note: null, state: s });
  });

  test('a torn state file reads as empty; an agent is told of only once it has been silent long enough', () => {
    expect(g.cleanState({ riders: [{ id: 1 }], waiting: 'x', last: { a: 4 }, cases: { k: 'x' } })).toEqual({ riders: [], waiting: [], last: {}, cases: {} });
    const s = { waiting: [{ id: 's1', taskId: 'a', agent: 'V', at: NOW - g.SILENT_MS }, { id: 's1', taskId: 'b', agent: 'W', at: NOW }] };
    expect(g.silentAgents(s, NOW).map((w) => w.taskId)).toEqual(['a']);
    expect(g.silentText({ agent: 'V "`$x', at: NOW - 125 * MIN }, NOW)).toMatch(/^A notice was held back: subagent "V x" said 125 min ago/);
    const old = g.pruned({ riders: [{ id: 's', at: NOW - 4 * 864e5, from: 'l', text: 't' }], waiting: [], last: {}, cases: { k: NOW - 4 * 864e5, j: NOW } }, NOW);
    expect(old).toEqual({ riders: [], waiting: [], last: {}, cases: { j: NOW } });
  });
});
