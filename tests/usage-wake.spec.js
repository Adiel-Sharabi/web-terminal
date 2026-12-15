// #680 - wake-ups by cause: what prompted the call after the pause, whether the woken turn changed anything, and the idle
// time before it. Pure: transcript lines in, a session summary and a report out. No server, no model.
//
// The load-bearing negative: a prompt a person TYPED is never automatic, however long the session sat idle and whatever the
// words say. Every gate below is meant to be mutated one at a time and to fail on its own.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const wk = require('../lib/usage-wake');
const w = require('../lib/usage-weights');
const ut = require('../lib/user-turn');
const col = require('../lib/usage-collector');
const { createSessionAccumulator } = require('../lib/usage-session');
const { buildReport, renderText } = require('../lib/usage-report');
const { localDay } = require('../lib/usage-session');

const T0 = Date.parse('2026-03-10T08:00:00Z');
const at = (min) => new Date(T0 + min * 60e3).toISOString();
const user = (min, text, extra = {}) => ({ type: 'user', timestamp: at(min), cwd: 'C:\\dev\\example-app', message: { role: 'user', content: text }, ...extra });
const toolResult = (min) => ({ type: 'user', timestamp: at(min), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'x' }] } });
let seq = 0;
/** One assistant message (a model call) with [content] blocks. */
const call = (min, content, { stop = 'tool_use', cw = 0, cw1h = 0, top = {} } = {}) => {
  const id = `m${++seq}`;
  return { type: 'assistant', timestamp: at(min), requestId: `req-${id}`, ...top,
    message: { id, model: 'claude-opus-5-5', stop_reason: stop, content, usage: { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: cw, cache_creation: { ephemeral_1h_input_tokens: cw1h } } } };
};
const use = (name, input = {}) => ({ type: 'tool_use', id: `tu${++seq}`, name, input });
const say = (text = 'ok') => ({ type: 'text', text });
const end = (min, opts = {}) => call(min, [say()], { stop: 'end_turn', ...opts });

/** A session: one turn at minute 0, then [prompt] arrives [gapMin] minutes later and the model wakes; [turn] adds lines after the
 *  wake call. Returns the summary. */
function wakeRun(prompt, { gapMin = 120, lineExtra = {}, wakeContent = [say()], wakeStop = 'end_turn', after = [], cw = 500 } = {}) {
  const a = createSessionAccumulator();
  a.main(user(0, 'start the work'));
  a.main(end(1, { cw: 100 }));
  a.main(user(1 + gapMin, prompt, lineExtra));
  a.main(call(1 + gapMin, wakeContent, { stop: wakeStop, cw }));
  for (const l of after) a.main(l);
  return a.finish();
}

