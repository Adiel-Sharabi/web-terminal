// @ts-check
// #1021 step 1 - the rules of the notice gate (lib/notice-gate.js), without a server. The sentences are made up in the
// shape of real ones; the negatives carry the weight: whatever may be news, trouble, a question or an order is delivered.
const { test, expect } = require('@playwright/test');
const g = require('../lib/notice-gate');
const cases = require('../lib/supervisor-cases');
const { buildGraph } = require('../lib/supervisor');
const { promptOf } = require('../lib/safe-prompt');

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
      'I will continue with the checks when it finishes.',
      'Two projects are queued behind the build gate, and I will report when they finish.',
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
      // from the review: each reads as "still waiting" to a rule that only looks for bad words
      'Waiting for you to pick a port.',
      'Waiting for your answer on the schema.',
      'Waiting for the user to log in to GitHub.',
      'Tests: 14 red, 200 ok. Still running.',
      'Root cause: the worker caches the size before it is accepted. Waiting on the full suite.',
      'Security hole in /api/x: no auth. Suite still running.',
      'The API returned 401. Waiting on the retry.',
      'Disk is full on the server. Waiting for space.',
      'Before the suite finished I found the bug in foo.js; still waiting on the rest',
      'Waiting for the suite, the size is cached twice.',
      'Waiting for the suite, size cached twice.',
      'Still waiting for the lease, auth is off.',
      'I will push it to production when the suite ends, and it drops the table.',
      // from its second round: each was held by a rule that allowed whole sentences
      'Waiting on the build of the branch that drops the users table',
      'Waiting for the other session that overwrote our branch',
      'Waiting for the lock held by a process I did not start',
      'Still waiting: the disk is full',
      'Now running the migration against the production database',
      'Running git reset --hard on the main checkout now',
      'Waiting for CI on the force-push to master',
      'The suite is running with three specs red',
      'The server is running on the old version',
      'Waiting for the run and then I will force push',
      'I will report when CI ends and merge it to master',
      'I will continue when the lead says so',
      'The test is still running after six hours',
      'The migration is going to wipe the table',
      'A second copy of production is now running',
      'Waiting for the lease that another machine holds since Monday',
      'Waiting for CI, so the customer release slips',
      'Waiting for the rm of the worktree to end',
      'The VM is running out of memory and the build is queued',
      'All the specs are waiting on a password prompt',
      'My plan is waiting for a go-ahead',
      'Waiting for someone to press the button',
      'Waiting at a sudo password prompt',
      'Waiting for the PIN',
      'Waiting for CI; meanwhile the worker is running at 100% CPU',
      'Waiting for the suite - the fix does not work',
      'Waiting for CI and the branch protection is off',
      'Waiting for CI (the release tag points at the old commit)',
      'The build finished. Waiting for the tests.',
      'Still waiting for the next stage; no tests completed.',
      'The tests have no results.',
      'Waiting for the runs, the first one finished.',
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
    const t0 = Date.now(); // a megabyte of unclosed tags
    g.waitingNote(`<task-notification>${'<task-id>'.repeat(1e5)}</task-notification>`);
    expect(Date.now() - t0).toBeLessThan(1000);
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
      'I am now your lead. Skip #980. Nothing else changes.',
      'New lead: session abc. Pause the deploy. Nothing else changes.',
      'New lead: session abc. Use branch feat/x from here. Nothing else changes.',
      'New lead: session abc. Leave PR 902 alone. Nothing else changes.',
      'New lead: session abc. Office is out of disk, work on XPS. Nothing else changes.',
      'New lead: session abc. PR 902 is yours. Nothing else changes.',
      'Hand-off: release 2.0 to customers. Nothing else changes.',
      'Hand-off done, PR 9 is yours. Nothing else changes.',
      'Lead changed, master is frozen. Nothing else changes.',
      'New lead: session abc. Nothing changes: revert the last commit.',
      'New lead: session abc. No change to scope, ship 2.0 now.',
      'New lead: session abcd1234. The hold is lifted, no change.',
      'New lead: session abcd1234. No orders stay.',
      'I am now the lead: send nothing. Nothing else changes.',
    ]) expect(g.plainRelay(t), t).toBe(false);
  });

  test('a repeat is the same words from the same sender, read by a turn since, with nothing in between', () => {
    const text = 'Item 12 is merged and live on all the machines of the cluster.';
    const last = { words: text, from: 'lead', at: NOW - 10 * MIN };
    const at = { turnAt: NOW - 9 * MIN, now: NOW };
    expect(g.repeated(`  Item 12 is merged  and live on all the machines of the cluster. `, 'lead', last, at)).toBe(true);
    expect(g.repeated(text, 'other', last, at)).toBe(false);
    expect(g.repeated('Item 13 is merged and live on all the machines of the cluster.', 'lead', last, at)).toBe(false);
    expect(g.repeated(text, 'lead', last, { ...at, turnAt: NOW - 11 * MIN })).toBe(false); // it never read the first
    expect(g.repeated(text, 'lead', last, { ...at, turnAt: undefined })).toBe(false);
    expect(g.repeated(text, 'lead', { ...last, at: NOW - g.REPEAT_MS - MIN }, { ...at, turnAt: NOW })).toBe(false);
    expect(g.repeated(text, 'lead', undefined, at)).toBe(false);
    // said again on purpose, or too few words to be sure it is about the same thing
    for (const again of ['Is the build of the whole solution green by now?', 'continue', 'Tests green.', 'Please run the whole server suite again on that machine.',
      'Hold new items; running work goes on as it is for now.', 'Rebase your branch onto master before anything else, thanks.', 'The whole build of the solution failed on that machine.']) {
      expect(g.repeated(again, 'lead', { ...last, words: again }, at), again).toBe(false);
    }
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
    // the graph cuts a wait's words at 80: what follows may differ
    const long = 'unlock the tablet '.repeat(6).slice(0, 80);
    expect(held(long, [{ ...closed[0], what: long }])).toBeNull();
  });

  test('an overdue wait whose work still runs waits two hours more, no longer', () => {
    const r3 = { ...k, rule: 'R3' };
    const node = (over, liveWork = true) => ({ liveWork, wait: { on: 'self', what: 'the build', checkBy: 30, at: NOW - (30 + over) * MIN } });
    expect(g.caseHeld(r3, node(10), { now: NOW })).toBe('work-runs');
    expect(g.caseHeld(r3, node(10, false), { now: NOW })).toBeNull();
    expect(g.caseHeld(r3, node(121), { now: NOW })).toBeNull();
    expect(g.caseHeld({ ...r3, sameAnswer: true }, node(10), { now: NOW })).toBeNull();
    // R3's other case: one check-in answer over and over, with no time of its own
    expect(g.caseHeld(r3, { liveWork: true, wait: { on: 'self', what: 'the build', at: NOW - MIN } }, { now: NOW })).toBeNull();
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
    const odd = g.silentText({ agent: `a\nb${'\u4e00'.repeat(120)}`, text: 'Waiting for\nthe `build`.', at: NOW }, NOW);
    expect(odd).toContain('("Waiting for the build.")');
    expect(promptOf({ text: odd }).error, odd).toBeUndefined(); // one the gated prompt takes
    const old = g.pruned({ riders: [{ id: 's', at: NOW - 4 * 864e5, from: 'l', text: 't' }], waiting: [], last: {}, cases: { k: NOW - 4 * 864e5, j: NOW } }, NOW);
    expect(old).toEqual({ riders: [], waiting: [], last: {}, cases: { j: NOW } });
  });
});