test.describe('the cause of a wake-up', () => {
  const CASES = [
    ['a typed prompt', 'now fix the other bug', {}, 'human'],
    ['a check-in', `${ut.CHECKIN_PROMPT_TAG} you reported a wait; are you still waiting?`, {}, 'check-in'],
    ['the supervisor', `${ut.SUPERVISOR_PROMPT_TAG} the lease moved`, {}, 'supervisor'],
    ['an automatic hand-off', `${ut.HANDOFF_PROMPT_TAG} you continue the work of`, {}, 'hand-off'],
    ['a restart hold', `${ut.MAINTENANCE_PROMPT_TAG} a restart is planned; answer`, {}, 'restart'],
    ['a usage-freeze notice', `${ut.USAGE_FREEZE_PROMPT_TAG} the machine is frozen`, {}, 'usage-freeze'],
    ['a finished background task', `${ut.TASK_NOTIFICATION_OPEN}><task-id>b1</task-id><status>completed</status></task-notification>`, {}, 'task-notification'],
    ['a teammate message', '<teammate-message teammate_id="lead">please look at this</teammate-message>', {}, 'message'],
    ['a queued agent message', '<agent-message from="child">done</agent-message>', {}, 'message'],
    ['a cross-session message', '<cross-session-message from="uds:x" from-name="lead">hi</cross-session-message>', {}, 'message'],
    ['the older peer wrapper', 'Another Claude session sent a message: hello', {}, 'message'],
    ['a scheduled wake-up (the line says so, the text is a plain loop prompt)', 'check the deploy', { turnOrigin: 'scheduled', wakeupSource: 'loop_wakeup', scheduledTaskId: 't1' }, 'scheduled'],
    ['a scheduled wake-up as Claude really writes it, a META line', 'check the deploy', { isMeta: true, turnOrigin: 'scheduled', wakeupSource: 'loop_wakeup', scheduledTaskId: 't1' }, 'scheduled'],
    ['a pull-request review script', 'You are reviewing a pull request. Read the diff', {}, 'other'],
    ['a pipeline check script', 'You are checking an automated run', {}, 'other'],
    ['a mission-control line', '[mission control] the board changed', {}, 'other'],
    ['a prompt behind a system reminder block', `<system-reminder>context</system-reminder>\n${ut.CHECKIN_PROMPT_TAG} still waiting?`, {}, 'check-in'],
  ];
  for (const [name, text, line, cause] of CASES) {
    test(`${name} is "${cause}"`, () => {
      expect(wk.wakeCause(text, line)).toBe(cause);
      const s = wakeRun(text, { lineExtra: line });
      expect(s.wakes.n).toBe(1);
      expect(Object.keys(s.wakes.by)).toEqual([cause]);
      expect(s.wakes.by[cause].n).toBe(1);
      expect(s.wakes.auto.n).toBe(cause === 'human' ? 0 : 1);
    });
  }

  // Real transcripts write another session's message as a META line (never a prompt of the person's): it is what wakes the session.
  test('a message from another session written as a meta line is the cause of the wake-up it begins', () => {
    const peer = 'Another Claude session sent a message: <cross-session-message from="uds:x" from-name="lead">hi</cross-session-message>';
    const s = wakeRun(peer, { lineExtra: { isMeta: true } });
    expect(Object.keys(s.wakes.by)).toEqual(['message']);
    expect(s.wakes.auto.n).toBe(1);
    expect(s.prompts).toEqual({ human: 1, auto: 0 }); // it is not a prompt: the prompt counts do not move
  });

  test('a meta line with no text of its own still says it was scheduled', () => {
    const a = createSessionAccumulator();
    a.main(user(0, 'start the work'));
    a.main(end(1, { cw: 100 }));
    a.main({ type: 'user', timestamp: at(120), isMeta: true, turnOrigin: 'scheduled', message: { role: 'user', content: [] } });
    a.main(call(121, [say()], { stop: 'end_turn', cw: 500 }));
    const s = a.finish();
    expect(Object.keys(s.wakes.by)).toEqual(['scheduled']);
    expect(s.wakes.auto.n).toBe(1);
    expect(s.prompts).toEqual({ human: 1, auto: 0 });
  });

  test('any other meta line leaves the cause of the wake-up as it was', () => {
    const a = createSessionAccumulator();
    a.main(user(0, `${ut.CHECKIN_PROMPT_TAG} still waiting?`));
    a.main(end(1, { cw: 100 }));
    a.main(user(120, 'Caveat: the messages below were generated by the user while running local commands', { isMeta: true }));
    a.main(call(121, [say()], { stop: 'end_turn', cw: 500 }));
    expect(Object.keys(a.finish().wakes.by)).toEqual(['check-in']);
  });

  test('the load-bearing negative: a TYPED prompt after an hour is never automatic', () => {
    const typed = [
      'what did the check-in say? [web-terminal check-in] was in the log',   // quotes a tag mid-text
      `please look at ${ut.TASK_NOTIFICATION_OPEN} handling in the code`,    // quotes the notification opener mid-text
      'is the supervisor prompt ([web-terminal supervisor]) still typed?',
      'the <teammate-message> wrapper is what the lens reads',
      'the log line said: You are reviewing a pull request',                 // an automation opener, but not at the start
      '/dds-recap 633',                                                      // a typed slash command
      '<command-message>dds-recap</command-message>\n<command-name>/dds-recap</command-name>\n<command-args>633</command-args>',
      '[web-terminal',                                                       // a stub of a tag is not a tag
    ];
    for (const text of typed) {
      expect(wk.wakeCause(text, {}), text).toBe('human');
      const s = wakeRun(text);
      expect(s.wakes.n, text).toBe(1);
      expect(s.wakes.auto.n, text).toBe(0);
      expect(s.wakes.auto.units, text).toBe(0);
      expect(Object.keys(s.wakes.by), text).toEqual(['human']);
    }
  });

  test('a scheduled line is told by any ONE of its own fields, and by none of the text', () => {
    for (const line of [{ turnOrigin: 'scheduled' }, { wakeupSource: 'loop_wakeup' }, { scheduledTaskId: 't1' }]) {
      expect(wk.isScheduledLine(line), JSON.stringify(line)).toBe(true);
      expect(wk.wakeCause('check the deploy', line), JSON.stringify(line)).toBe('scheduled');
    }
    for (const line of [{}, { turnOrigin: 'human' }, { promptSource: 'typed' }, null, undefined]) {
      expect(wk.isScheduledLine(line), JSON.stringify(line)).toBe(false);
      expect(wk.wakeCause('check the deploy', line), JSON.stringify(line)).toBe('human');
    }
  });

  test('a typed slash command that opens with its own tag is the person\'s turn', () => {
    expect(wk.wakeCause('<command-name>/clear</command-name>', {})).toBe('human');
    expect(wk.wakeCause('<command-name>/dds-recap</command-name><command-args>633</command-args>', {})).toBe('human');
  });

  test('a turn of nothing but injected reminders is not typed text', () => {
    expect(wk.wakeCause('<system-reminder>context only</system-reminder>', {})).toBe('other');
  });

  test('a local command echo is no prompt: it neither wakes nor changes the cause', () => {
    expect(wk.wakeCause('<local-command-stdout>done</local-command-stdout>', {})).toBeNull();
    expect(wk.wakeCause('<local-command-caveat>x</local-command-caveat>', {})).toBeNull();
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 }));
    a.main(user(100, `${ut.CHECKIN_PROMPT_TAG} still there?`));
    a.main(user(101, '<local-command-stdout>ok</local-command-stdout>'));
    a.main(call(102, [say()], { stop: 'end_turn', cw: 300 }));
    expect(a.finish().wakes.by['check-in'].n).toBe(1);
  });

  test('a compaction summary line is not a prompt either', () => {
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 }));
    a.main(user(100, `${ut.CHECKIN_PROMPT_TAG} still there?`));
    a.main(user(101, 'This session is being continued from a previous', { isCompactSummary: true }));
    a.main(call(102, [say()], { stop: 'end_turn', cw: 300 }));
    expect(a.finish().wakes.by['check-in'].n).toBe(1);
  });

  test('the cause is whatever prompted the session LAST: a check-in answered, then a person types, then an hour passes', () => {
    const a = createSessionAccumulator();
    a.main(user(0, `${ut.CHECKIN_PROMPT_TAG} still there?`)); a.main(end(1, { cw: 100 }));
    a.main(user(5, 'carry on')); a.main(end(6, { cw: 100 }));
    a.main(call(200, [say()], { stop: 'end_turn', cw: 300 })); // nothing prompted it: the last prompt was a typed one
    const s = a.finish();
    expect(s.wakes.by.human.n).toBe(1);
    expect(s.wakes.auto.n).toBe(0);
  });

  test('one owner for the tags: lib/usage-wake.js repeats none of them', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'usage-wake.js'), 'utf8');
    expect(src).not.toMatch(/\[web-terminal /);
    expect(src).not.toMatch(/<task-notification|<teammate-message|<agent-message|<cross-session-message/);
    expect(ut.TASK_NOTIFICATION_OPEN).toBe('<task-notification');
    // user-turn.js still classifies a notification by that constant
    expect(ut.classifyUserTurn(`${ut.TASK_NOTIFICATION_OPEN}><summary>Agent "x" finished</summary></task-notification>`).kind).toBe(ut.USER_KINDS.SYSTEM);
  });

  test('promptClass is unchanged: it still feeds the prompt counts and the session class', () => {
    expect(w.promptClass(`${ut.TASK_NOTIFICATION_OPEN}>x`)).toBeNull();
    expect(w.promptClass(`${ut.USAGE_FREEZE_PROMPT_TAG} x`)).toBe('human');
    expect(w.promptClass('<command-name>/x</command-name>')).toBe('slash');
    expect(w.promptClass('<system-reminder>r</system-reminder>\n[web-terminal check-in] x')).toBe('wt-automation');
  });
});

test.describe('the totals do not move', () => {
  test('n and units of the wake-ups are the same as when a wake-up was just "a call after an idle hour"', () => {
    // wake calls: 90 min after a typed prompt, 2 h after a task notification, 5 h after a freeze notice; one call 50 min after is no wake
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 }));
    a.main(user(91, 'again')); a.main(end(92, { cw: 400 }));                                         // wake 1 (typed), 400
    a.main(user(95, `${ut.TASK_NOTIFICATION_OPEN}>x`)); a.main(end(96, { cw: 50 }));                  // 4 min: no wake
    a.main(user(220, `${ut.TASK_NOTIFICATION_OPEN}>x`)); a.main(end(221, { cw: 700, cw1h: 700 }));    // wake 2 (task notification), 1400 units
    a.main(user(530, `${ut.USAGE_FREEZE_PROMPT_TAG} frozen`)); a.main(end(531, { cw: 900 }));         // wake 3 (freeze), 1125 units
    const s = a.finish();
    expect(s.wakes.n).toBe(3);
    expect(s.wakes.units).toBe(Math.round(w.cacheWriteUnitsOf({ cw: 400 }) + w.cacheWriteUnitsOf({ cw: 700, cw1h: 700 }) + w.cacheWriteUnitsOf({ cw: 900 })));
    // the breakdown adds up to the totals, exactly
    const by = Object.values(s.wakes.by);
    expect(by.reduce((n, v) => n + v.n, 0)).toBe(s.wakes.n);
    expect(Math.abs(by.reduce((n, v) => n + v.units, 0) - s.wakes.units)).toBeLessThanOrEqual(by.length);
    // what DID change: a task notification and a freeze notice are no typed prompt, so they are automatic now (they were counted by
    // the prompt before them, which was a typed one)
    expect(s.wakes.auto.n).toBe(2);
    expect(s.wakes.auto.units).toBe(Math.round(w.cacheWriteUnitsOf({ cw: 700, cw1h: 700 }) + w.cacheWriteUnitsOf({ cw: 900 })));
    expect(s.prompts).toEqual({ human: 3, auto: 0 }); // the prompt counts are promptClass's and did not move: a notification is no prompt, a freeze notice still reads as one typed (out of scope here)
  });
});

test.describe('idle bands', () => {
  const H = 60 * 60e3;
  test('each band edge belongs to the band below it; an hour or less is no wake-up', () => {
    expect(wk.idleBand(H)).toBe(-1);
    expect(wk.idleBand(H - 1)).toBe(-1);
    expect(wk.idleBand(H + 1)).toBe(0);
    expect(wk.idleBand(1.5 * H)).toBe(0);
    expect(wk.idleBand(1.5 * H + 1)).toBe(1);
    expect(wk.idleBand(3 * H)).toBe(1);
    expect(wk.idleBand(3 * H + 1)).toBe(2);
    expect(wk.idleBand(8 * H)).toBe(2);
    expect(wk.idleBand(8 * H + 1)).toBe(3);
    expect(wk.idleBand(100 * H)).toBe(3);
    expect(wk.IDLE_BANDS.map((b) => b[1])).toEqual(['1-1.5 h', '1.5-3 h', '3-8 h', 'over 8 h']);
  });
  test('an hour exactly is no wake-up; the bands are counted from the previous call', () => {
    expect(wakeRun(`${ut.CHECKIN_PROMPT_TAG} q`, { gapMin: 60 }).wakes).toEqual({ n: 0, units: 0, auto: { n: 0, units: 0 } });
    const by = (gapMin) => wakeRun(`${ut.CHECKIN_PROMPT_TAG} q`, { gapMin }).wakes.by['check-in'].idle;
    expect(by(61)).toEqual([1, 0, 0, 0]);
    expect(by(90)).toEqual([1, 0, 0, 0]);
    expect(by(91)).toEqual([0, 1, 0, 0]);
    expect(by(180)).toEqual([0, 1, 0, 0]);
    expect(by(181)).toEqual([0, 0, 1, 0]);
    expect(by(480)).toEqual([0, 0, 1, 0]);
    expect(by(481)).toEqual([0, 0, 0, 1]);
  });
});

test.describe('was the woken turn worth it', () => {
  const REPORT = { command: 'node "C:/dev/web-terminal/scripts/wt-report.js" <<\'EOF\'\n{"items":[]}\nEOF' };
  const turnRun = (calls, opts = {}) => {
    // [calls] = [name, input] pairs; the wake call carries the first, each next is its own call, the turn ends with a reply
    const [first, ...rest] = calls;
    const after = [];
    rest.forEach(([name, input], i) => { after.push(toolResult(121 + i)); after.push(call(121 + i, [use(name, input)])); });
    after.push(toolResult(130)); after.push(end(130));
    return wakeRun(`${ut.CHECKIN_PROMPT_TAG} q`, { wakeContent: first ? [use(first[0], first[1])] : [say()], wakeStop: first ? 'tool_use' : 'end_turn', after: first ? after : [], ...opts }).wakes.by['check-in'];
  };
  test('callKind and changedNothing: the predicate, edge by edge', () => {
    expect(wk.MAX_LOOKS).toBe(3);
    expect(wk.callKind('Bash', REPORT)).toBe('report');
    expect(wk.callKind('PowerShell', { command: 'node wt-maintenance.js answer yes' })).toBe('report');
    expect(wk.callKind('Bash', { command: 'git log -3' })).toBe('look');
    expect(wk.callKind('Read', { file_path: 'x' })).toBe('look');
    expect(wk.callKind('Read', REPORT)).toBe('look'); // only a shell command can be a report
    for (const name of ['Edit', 'Write', 'NotebookEdit', 'Agent', 'TaskStop', 'ScheduleWakeup', 'Monitor', 'CronCreate']) expect(wk.callKind(name, {})).toBe('write');
    expect(wk.changedNothing({ tools: 0, writes: 0 })).toBe(true);
    expect(wk.changedNothing({ tools: 3, writes: 0 })).toBe(true);
    expect(wk.changedNothing({ tools: 4, writes: 0 })).toBe(false);
    expect(wk.changedNothing({ tools: 1, writes: 1 })).toBe(false);
  });
  test('a reply with no tool call changed nothing', () => {
    expect(turnRun([])).toMatchObject({ n: 1, nothing: 1, tools: 0 });
  });
  test('three looks and two reports back to web-terminal still changed nothing; the reports are not counted', () => {
    const r = turnRun([['Bash', { command: 'git log -3' }], ['Bash', REPORT], ['Read', { file_path: 'a' }], ['Bash', { command: 'curl -s http://127.0.0.1:7681/' }], ['Bash', REPORT]]);
    expect(r).toMatchObject({ n: 1, nothing: 1, tools: 3 });
  });
  test('a fourth look is work', () => {
    const r = turnRun([['Bash', { command: 'a' }], ['Bash', { command: 'b' }], ['Read', {}], ['Grep', {}]]);
    expect(r).toMatchObject({ n: 1, nothing: 0, tools: 4 });
  });
  for (const name of ['Edit', 'Write', 'NotebookEdit', 'Agent', 'TaskStop', 'ScheduleWakeup', 'Monitor', 'CronCreate']) {
    test(`one ${name} call is work, however few calls there are`, () => {
      expect(turnRun([[name, {}]])).toMatchObject({ n: 1, nothing: 0, tools: 1 });
    });
  }
  test('the tool call on the very line that wakes the session is counted', () => {
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 }));
    a.main(user(200, `${ut.CHECKIN_PROMPT_TAG} q`));
    a.main(call(200, [use('Write', {})], { cw: 300 }));  // the woken call's own first block IS a write
    a.main(toolResult(201)); a.main(end(201));
    expect(a.finish().wakes.by['check-in']).toMatchObject({ nothing: 0, tools: 1 });
  });
  test('the woken turn ends at its reply: calls after it belong to no wake-up', () => {
    const r = turnRun([['Bash', { command: 'a' }]], { after: [toolResult(121), end(121), call(122, [use('Edit', {})]), call(123, [use('Edit', {})])] });
    expect(r).toMatchObject({ nothing: 1, tools: 1 });
  });
  test('the woken turn ends at the next prompt, typed or not', () => {
    for (const next of ['and one more thing', `${ut.TASK_NOTIFICATION_OPEN}>x`]) {
      const r = wakeRun(`${ut.CHECKIN_PROMPT_TAG} q`, { wakeContent: [use('Bash', { command: 'a' })], wakeStop: 'tool_use', after: [toolResult(121), user(122, next), call(123, [use('Edit', {})]), call(124, [use('Write', {})])] }).wakes.by['check-in'];
      expect(r, next).toMatchObject({ nothing: 1, tools: 1 });
    }
  });
  test('a subagent or sidechain call is not the turn\'s own', () => {
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 }));
    a.main(user(200, `${ut.CHECKIN_PROMPT_TAG} q`));
    a.main(call(200, [use('Agent', {})], { cw: 300 }));
    a.main(call(201, [use('Edit', {})], { top: { isSidechain: true } }));
    a.main(call(202, [use('Edit', {})], { top: { isSidechain: true } }));
    a.main(toolResult(203)); a.main(end(203));
    expect(a.finish().wakes.by['check-in']).toMatchObject({ tools: 1 }); // the Agent call, not the sidechain's two
  });
  test('the same tool_use written on two lines is counted once', () => {
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 }));
    a.main(user(200, `${ut.CHECKIN_PROMPT_TAG} q`));
    const dup = call(200, [{ type: 'tool_use', id: 'same', name: 'Bash', input: { command: 'x' } }], { cw: 300 });
    a.main(dup); a.main(dup);
    a.main(toolResult(201)); a.main(end(201));
    expect(a.finish().wakes.by['check-in']).toMatchObject({ tools: 1 });
  });
  test('per cause the counts add up over several wake-ups: n, nothing, tools, units', () => {
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 }));
    a.main(user(100, `${ut.CHECKIN_PROMPT_TAG} q`)); a.main(end(100, { cw: 200 }));                       // looked at nothing
    a.main(user(300, `${ut.CHECKIN_PROMPT_TAG} q`)); a.main(call(300, [use('Edit', {}), ], { cw: 400 })); a.main(toolResult(301)); a.main(end(301));
    const s = a.finish();
    expect(s.wakes.by['check-in']).toMatchObject({ n: 2, nothing: 1, tools: 1, units: Math.round(w.cacheWriteUnitsOf({ cw: 200 }) + w.cacheWriteUnitsOf({ cw: 400 })) });
    expect(s.wakes.by['check-in'].idle).toEqual([0, 1, 1, 0]); // 99 min and 200 min after the previous call
  });
  test('no wake-up, no map', () => {
    const a = createSessionAccumulator();
    a.main(user(0, 'start')); a.main(end(1, { cw: 100 })); a.main(user(5, 'more')); a.main(end(6));
    expect(a.finish().wakes).toEqual({ n: 0, units: 0, auto: { n: 0, units: 0 } });
  });
  test('the record carries counts only: no prompt text, no command', () => {
    const s = wakeRun(`${ut.CHECKIN_PROMPT_TAG} SECRET-PROMPT-WORDS`, { wakeContent: [use('Bash', { command: 'SECRET-COMMAND-WORDS' })], wakeStop: 'end_turn' });
    const json = JSON.stringify(s);
    expect(json).not.toMatch(/SECRET/);
    expect(Object.keys(s.wakes.by['check-in']).sort()).toEqual(['idle', 'n', 'nothing', 'tools', 'units']);
  });
});

test.describe('the collector re-reads a session once for the cause', () => {
  test('needsWakeRead: a recorded session without the revision is read again; a new, empty or current one is not', () => {
    expect(col.WAKE_REV).toBe(1);
    expect(col.needsWakeRead({ prev: { hash: 'h' } })).toBe(true);
    expect(col.needsWakeRead({ prev: { hash: 'h', wv: col.WAKE_REV } })).toBe(false);
    expect(col.needsWakeRead({ prev: { hash: null } })).toBe(false);
    expect(col.needsWakeRead({ prev: undefined })).toBe(false);
  });
});

test.describe('the report', () => {
  const now = Date.parse('2026-03-12T12:00:00');
  const day = (n) => localDay(now - n * 864e5);
  const ses = (o) => ({ type: 'session', origin: 'Home', seq: 1, at: new Date(now).toISOString(), key: `Home|${o.sid}`, cls: 'interactive', project: 'alpha',
    tok: { in: 0, out: 0, cr: 0, cw: 0, cw1h: 0 }, models: { 'opus-5-5': { calls: 10, units: o.units } }, sub: { n: 0, units: 0, byType: {} }, prompts: { human: 4, auto: 1 },
    time: { activeMs: 36e5, idleMs: 0, waitYouMs: 0, waits: 0, waitsMin: [] }, compactions: 0, peakCtx: 0, byDay: { [day(0)]: o.units }, ...o });
  const by = (n, units, nothing, tools, idle) => ({ n, units, nothing, tools, idle });
  const NEW = ses({ sid: 'new', units: 100e6, wakes: { n: 6, units: 6e6, auto: { n: 4, units: 4e6 }, by: {
    human: by(2, 2e6, 0, 20, [0, 0, 1, 1]),
    'check-in': by(3, 3e6, 2, 5, [2, 1, 0, 0]),
    'task-notification': by(1, 1e6, 0, 9, [0, 0, 1, 0]),
  } } });
  const OLD = ses({ sid: 'old', units: 100e6, wakes: { n: 5, units: 5e6, auto: { n: 3, units: 3e6 } } }); // written before the cause map
  const NONE = ses({ sid: 'none', units: 10e6, wakes: { n: 0, units: 0, auto: { n: 0, units: 0 } } });
  const rep = (recs) => buildReport(recs, { now, days: 7, workSource: null, scope: 'all' });

  test('the new record: causes, "changed nothing", idle bands; the old fields are as they were', () => {
    const r = rep([NEW]).wake;
    expect(r).toMatchObject({ n: 6, unitsM: 6, autoN: 4, autoUnitsM: 4, perWakeKUnits: 1000 });
    const c = (id) => r.byCause.find((x) => x.cause === id);
    expect(c('check-in')).toMatchObject({ n: 3, unitsM: 3, nothingN: 2, nothingPct: 66.7, toolsPerWake: 1.7, idle: [2, 1, 0, 0], auto: true });
    expect(c('task-notification')).toMatchObject({ n: 1, nothingN: 0, nothingPct: 0 });
    expect(c('human')).toMatchObject({ n: 2, auto: false });
    expect(r.byCause.map((x) => x.cause)).toEqual(['check-in', 'human', 'task-notification']); // by units, biggest first
    expect(r.automatic).toMatchObject({ recordedN: 4, nothingN: 2, nothingPct: 50, notRecordedN: 0 });
    expect(r.automatic.idle.map((b) => b.n)).toEqual([2, 1, 1, 0]);
    expect(r.idle.map((b) => b.n)).toEqual([2, 1, 2, 1]);
    expect(r.idle.map((b) => b.label)).toEqual(['1-1.5 h', '1.5-3 h', '3-8 h', 'over 8 h']);
  });
  test('a record written before the map still adds up: its automatic wake-ups read "cause not recorded", the rest are yours', () => {
    const r = rep([OLD]).wake;
    expect(r).toMatchObject({ n: 5, autoN: 3 });
    expect(r.byCause.map((x) => [x.cause, x.n])).toEqual([['not-recorded', 3], ['human', 2]].sort((a, b) => b[1] - a[1]));
    expect(r.byCause.reduce((n, x) => n + x.n, 0)).toBe(r.n);
    expect(r.byCause.find((x) => x.cause === 'not-recorded')).toMatchObject({ n: 3, unitsM: 3, nothingN: null, idle: null });
    expect(r.automatic).toMatchObject({ recordedN: 0, nothingN: 0, nothingPct: null, notRecordedN: 3 });
    expect(r.idle.every((b) => b.n === 0)).toBe(true);
  });
  test('old and new records together add up, by cause, to the totals', () => {
    const r = rep([NEW, OLD, NONE]).wake;
    expect(r.n).toBe(11);
    expect(r.byCause.reduce((n, x) => n + x.n, 0)).toBe(11);
    expect(r.byCause.reduce((n, x) => n + x.unitsM, 0)).toBeCloseTo(11, 5);
    expect(r.automatic).toMatchObject({ recordedN: 4, notRecordedN: 3 });
    expect(r.byCause.find((x) => x.cause === 'human').n).toBe(2 + 2);
  });
  test('a cause this build does not know (a newer peer) is "other", and the sum still holds', () => {
    const odd = ses({ sid: 'odd', units: 10e6, wakes: { n: 2, units: 2e6, auto: { n: 2, units: 2e6 }, by: { 'future-cause': by(2, 2e6, 1, 2, [1, 1, 0, 0]) } } });
    const r = rep([odd]).wake;
    expect(r.byCause).toHaveLength(1);
    expect(r.byCause[0]).toMatchObject({ cause: 'other', n: 2, nothingN: 1 });
  });
  test('a record inside the window by half counts half of every figure', () => {
    const half = { ...NEW, units: 200e6, byDay: { [day(0)]: 100e6, [day(30)]: 100e6 } };
    const r = rep([half]).wake;
    expect(r.n).toBe(3);
    expect(r.byCause.find((x) => x.cause === 'check-in').n).toBe(2); // 1.5 rounds up
    expect(r.automatic.idle.map((b) => b.n)).toEqual([1, 1, 1, 0]);
  });
  test('the text report lists the causes, the share that changed nothing and the idle bands; an older report still renders', () => {
    const txt = renderText(rep([NEW, OLD]));
    expect(txt).toMatch(/^Wake-ups 11 \(7 by automation\)/m);
    expect(txt).toMatch(/a check-in asked the idle session +3 /);
    expect(txt).toMatch(/cause not recorded \(an older server wrote it\) +3 /);
    expect(txt).toMatch(/automatic wake-ups with a recorded cause: 4, 2 \(50%\) changed nothing; idle 1-1.5 h 2, 1.5-3 h 1, 3-8 h 1, over 8 h 0/);
    expect(txt).toMatch(/3 automatic wake-ups come from records that carry no cause/);
    const { byCause: _b, automatic: _a, idle: _i, ...oldWake } = rep([NEW]).wake;
    const older = { ...rep([NEW]), wake: oldWake };
    expect(renderText(older)).toMatch(/^Wake-ups 6 \(4 by automation\), 6M units = [\d.]+%, 1000k units each$/m);
  });
  test('the JSON states what the cause and the predicate are, in the basis', () => {
    const b = rep([NEW]).basis;
    expect(b.wakeCause).toMatch(/tag its prompt opens with/);
    expect(b.wakeWorth).toMatch(/at most 3 main-thread tool calls/);
    expect(b.wakeIdle).toMatch(/1-1.5 h, 1.5-3 h, 3-8 h, over 8 h/);
  });
});
