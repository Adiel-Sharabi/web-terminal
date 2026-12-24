// @ts-check
// #340 — hand a long session off to a fresh one. The rule is pure (lib/handoff.js).
// Pinned here: a session is offered a hand-off only when EVERY gate holds, and each
// gate is tested by breaking it ALONE on an otherwise-perfect candidate (#249's lesson:
// a negative that breaks two gates proves nothing about either). Also the prompts, the
// launch command a successor gets, the verdict an agent may post, and the timeouts.
const { test, expect } = require('@playwright/test');
const H = require('../lib/handoff');
const agents = require('../lib/agents');
const { contextBudget } = require('../lib/context-budget');

const T = 1_700_000_000_000;
const MIN = 60 * 1000;
const cfg = H.handoffConfig(null);

/** The budget the server publishes for a 1M session under a 400k auto-compact window
 *  (#393): hand-off at 300k. */
const BUDGET = contextBudget({ ctxWindow: 1_000_000, autoCompactWindow: 400_000 });
/** A session that should be offered a hand-off: idle 30 min after a finished turn,
 *  reported waiting on a third party, 32% of a 1M window - past the 300k hand-off point,
 *  short of the 367k compaction. */
function candidate() {
  return {
    agent: 'claude', status: 'idle', waitingFor: null, compacting: false, agentReady: true,
    usageLimit: null, backgroundTasks: [], reason: { kind: 'external', text: 'PR review' },
    metrics: { ctx: 32, ctxWindow: 1_000_000, budget: BUDGET },
    brief: { hidden: false, turnAt: T - 40 * MIN, stoppedAt: T - 30 * MIN,
      wait: { on: 'external', what: 'PR review', at: T - 30 * MIN }, items: [{ ref: '#1', state: 'in-progress' }], handoff: null },
  };
}
const judge = (row, over = {}) => H.handoffCandidate(row, { now: T, cfg, supported: true, ...over });

test.describe('handoffCandidate (#340)', () => {
  // 26095: a fresh successor (84,642 tokens = 21% of the 400k budget, window 1M) read as 210k and
  // handed off again every ten idle minutes, 60 times, against a 200k ctxThreshold.
  test('a fresh session is small, not 210k, when percent is of a smaller budget than the window', () => {
    const r = candidate();
    r.metrics = { ctx: 21, ctxWindow: 1_000_000, ctxTokens: 84_642, budget: BUDGET };
    const j = judge(r, { cfg: H.handoffConfig({ ctxThreshold: 200_000 }) });
    expect(j).toMatchObject({ suggest: false, why: 'small', ctxTokens: 84_642 });
  });

  test('the perfect candidate is suggested, with its occupancy', () => {
    expect(judge(candidate())).toEqual({ suggest: true, why: null, ctxTokens: 320_000, run: null, beforeCompaction: false });
  });

  test('an agent that does not declare hand-off gets NO field at all', () => {
    expect(judge(candidate(), { supported: false })).toBeNull();
    // ...and the registry declares it for Claude only; undeclared means never.
    expect(agents.handsOff('claude')).toBe(true);
    expect(agents.handsOff('codex')).toBe(false);
    expect(agents.handsOff(null)).toBe(false);
    expect(agents.handsOff('nope')).toBe(false);
  });

  // One mutation per row, each on a fresh perfect candidate.
  const gates = [
    ['disabled by config', (r) => r, 'disabled', { cfg: H.handoffConfig({ enabled: false }) }],
    ['a run already in flight', (r) => { r.brief.handoff = { state: 'wrapping' }; }, 'in-progress'],
    ['hidden from the dashboard', (r) => { r.brief.hidden = true; }, 'hidden'],
    ['a turn is running', (r) => { r.status = 'working'; }, 'not-idle'],
    ['a permission prompt is up', (r) => { r.status = 'waiting'; }, 'not-idle'],
    ['a question is pending', (r) => { r.waitingFor = 'question'; }, 'waiting'],
    ['compacting', (r) => { r.compacting = true; }, 'compacting'],
    ['the agent is booting', (r) => { r.agentReady = false; }, 'not-ready'],
    ['sitting out a usage cap', (r) => { r.usageLimit = { waiting: true }; }, 'capped'],
    ['it will wake itself (a build)', (r) => { r.reason = { kind: 'self' }; }, 'reason-self'],
    ['it asked you for something', (r) => { r.reason = { kind: 'you' }; }, 'reason-you'],
    ['parked in a menu', (r) => { r.reason = { kind: 'menu' }; }, 'reason-menu'],
    ['stopped only 5 minutes ago', (r) => { r.brief.stoppedAt = T - 5 * MIN; }, 'recent'],
    ['never finished a turn', (r) => { r.brief.stoppedAt = null; }, 'recent'],
    ['a new turn started after the last stop', (r) => { r.brief.turnAt = T - 1 * MIN; }, 'recent'],
    ['not at a boundary', (r) => { r.brief.wait = { on: 'self' }; }, 'no-boundary'],
    ['no metrics', (r) => { r.metrics = null; }, 'no-metrics'],
    ['no window', (r) => { r.metrics = { ctx: 32, ctxWindow: null, budget: BUDGET }; }, 'no-metrics'],
    ['no budget and no configured threshold', (r) => { r.metrics = { ctx: 32, ctxWindow: 1_000_000 }; }, 'no-metrics'],
    ['under the threshold', (r) => { r.metrics = { ctx: 29, ctxWindow: 1_000_000, budget: BUDGET }; }, 'small'],
  ];
  for (const [name, mutate, why, over] of gates) {
    test(`not suggested when ${name}`, () => {
      const r = candidate();
      mutate(r);
      const h = judge(r, over);
      expect(h.suggest).toBe(false);
      expect(h.why).toBe(why);
    });
  }

  test('a reported "self" wait with nothing running goes stale (idle >= staleSelfMin)', () => {
    const stale = (idleMin) => {
      const r = candidate();
      r.reason = { kind: 'self', text: 'run 9k', source: 'reported' };
      r.brief.wait = { on: 'self', what: 'run 9k', at: T - idleMin * MIN };
      r.brief.stoppedAt = T - idleMin * MIN;
      r.brief.turnAt = T - (idleMin + 10) * MIN;
      return r;
    };
    expect(judge(stale(31))).toMatchObject({ suggest: true, why: null });
    expect(judge(stale(10)).why).toBe('reason-self');
    const live = stale(31);
    live.backgroundTasks = [{ description: 'build', startedAt: T - 40 * MIN }];
    live.reason = { kind: 'self', text: 'build', source: 'background' };
    expect(judge(live).why).toBe('reason-self');
    // A stale-flagged task is not live, but the reason then stays a reported one: stale.
    const armed = stale(31);
    armed.usageLimit = { waiting: false };
    armed.reason = { kind: 'self', text: 'usage cap', source: 'usage-limit' };
    expect(judge(armed).why).toBe('reason-self');
    // staleSelfMin is configurable; a bad value falls back to 30.
    expect(judge(stale(31), { cfg: H.handoffConfig({ staleSelfMin: 60 }) }).why).toBe('reason-self');
    expect(H.handoffConfig({ staleSelfMin: 'x' }).staleSelfMin).toBe(30);
    // Safety gates still apply to a stale self wait.
    const big = stale(31); big.status = 'working';
    expect(judge(big).why).toBe('not-idle');
    const small = stale(31); small.metrics = { ctx: 29, ctxWindow: 1_000_000, budget: BUDGET };
    expect(judge(small).why).toBe('small');
  });

  test('a boundary is "external", "done", or every item finished', () => {
    const r = candidate();
    r.brief.wait = { on: 'done' };
    expect(judge(r).suggest).toBe(true);
    r.brief.wait = null;
    expect(judge(r).why).toBe('no-boundary');
    r.brief.items = [{ ref: '#1', state: 'committed' }, { ref: '#2', state: 'ready-for-test' }, { ref: '#3', state: 'done' }];
    expect(judge(r).suggest).toBe(true);
    // One unfinished item breaks it; no items at all is not a boundary.
    r.brief.items.push({ ref: '#4', state: 'blocked' });
    expect(judge(r).why).toBe('no-boundary');
    r.brief.items = [];
    expect(judge(r).why).toBe('no-boundary');
    // #633 - shown delivered, but this session says it is still on it: not a boundary.
    r.brief.items = [{ ref: 'ado:1', state: 'committed', said: 'in-progress' }];
    expect(judge(r).why).toBe('no-boundary');
  });

  test('occupancy is percent x window, never the cumulative ctxTokens', () => {
    expect(H.occupancy({ ctx: 50, ctxWindow: 1_000_000, ctxTokens: 9_999_999 })).toBe(500_000);
    expect(H.occupancy({ ctx: 21, ctxWindow: 1_000_000, ctxTokens: 84_642 })).toBe(84_642);
    expect(H.occupancy({ ctx: 50 })).toBeNull();
    // Exactly the threshold qualifies.
    const r = candidate();
    r.metrics = { ctx: 30, ctxWindow: 1_000_000, budget: BUDGET };
    expect(judge(r).suggest).toBe(true);
  });

  test('an automatic successor is not handed off again until it has GROWN since it started', () => {
    const born = { autoSuccessor: { startTokens: null } };
    // Its start size is the first reading above zero, and is never moved after that.
    expect(H.noteStartSize(born, 0)).toBe(born);
    expect(H.noteStartSize(born, null)).toBe(born);
    const e = H.noteStartSize(born, 105_000);
    expect(e.autoSuccessor.startTokens).toBe(105_000);
    expect(H.noteStartSize(e, 300_000)).toBe(e);
    // A session that is not an automatic successor records nothing.
    const plain = { pinned: [] };
    expect(H.noteStartSize(plain, 105_000)).toBe(plain);
    const grown = H.SUCCESSOR_MIN_GROWTH_TOKENS;
    expect(H.autoBlock(e, cfg, { now: T, ctxTokens: 105_000 + grown - 1 })).toBe('not-grown');
    expect(H.autoBlock(e, cfg, { now: T, ctxTokens: 105_000 + grown })).toBeNull();
    expect(H.autoBlock(plain, cfg, { now: T, ctxTokens: 105_000 })).toBeNull();
    // Never held past the budget's own hand-off point, however high it started.
    const late = H.noteStartSize(born, 340_000);
    expect(H.autoBlock(late, cfg, { now: T, ctxTokens: 340_000, handoffAt: 300_000 })).toBeNull();
    expect(H.autoBlock(e, cfg, { now: T, ctxTokens: 120_000, handoffAt: 300_000 })).toBe('not-grown');
  });

  test('config: thresholds are live values; a bad one falls back to the default', () => {
    expect(H.handoffConfig({ ctxThreshold: 700_000, idleMin: 5 })).toMatchObject({ ctxThreshold: 700_000, idleMin: 5, enabled: true });
    // #393 - no ctxThreshold default: unset (or bad) leaves it to the session's budget.
    expect(H.handoffConfig({ ctxThreshold: -1, idleMin: 'x' })).toMatchObject({ ctxThreshold: null, idleMin: 10 });
    expect(H.handoffConfig(null).ctxThreshold).toBeNull();
    const r = candidate();
    expect(judge(r, { cfg: H.handoffConfig({ ctxThreshold: 700_000 }) }).why).toBe('small');
  });

  test('#393 - unset, the threshold is the budget hand-off point, reachable before compaction', () => {
    // The old fixed 500k sat ABOVE the 367k compaction point: no session could reach it.
    expect(BUDGET.handoffAt).toBeLessThan(BUDGET.compactAt);
    expect(H.ctxThresholdFor(cfg, { budget: BUDGET })).toBe(300_000);
    const r = candidate(); // 320k: between the hand-off point and compaction
    expect(r.metrics.ctx * 10_000).toBeLessThan(BUDGET.compactAt);
    expect(judge(r).suggest).toBe(true);
    // The budget moves with the setting: a 600k window puts the same session under it.
    r.metrics.budget = contextBudget({ ctxWindow: 1_000_000, autoCompactWindow: 600_000 });
    expect(judge(r).why).toBe('small');
    // An explicit config wins over the budget, either way.
    expect(judge(r, { cfg: H.handoffConfig({ ctxThreshold: 310_000 }) }).suggest).toBe(true);
    expect(H.ctxThresholdFor(H.handoffConfig({ ctxThreshold: 310_000 }), { budget: BUDGET })).toBe(310_000);
    expect(H.ctxThresholdFor(cfg, {})).toBeNull();
    // A machine WITHOUT the setting: the model window decides, and the hand-off point is
    // capped at the old 500k - a 1M session at 600k is still offered, not left to grow to
    // 750k inside the ~700k harm zone.
    r.metrics = { ctx: 60, ctxWindow: 1_000_000, budget: contextBudget({ ctxWindow: 1_000_000 }) };
    expect(r.metrics.budget.handoffAt).toBe(500_000);
    expect(judge(r).suggest).toBe(true);
  });

  test('force may skip only the judgement gates, never the safety ones', () => {
    expect([...H.FORCEABLE_GATES].sort()).toEqual(['no-boundary', 'no-metrics', 'recent', 'small']);
    for (const g of ['not-idle', 'waiting', 'compacting', 'not-ready', 'capped', 'reason-you', 'in-progress', 'hidden']) {
      expect(H.FORCEABLE_GATES).not.toContain(g);
    }
  });
});

// #610 - Claude compacts a session of 200k or more once it has been idle 54-55 min (2.1.325-2.1.337,
// 98 of 159 fleet compactions, Nov 26-Dec 7). The hand-off refused 53 of them for a self wait
// and lost the race to the compaction. Inside the window before it, a big session is handed off.
test.describe("before the idle compaction of Claude (#610)", () => {
  const IC = agents.contextBudgetPolicy('claude').idleCompact;
  const B610 = contextBudget({ ctxWindow: 1_000_000, autoCompactWindow: 400_000, idleCompact: IC });
  /** Waiting on its own background command (a CI watch), [tokens], idle [idle] min: the shape
   *  of the sessions Claude compacted. */
  function waitingOnItself(idle, tokens = 210_000) {
    const r = candidate();
    r.metrics = { ctx: tokens / 4000, ctxWindow: 1_000_000, ctxTokens: tokens, budget: B610 };
    r.backgroundTasks = [{ kind: 'command', description: 'gh pr checks --watch', startedAt: T - 60 * MIN }];
    r.reason = { kind: 'self', text: 'gh pr checks --watch', source: 'background' };
    r.brief.turnAt = T - (idle + 5) * MIN; r.brief.stoppedAt = T - idle * MIN;
    r.brief.wait = { on: 'self', what: 'CI', at: T - idle * MIN };
    return r;
  }

  test('the registry declares it and the budget publishes it', () => {
    expect(IC).toEqual({ afterMin: 54, minTokens: 200_000 });
    expect(B610.idleCompact).toEqual({ minTokens: 200_000, afterMin: 54 });
    // An agent that declares none publishes none: the old rule holds.
    expect(contextBudget({ ctxWindow: 1_000_000, autoCompactWindow: 400_000 }).idleCompact).toBeUndefined();
  });

  test('a big session waiting on itself is handed off inside the window, not before', () => {
    expect(judge(waitingOnItself(40))).toMatchObject({ suggest: true, why: null, ctxTokens: 210_000, beforeCompaction: true });
    expect(judge(waitingOnItself(53))).toMatchObject({ suggest: true, beforeCompaction: true });
    expect(judge(waitingOnItself(38))).toMatchObject({ suggest: false, why: 'reason-self', beforeCompaction: false });
  });

  test('from the earliest compaction on, the window is over (it has compacted, or will not)', () => {
    expect(judge(waitingOnItself(54))).toMatchObject({ suggest: false, why: 'reason-self' });
  });

  test('a session under the idle-compaction floor is left alone', () => {
    expect(judge(waitingOnItself(45, 190_000))).toMatchObject({ suggest: false, why: 'reason-self' });
  });

  test('a Monitor is restartable; a child, a subagent, a wake-up or a cron job is not', () => {
    const mon = waitingOnItself(45);
    mon.backgroundTasks = [{ kind: 'monitor', description: 'CI', startedAt: T - 60 * MIN }];
    expect(judge(mon)).toMatchObject({ suggest: true, beforeCompaction: true });
    for (const kind of ['child', 'agent', 'wakeup', 'cron']) {
      const r = waitingOnItself(45);
      r.backgroundTasks.push({ kind, description: kind, startedAt: T - 60 * MIN });
      expect(judge(r), kind).toMatchObject({ suggest: false, why: 'reason-self', beforeCompaction: false });
    }
    // A stale entry is not live work.
    const st = waitingOnItself(45);
    st.backgroundTasks.push({ kind: 'child', description: 'gone', startedAt: T - 60 * MIN, stale: true });
    expect(judge(st)).toMatchObject({ suggest: true });
  });

  test('the bar is the floor, not the budget hand-off point', () => {
    // 250k is under the budget's 300k hand-off point: 'small' at a boundary - yet Claude
    // compacts it at minute 54. Inside the window it goes.
    const r = candidate();
    r.metrics = { ctx: 62, ctxWindow: 1_000_000, ctxTokens: 250_000, budget: B610 };
    expect(judge(r)).toMatchObject({ suggest: false, why: 'small' });
    r.brief.turnAt = T - 50 * MIN; r.brief.stoppedAt = T - 45 * MIN;
    expect(judge(r)).toMatchObject({ suggest: true, beforeCompaction: true });
  });

  test('work in progress with no wait reported is a boundary inside the window', () => {
    const r = waitingOnItself(45);
    r.backgroundTasks = []; r.reason = null; r.brief.wait = null;
    expect(judge(r)).toMatchObject({ suggest: true, beforeCompaction: true });
    r.brief.turnAt = T - 25 * MIN; r.brief.stoppedAt = T - 20 * MIN;
    expect(judge(r)).toMatchObject({ suggest: false, why: 'no-boundary' });
  });

  test('a wait on the person or a menu still blocks', () => {
    for (const reason of [{ kind: 'you', text: 'which?', source: 'reported' }, { kind: 'menu', text: '', source: 'screen' }]) {
      const r = waitingOnItself(45);
      r.reason = reason;
      expect(judge(r), reason.kind).toMatchObject({ suggest: false, why: `reason-${reason.kind}` });
    }
  });

  test("a caller's own terms (#525 dispatcher, closed with no wrap-up) are not widened", () => {
    const r = waitingOnItself(45);
    expect(judge(r, { terms: { ctxThreshold: 300_000, block: null } })).toMatchObject({ suggest: false, why: 'reason-self', beforeCompaction: false });
    r.reason = null; r.backgroundTasks = [];
    expect(judge(r, { terms: { ctxThreshold: 300_000, block: null } })).toMatchObject({ suggest: false, why: 'small' });
  });

  test('preCompactLeadMin 0 turns the window off; unset is 15', () => {
    expect(H.handoffConfig(null).preCompactLeadMin).toBe(15);
    expect(judge(waitingOnItself(45), { cfg: H.handoffConfig({ preCompactLeadMin: 0 }) }))
      .toMatchObject({ suggest: false, why: 'reason-self', beforeCompaction: false });
  });

  test('without a declared idle compaction nothing changes', () => {
    const r = waitingOnItself(45);
    r.metrics.budget = BUDGET;
    expect(judge(r)).toMatchObject({ suggest: false, why: 'reason-self', beforeCompaction: false });
  });

  test('the wrap-up says a running command stops with the session and how to go on', () => {
    expect(H.wrapUpPrompt({ briefFile: 'b.md', scriptPath: 's.js' })).toMatch(/background command or monitor still running stops when this session closes: say in the brief how to start it again/);
    expect(H.wrapUpPrompt({ briefFile: 'b.md', scriptPath: 's.js' })).toMatch(/subagent, wake-up or cron job still running is lost when this session closes: canClose false/);
    expect(H.wrapUpPrompt({ briefFile: 'b.md', scriptPath: 's.js' })).toMatch(/child session is not lost: the server moves it under your successor/);
  });
});

test.describe('prompts and launch (#340)', () => {
  test('both prompts are ONE line (a compose submit with no newline is text + CR, #55)', () => {
    const w = H.wrapUpPrompt({ briefFile: 'C:\\x\\handoffs\\handoff-a.md', scriptPath: 'C:\\x\\scripts\\wt-handoff.js' });
    const s = H.successorPrompt({ briefFile: 'C:\\x\\handoffs\\handoff-a.md', oldName: 'my "big" session' });
    for (const p of [w, s]) expect(p).not.toMatch(/[\r\n]/);
    expect(w).toContain('C:\\x\\handoffs\\handoff-a.md');
    expect(w).toContain('node "C:/x/scripts/wt-handoff.js"');
    expect(w).toContain('"canClose"');
    // GitHub comments need the owner's approval of a draft, which an unattended wrap-up
    // cannot get.
    expect(w).toMatch(/GitHub issues: post NO comment/);
    expect(s).toContain('C:\\x\\handoffs\\handoff-a.md');
    expect(s).toContain("my 'big' session");
  });

  test('a successor starts a FRESH conversation: every resume flag is removed', () => {
    const launches = (c) => agents.commandLaunches('claude', c);
    const f = (c) => H.freshLaunchCommand(c, launches, agents.handoffPolicy('claude'), agents.launchGrammar('claude'));
    expect(f('claude --resume 1234-abcd --dangerously-skip-permissions')).toBe('claude --dangerously-skip-permissions');
    expect(f('claude --dangerously-skip-permissions --resume=1234-abcd')).toBe('claude --dangerously-skip-permissions');
    expect(f('claude -r 1234-abcd')).toBe('claude');
    expect(f('claude --continue --model opus')).toBe('claude --model opus');
    expect(f('claude -c')).toBe('claude');
    expect(f('claude --resume 1234 --fork-session')).toBe('claude');
    // `-r` only as a whole flag: `-rf`-style clusters are not touched.
    expect(f('claude --model x -rf')).toBe('claude --model x -rf');
    // #360: the OLD session's launch prompt is not the successor's task - the brief is.
    expect(f('claude --dangerously-skip-permissions "Read C:/temp/t.md and execute it."')).toBe('claude --dangerously-skip-permissions');
    expect(f('claude --resume 1234 --append-system-prompt "be terse" "go"')).toBe('claude --append-system-prompt "be terse"');
    // A command that does not launch the agent at all is no answer.
    expect(f('pwsh')).toBeNull();
    expect(f('')).toBeNull();
    expect(f(null)).toBeNull();
    // The grammar is the registry's: no declaration, no strip, no successor command -
    // never Claude's flags applied to another agent (Codex's `-c` is a config override).
    expect(H.freshLaunchCommand('claude -c', launches, null)).toBeNull();
    expect(agents.handoffPolicy('codex')).toBeNull();
  });

  // #685 - Opus was the main model of 17.5% of the routine classes' spend (usage report 2026-12-15), the
  // hand-off successor among them: an AUTOMATIC successor starts on Sonnet when its command names no model.
  test('#685 an automatic successor runs on the routine model; its own choice, a person, a resume and other agents are left alone', () => {
    const c = H.handoffConfig(null);
    expect(c.successorModel).toBe('sonnet');
    const fresh = 'claude --dangerously-skip-permissions';
    const auto = (cmd, over = {}) => H.successorCommand(cmd, { trigger: 'auto', cfg: c, ...over });
    // The flag goes right after the program word (lib/model-flag.js), for both automatic triggers.
    expect(auto(fresh)).toBe('claude --model sonnet --dangerously-skip-permissions');
    expect(auto(fresh, { trigger: 'self' })).toBe('claude --model sonnet --dangerously-skip-permissions');
    // Break each condition ALONE:
    expect(auto('claude --model opus --dangerously-skip-permissions')).toBe('claude --model opus --dangerously-skip-permissions'); // the command's own model wins
    expect(auto('claude --model=opus[1m]')).toBe('claude --model=opus[1m]');
    for (const trigger of ['manual', 'forced', 'supervisor', undefined]) expect(auto(fresh, { trigger }), String(trigger)).toBe(fresh); // a person pressed it / a replacement
    expect(auto(fresh, { resumed: true })).toBe(fresh);                                    // a resumed conversation keeps its model
    expect(auto(fresh, { cfg: H.handoffConfig({ successorModel: '' }) })).toBe(fresh);      // the off switches
    expect(auto(fresh, { cfg: H.handoffConfig({ successorModel: false }) })).toBe(fresh);
    expect(auto('pwsh')).toBe('pwsh');                                                       // no claude call: never guessed at
    expect(auto('codex --yolo')).toBe('codex --yolo');
    expect(auto(null, { cfg: undefined })).toBeNull();
    // An explicit model in the config wins over the default; a bad name falls back, never reaches a shell.
    expect(auto(fresh, { cfg: H.handoffConfig({ successorModel: 'opus' }) })).toBe('claude --model opus --dangerously-skip-permissions');
    expect(H.handoffConfig({ successorModel: 'opus[1m]' }).successorModel).toBe('opus[1m]');
    for (const bad of ['--print', 'a b', 'x;rm', 5, {}]) expect(H.handoffConfig({ successorModel: bad }).successorModel, String(bad)).toBe('sonnet');
    // The 500-character launch limit: a flag that would push the command past it is not added (never cut mid-flag).
    const long = `claude --append-system-prompt "${'x'.repeat(460)}"`;
    expect(long.length).toBeLessThanOrEqual(500);
    expect(auto(long)).toBe(long);
    // What the server runs is the fresh command, flag added after the old launch prompt is stripped.
    const launches = (cmd) => agents.commandLaunches('claude', cmd);
    const f = H.freshLaunchCommand('claude --resume 1234 --dangerously-skip-permissions "Read C:/temp/t.md."', launches, agents.handoffPolicy('claude'), agents.launchGrammar('claude'));
    expect(auto(f)).toBe('claude --model sonnet --dangerously-skip-permissions');
  });

  test('#685 server.js starts the successor through successorCommand with the live config, never on a resume', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    const at = src.indexOf('async function spawnSuccessor(');
    const body = src.slice(at, src.indexOf('async function verifySuccessor'));
    expect(body).toContain('resume || handoffLib.successorCommand(fresh, { trigger: run.trigger, cfg: handoffCfg() })');
  });

  test('successor names count up instead of stacking', () => {
    expect(H.successorName('Fix login')).toBe('Fix login (2)');
    expect(H.successorName('Fix login (2)')).toBe('Fix login (3)');
    expect(H.successorName('')).toBe('Session (2)');
  });
});

test.describe('verdict and run (#340)', () => {
  test('the verdict an agent posts', () => {
    expect(H.validateHandoffReport({ canClose: true })).toEqual({ verdict: { canClose: true, why: null } });
    expect(H.validateHandoffReport({ canClose: false, why: 'unpushed branch fix/x' }))
      .toEqual({ verdict: { canClose: false, why: 'unpushed branch fix/x' } });
    // Kept open must say why, or the board cannot tell the person what to rescue.
    expect(H.validateHandoffReport({ canClose: false }).error).toMatch(/why/);
    expect(H.validateHandoffReport({ canClose: 'yes' }).error).toMatch(/canClose/);
    expect(H.validateHandoffReport(null).error).toBeTruthy();
    expect(H.validateHandoffReport([]).error).toBeTruthy();
  });

  test('timeouts: each in-flight state is bounded, measured from its own start', () => {
    const run = H.startRun(T, '/b.md');
    expect(run.state).toBe('wrapping');
    expect(H.overrun(run, T + cfg.wrapTimeoutMs, cfg)).toBeNull();
    expect(H.overrun(run, T + cfg.wrapTimeoutMs + 1, cfg)).toBe('no-brief');
    const sp = H.transition(run, 'spawning', T + MIN);
    expect(H.overrun(sp, T + MIN + cfg.readyTimeoutMs + 1, cfg)).toBe('successor-not-ready');
    const ve = H.transition(sp, 'verifying', T + 2 * MIN, { sentAt: T + 2 * MIN });
    expect(H.overrun(ve, T + 2 * MIN + cfg.successorTimeoutMs, cfg)).toBeNull();
    expect(H.overrun(ve, T + 2 * MIN + cfg.successorTimeoutMs + 1, cfg)).toBe('successor-not-up');
    // closing and the terminal states never time out.
    expect(H.overrun(H.transition(ve, 'closing', T), T + 10 * 60 * MIN, cfg)).toBeNull();
    expect(H.overrun(H.fail(ve, 'x', T), T + 10 * 60 * MIN, cfg)).toBeNull();
  });

  test('sameRun: a stale view never matches a cancelled, replaced or advanced run', () => {
    const run = H.startRun(T, '/b.md');
    expect(H.sameRun(run, run)).toBe(true);
    expect(H.sameRun({ ...run, successorId: 'x' }, run)).toBe(true); // same run, same state
    expect(H.sameRun(null, run)).toBe(false); // cancelled
    expect(H.sameRun(H.startRun(T + 1, '/b.md'), run)).toBe(false); // a new run
    expect(H.sameRun(H.transition(run, 'spawning', T + 1), run)).toBe(false); // moved on
  });

  test('closeDecision: kill only a finished, untouched session with a clean verdict', () => {
    const verdictAt = T;
    const closing = H.transition({ ...H.startRun(T - 10 * MIN, '/b'), verdict: { canClose: true }, verdictAt }, 'closing', T + MIN);
    const idle = { status: 'idle', turnAt: T - 5 * MIN, stoppedAt: T + 30 * 1000 };
    expect(H.closeDecision(closing, idle, T + 2 * MIN, cfg)).toEqual({ action: 'kill' });
    // Each condition alone:
    expect(H.closeDecision({ ...closing, verdict: { canClose: false, why: 'x' } }, idle, T + 2 * MIN, cfg))
      .toEqual({ action: 'keep', reason: 'unsaved-work' });
    expect(H.closeDecision(closing, { ...idle, turnAt: verdictAt + 1, stoppedAt: verdictAt + 2 }, T + 2 * MIN, cfg))
      .toEqual({ action: 'keep', reason: 'in-use' });
    expect(H.closeDecision(closing, { ...idle, status: 'working' }, T + 2 * MIN, cfg)).toEqual({ action: 'wait' });
    expect(H.closeDecision(closing, { ...idle, stoppedAt: null }, T + 2 * MIN, cfg)).toEqual({ action: 'wait' });
    // The wrap-up turn itself (started before the verdict) still running: wait, then give up kept.
    const busy = { status: 'working', turnAt: T - 5 * MIN, stoppedAt: T - 6 * MIN };
    expect(H.closeDecision(closing, busy, T + MIN + cfg.closeTimeoutMs, cfg)).toEqual({ action: 'wait' });
    expect(H.closeDecision(closing, busy, T + MIN + cfg.closeTimeoutMs + 1, cfg)).toEqual({ action: 'keep', reason: 'still-busy' });
  });

  test('the published run never carries the brief path; kept says why', () => {
    const run = H.transition(H.startRun(T, 'C:/secret/b.md'), 'kept', T + 1,
      { verdict: { canClose: false, why: 'unpushed' }, successorId: 's', successorName: 'n (2)', reason: 'unsaved-work' });
    const p = H.publicRun(run);
    expect(JSON.stringify(p)).not.toContain('secret');
    expect(p).toMatchObject({ state: 'kept', reason: 'unsaved-work', keptBecause: 'unpushed', successorId: 's', successorName: 'n (2)' });
    expect(H.publicRun(null)).toBeNull();
    // #443 - a refused wrap-up write is published (the check-in gate reads this shape).
    expect(p.typed).toBeNull();
    expect(H.publicRun({ ...run, typed: false }).typed).toBe(false);
    expect(H.isActive(p)).toBe(false);
    expect(H.isActive(H.startRun(T, 'x'))).toBe(true);
  });
});

test.describe('automatic hand-off (#345)', () => {
  const entry = (over = {}) => ({ handoff: null, prompt: { text: 'work', at: T - 40 * MIN }, ...over });

  test('on by default, off by config; `enabled: false` turns it off too', () => {
    expect(H.handoffConfig(null).auto).toBe(true);
    expect(H.autoBlock(entry(), H.handoffConfig(null))).toBeNull();
    expect(H.autoBlock(entry(), H.handoffConfig({ auto: false }))).toBe('auto-off');
    expect(H.autoBlock(entry(), H.handoffConfig({ enabled: false }))).toBe('auto-off');
    expect(H.autoBlock(null, cfg)).toBeNull();
  });

  test('never over a run in flight', () => {
    expect(H.autoBlock(entry({ handoff: { state: 'closing', at: T } }), cfg)).toBe('in-progress');
  });

  test('a Cancel or Dismiss stands until a person TYPES into the session again', () => {
    expect(H.autoBlock(entry({ handoffDeclinedAt: T - 5 * MIN }), cfg)).toBe('declined');
    // A typed prompt after it lifts it; one before it does not.
    expect(H.autoBlock(entry({ handoffDeclinedAt: T - 5 * MIN, prompt: { text: 'x', at: T - 4 * MIN } }), cfg)).toBeNull();
    expect(H.autoBlock(entry({ handoffDeclinedAt: T - 5 * MIN, prompt: { text: 'x', at: T - 5 * MIN } }), cfg)).toBe('declined');
  });

  test('a run that ended kept or failed is not retried until a person types again', () => {
    for (const state of H.TERMINAL_STATES) {
      expect(H.autoBlock(entry({ handoff: { state, at: T - 5 * MIN } }), cfg)).toBe('tried');
      expect(H.autoBlock(entry({ handoff: { state, at: T - 5 * MIN }, prompt: { text: 'x', at: T - MIN } }), cfg)).toBeNull();
    }
  });

  test('a run records who started it, and the wire says so', () => {
    expect(H.startRun(T, 'b.md', 'auto').trigger).toBe('auto');
    expect(H.startRun(T, 'b.md', 'forced').trigger).toBe('forced');
    expect(H.startRun(T, 'b.md').trigger).toBe('manual');
    expect(H.startRun(T, 'b.md', 'bogus').trigger).toBe('manual');
    expect(H.publicRun(H.startRun(T, 'b.md', 'auto')).trigger).toBe('auto');
  });

  test('a log line carries what judging a hand-off needs', () => {
    const run = { ...H.startRun(T - 2 * MIN, 'b.md', 'auto'), state: 'kept', reason: 'unsaved-work',
      verdict: { canClose: false, why: 'unpushed' }, successorId: 's', successorName: 'x (2)' };
    expect(H.logRecord('kept', 'id1', run, T, { name: 'x' })).toEqual({
      at: new Date(T).toISOString(), event: 'kept', id: 'id1', trigger: 'auto', name: 'x',
      state: 'kept', reason: 'unsaved-work', verdict: { canClose: false, why: 'unpushed' },
      successorId: 's', successorName: 'x (2)', briefFile: 'b.md', tookMs: 2 * MIN,
    });
  });
});

test.describe('review fixes (#345)', () => {
  test('never while someone is typing: a keystroke within the idle window blocks it', () => {
    const e = { handoff: null, prompt: { text: 'w', at: T - 40 * MIN } };
    expect(H.autoBlock(e, cfg, { now: T, inputAt: T - 2 * MIN })).toBe('typing');
    expect(H.autoBlock(e, cfg, { now: T, inputAt: T - 11 * MIN })).toBeNull();
    // Unknown (after a reload) is not a block: the hook gates still hold.
    expect(H.autoBlock(e, cfg, { now: T })).toBeNull();
  });

  test('the prompts web-terminal types itself are not a person typing', () => {
    const { classifyUserTurn, typedTextOf, USER_KINDS } = require('../lib/user-turn');
    for (const p of [H.wrapUpPrompt({ briefFile: 'b.md', scriptPath: 's.js' }), H.successorPrompt({ briefFile: 'b.md', oldName: 'x' })]) {
      expect(classifyUserTurn(p).kind).toBe(USER_KINDS.SYSTEM);
      expect(typedTextOf(p)).toBe('');
    }
    // So the wrap-up's own UserPromptSubmit cannot lift a Cancel (lib/session-brief.js).
    const B = require('../lib/session-brief');
    const e = B.foldHook({ ...B.emptyEntry(), prompt: { text: 'w', at: T - MIN } }, 'UserPromptSubmit',
      { prompt: H.wrapUpPrompt({ briefFile: 'b.md', scriptPath: 's.js' }) }, T);
    expect(e.prompt).toEqual({ text: 'w', at: T - MIN });
  });

  test('server.js records every client keystroke, and never its own prompt', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    const ws = src.slice(src.indexOf('Send keystrokes as a TYPE_PTY_IN binary frame'));
    // #470 - every keystroke, but not a terminal's own replies (lib/ansi.js onlyTerminalReports).
    const head = ws.slice(0, 900);
    expect(head).toContain("const typed = buf.toString('utf8');");
    expect(head).toContain('if (!ansiLib.onlyTerminalReports(typed)) {');
    expect(head).toContain('_lastInputAt.set(id, Date.now());');
    // #479 - and the same keystrokes are what the composer-draft fold reads.
    expect(head).toContain('noteComposerInput(id, typed);');
    const tp = src.slice(src.indexOf('function typePrompt'));
    const body = tp.slice(0, tp.indexOf('\n}'));
    expect(body).not.toContain('_lastInputAt');
    // The server's own prompt is never a person's draft.
    expect(body).not.toContain('noteComposerInput');
  });
});

// #630 - a child past the child size is told once, on a tool result, to hand itself off at its next finished
// step; it asks, and the ordinary hand-off runs when that turn ends. The server's use of these is in
// handoff-routes.spec.js.
test.describe('a big child hands itself off (#630)', () => {
  const noteAt = (entry, over = {}) => H.selfNoteBlock(entry, over.cfg || cfg,
    { body: {}, parentId: 'lead', dispatcher: false, hold: false, frozen: false, ...over });

  test('the note: only a child, only the main agent, once, and never against a switch', () => {
    expect(noteAt(null)).toBeNull();
    expect(noteAt(null, { parentId: null })).toBe('no-lead');
    expect(noteAt(null, { body: { agent_id: 'sub-1' } })).toBe('subagent');
    expect(noteAt({ selfHandoffNote: { at: T } })).toBe('sent');
    expect(noteAt({ hidden: true })).toBe('hidden');
    expect(noteAt(null, { cfg: H.handoffConfig({ enabled: false }) })).toBe('auto-off');
    expect(noteAt(null, { cfg: H.handoffConfig({ auto: false }) })).toBe('auto-off');
    expect(noteAt({ handoffDeclinedAt: T })).toBe('declined');
    expect(noteAt({ handoff: { state: 'wrapping' } })).toBe('in-progress');
    expect(noteAt({ handoff: { state: 'kept', at: T } })).toBe('tried');
    expect(noteAt(null, { dispatcher: true })).toBe('dispatcher');
    expect(noteAt(null, { hold: true })).toBe('restart-hold');
    expect(noteAt(null, { frozen: true })).toBe('usage-freeze');
  });

  test('the size is the child one, or a smaller general one', () => {
    const child = { spawn: { parentId: 'lead' } };
    expect(H.sizeThresholdFor(cfg, { metrics: { budget: BUDGET }, ...child })).toBe(200_000);
    expect(H.sizeThresholdFor(cfg, { metrics: { budget: BUDGET } })).toBe(BUDGET.handoffAt);
    expect(H.sizeThresholdFor(cfg, { metrics: null, ...child })).toBe(200_000);
    expect(H.sizeThresholdFor(H.handoffConfig({ ctxThreshold: 100_000 }), child)).toBe(100_000);
    expect(H.sizeThresholdFor(cfg, {})).toBeNull();
  });

  test('the note says the size, the command to run, and not to stop mid-task', () => {
    const n = H.selfHandoffNote({ threshold: 200_000, scriptPath: 'C:\\x y\\scripts\\wt-handoff.js' });
    expect(n).toContain('200k');
    expect(n).toContain('node "C:/x y/scripts/wt-handoff.js" ask');
    expect(n).toContain('Do not stop mid-task');
    expect(n).toContain('automatic note');
  });

  test('asking: only a session that was told, and not against a switch', () => {
    const told = { selfHandoffNote: { at: T } };
    const ask = (e, over = {}) => H.askBlock(e, over.cfg || cfg, { dispatcher: false, hold: false, frozen: false, ...over });
    expect(ask(told)).toBeNull();
    expect(ask(null)).toBe('not-asked');
    expect(ask({})).toBe('not-asked');
    expect(ask(told, { cfg: H.handoffConfig({ auto: false }) })).toBe('auto-off');
    expect(ask({ ...told, handoffDeclinedAt: T })).toBe('declined');
    expect(ask({ ...told, handoff: { state: 'wrapping' } })).toBe('in-progress');
    expect(ask({ ...told, handoff: { state: 'kept', at: T } })).toBe('tried');
    expect(ask(told, { dispatcher: true })).toBe('dispatcher');
    expect(ask(told, { hold: true })).toBe('restart-hold');
    expect(ask(told, { frozen: true })).toBe('usage-freeze');
  });

  test('the ask is due when its turn ends, and gone when another turn starts', () => {
    const own = { session_id: 'conv-1' };
    let e = { selfHandoffNote: { at: T, conversation: 'conv-1' }, handoffAsk: { at: T } };
    const due = (x, at) => H.askDue(x, at, cfg);
    expect(due(e, T + 5 * MIN)).toBe(false);
    e = H.noteAskHook(e, 'PostToolUse', own, T + 1);
    expect(due(e, T + 5 * MIN)).toBe(false);
    e = H.noteAskHook(e, 'Stop', own, T + 2);
    // A short settle: another Stop hook may still hold the turn open.
    expect(due(e, T + 2)).toBe(false);
    expect(due(e, T + 2 + MIN)).toBe(true);
    // A second Stop does not move the time it ended.
    expect(H.noteAskHook(e, 'Stop', own, T + 9)).toBe(e);
    e = H.noteAskHook(e, 'UserPromptSubmit', own, T + 10);
    expect(e.handoffAsk).toBeUndefined();
    expect(due(e, T + 5 * MIN)).toBe(false);
    const none = { prompt: null };
    expect(H.noteAskHook(none, 'Stop', own, T)).toBe(none);
    expect(H.noteAskHook(null, 'Stop', own, T)).toBeNull();
  });

  test('only the told conversation ends or drops the ask: a nested claude -p inherits the hook variables', () => {
    const e = { selfHandoffNote: { at: T, conversation: 'conv-1' }, handoffAsk: { at: T } };
    expect(H.noteAskHook(e, 'Stop', { session_id: 'nested' }, T + 2)).toBe(e);
    expect(H.noteAskHook(e, 'UserPromptSubmit', { session_id: 'nested' }, T + 2)).toBe(e);
    const ended = H.noteAskHook(e, 'Stop', { session_id: 'conv-1' }, T + 2);
    expect(ended.handoffAsk.endedAt).toBe(T + 2);
    // Once the asking turn is over, ANY new prompt is a new turn: after /clear or a relaunch the
    // session speaks with another conversation id, and the old ask must not hand THAT one off.
    expect(H.noteAskHook(ended, 'UserPromptSubmit', { session_id: 'after-clear' }, T + 3).handoffAsk).toBeUndefined();
  });

  test('the successor of an automatic hand-off is told only once it has grown since it was first seen', () => {
    const at = { threshold: 200_000, handoffAt: 300_000 };
    // Any other child: the size alone.
    expect(H.selfNoteSizeDue({}, 200_000, at)).toBe(true);
    expect(H.selfNoteSizeDue({}, 199_999, at)).toBe(false);
    expect(H.selfNoteSizeDue({}, null, at)).toBe(false);
    expect(H.selfNoteSizeDue({}, 250_000, { threshold: null })).toBe(false);
    // A successor: its first reading is kept (and stays), and it must grow past it.
    const fresh = { autoSuccessor: { startTokens: null } };
    expect(H.selfNoteSizeDue(fresh, 250_000, at)).toBe(false);
    const seen = H.noteFirstSize(fresh, 190_000);
    expect(seen.autoSuccessor).toEqual({ startTokens: null, firstTokens: 190_000 });
    expect(H.noteFirstSize(seen, 999_000)).toBe(seen);
    expect(H.selfNoteSizeDue(seen, 239_999, at)).toBe(false);
    expect(H.selfNoteSizeDue(seen, 240_000, at)).toBe(true);
    // Never held past its budget's own hand-off point; and the size at a later Stop is not the base.
    expect(H.selfNoteSizeDue(H.noteFirstSize(fresh, 290_000), 300_000, at)).toBe(true);
    expect(H.selfNoteSizeDue(H.noteStartSize(H.noteFirstSize(fresh, 80_000), 210_000), 210_000, at)).toBe(true);
    const other = { prompt: null };
    expect(H.noteFirstSize(other, 100_000)).toBe(other);
    expect(H.noteFirstSize(fresh, null)).toBe(fresh);
  });

  /** Just stopped, nothing reported, small: every JUDGEMENT gate would say no. */
  function justAsked() {
    const r = candidate();
    r.spawn = { parentId: 'lead' };
    r.metrics = { ctx: 5, ctxWindow: 1_000_000, budget: BUDGET };
    r.brief = { hidden: false, turnAt: T - 2 * MIN, stoppedAt: T - 1000, wait: null, items: [], handoff: null };
    r.reason = null;
    return r;
  }

  test('an asked hand-off skips every judgement gate', () => {
    expect(judge(justAsked()).why).toBe('recent');
    expect(judge(justAsked(), { asked: true })).toMatchObject({ suggest: true, why: null });
  });

  test('an asked hand-off skips no safety gate', () => {
    const why = (mutate) => { const r = justAsked(); mutate(r); return judge(r, { asked: true }).why; };
    expect(why((r) => { r.status = 'working'; })).toBe('not-idle');
    expect(why((r) => { r.waitingFor = { kind: 'question' }; })).toBe('waiting');
    expect(why((r) => { r.compacting = true; })).toBe('compacting');
    expect(why((r) => { r.agentReady = false; })).toBe('not-ready');
    expect(why((r) => { r.usageLimit = { waiting: true }; })).toBe('capped');
    expect(why((r) => { r.brief.hidden = true; })).toBe('hidden');
    expect(why((r) => { r.brief.handoff = { state: 'wrapping' }; })).toBe('in-progress');
    expect(why((r) => { r.reason = { kind: 'you' }; })).toBe('reason-you');
    expect(why((r) => { r.reason = { kind: 'menu' }; })).toBe('reason-menu');
    expect(judge(justAsked(), { asked: true, cfg: H.handoffConfig({ enabled: false }) }).why).toBe('disabled');
  });

  test('a wait on itself holds an asked hand-off only for work a successor cannot start again', () => {
    const waiting = (tasks) => {
      const r = justAsked();
      r.reason = { kind: 'self', text: 'x', source: tasks.length ? 'background' : 'reported' };
      r.backgroundTasks = tasks;
      return judge(r, { asked: true }).why;
    };
    expect(waiting([])).toBeNull();
    expect(waiting([{ kind: 'command' }, { kind: 'monitor' }])).toBeNull();
    for (const kind of ['agent', 'child', 'wakeup', 'cron']) expect(waiting([{ kind }])).toBe('reason-self');
    // Without the ask, the same wait still holds.
    const r = justAsked(); r.reason = { kind: 'self', source: 'reported' }; r.brief.stoppedAt = T - 15 * MIN; r.brief.turnAt = T - 16 * MIN;
    expect(judge(r).why).toBe('reason-self');
  });

  test('the registry names the hook the note rides on; other agents have none', () => {
    expect(agents.handoffPolicy('claude').noteEvent).toBe('PostToolUse');
    expect(agents.isHandoffNoteEvent('PostToolUse')).toBe(true);
    expect(agents.isHandoffNoteEvent('PreToolUse')).toBe(false);
    expect(agents.handoffPolicy('codex')).toBeNull();
    expect(agents.handoffPolicy(null)).toBeNull();
  });

  test('a hand-off the child asked for is the automation at work, everywhere that asks', () => {
    expect(H.AUTOMATIC_TRIGGERS).toEqual(['auto', 'self']);
    // The run keeps its trigger (the rig first recorded 'self' as 'manual': startRun's own list).
    for (const t of ['auto', 'self', 'manual', 'forced', 'supervisor']) expect(H.startRun(T, 'b.md', t).trigger).toBe(t);
    const journal = require('../lib/session-journal');
    for (const t of H.AUTOMATIC_TRIGGERS) expect(journal.handoffRecord({ id: 'a', to: 'b', at: T, trigger: t }).trigger).toBe(t);
    expect(H.startRun(T, 'b.md', 'nonsense').trigger).toBe('manual');
    expect(require('../lib/work-items').handoffEvent({ trigger: 'self' })).toBe('context-budget');
  });
});

// #770 - a service session is never handed off: a second "Duet bridge" environment would start beside it.
test.describe('a service session is never handed off (#770)', () => {
  const svc = () => ({ ...candidate(), service: 'duet-bridge' });

  test('handoffCandidate says "service", and a forced hand-off does not skip it', () => {
    expect(judge(candidate()).suggest).toBe(true); // the same row without the flag is offered
    expect(judge(svc())).toMatchObject({ suggest: false, why: 'service', ctxTokens: 320_000 });
    expect(H.FORCEABLE_GATES).not.toContain('service');
    // Also as the session's own ask (#630): the judgement gates are skipped, this safety gate is not.
    expect(judge(svc(), { asked: true })).toMatchObject({ suggest: false, why: 'service' });
  });

  test('the note and the ask are refused for a service session', () => {
    const none = { body: {}, parentId: 'lead', dispatcher: false, hold: false, frozen: false };
    expect(H.selfNoteBlock(null, cfg, { ...none, service: false })).toBeNull();
    expect(H.selfNoteBlock(null, cfg, { ...none, service: true })).toBe('service');
    expect(H.selfNoteBlock(null, cfg, { ...none, service: () => true })).toBe('service');
    const told = { selfHandoffNote: { at: T } };
    expect(H.askBlock(told, cfg, { ...none, service: false })).toBeNull();
    expect(H.askBlock(told, cfg, { ...none, service: true })).toBe('service');
  });
});

test.describe('#886 a successor that has started no turn', () => {
  const cfg = H.handoffConfig(null);
  const T = 1_000_000;
  const verifying = { state: 'verifying', sentAt: T, verdict: { canClose: true }, successorId: 'a'.repeat(36), successorName: 'x (2)' };

  test('Enter is due every resendMs while verifying, and only then', () => {
    expect(H.resendDue(verifying, T + cfg.resendMs - 1, cfg)).toBe(false);
    expect(H.resendDue(verifying, T + cfg.resendMs, cfg)).toBe(true);
    expect(H.resendDue({ ...verifying, resentAt: T + cfg.resendMs }, T + cfg.resendMs + 1, cfg)).toBe(false);
    expect(H.resendDue({ ...verifying, state: 'spawning' }, T + cfg.resendMs, cfg)).toBe(false);
    expect(cfg.resendMs).toBeLessThan(cfg.successorTimeoutMs);
  });

  test('never into a selector, a menu, a turn, a question or a person\'s draft', () => {
    const ok = { status: 'active', agentReady: true };
    expect(H.resendRefusal(ok)).toBeNull();
    expect(H.resendRefusal({ ...ok, agentReady: false })).toBe('not-ready');
    expect(H.resendRefusal({ ...ok, blockedPrompt: { id: 'trust' } })).toBe('blocked-prompt');
    expect(H.resendRefusal({ ...ok, inMenu: true })).toBe('menu');
    expect(H.resendRefusal({ ...ok, status: 'waiting' })).toBe('waiting');
    expect(H.resendRefusal({ ...ok, status: 'working' })).toBe('working');
    expect(H.resendRefusal(ok, { draft: true })).toBe('draft');
  });

  test('a failure after the wrap-up is the successor\'s; the notes fit one server prompt', () => {
    const failed = H.fail(verifying, 'successor-not-up', T);
    expect(H.successorFailed(failed)).toBe(true);
    expect(H.successorFailed(H.fail({ state: 'wrapping' }, 'no-brief', T))).toBe(false);
    const heb = String.fromCodePoint(0x5d0).repeat(100);
    const note = H.failureNote({ ...failed, successorName: heb });
    expect(note).toContain(verifying.successorId);
    expect(note).toMatch(/You still hold this work/);
    const kids = Array.from({ length: 9 }, (_, i) => ({ id: `${i}`.repeat(36), name: heb }));
    const where = { oldId: 'b'.repeat(36), script: 'C:\\somewhere\\long\\enough\\web-terminal\\scripts\\wt-family.js' };
    const kidsNote = H.childrenNote(kids, where);
    expect(kidsNote).toContain(kids[0].id);
    expect(kidsNote).toMatch(/and 7 more/);
    const allNote = H.childrenNote(null, where);
    expect(allNote).toContain(`move-children ${where.oldId} me`);
    for (const text of [note, kidsNote, allNote]) {
      expect(require('../lib/safe-prompt').promptOf({ text, tag: 'hand-off' }).error).toBeUndefined();
    }
  });
});

test.describe('#886 the failure note passes the block its own failed run raises', () => {
  const S = require('../lib/safe-prompt');
  const failed = { state: 'failed', reason: 'successor-not-up', at: 2000, verdict: { canClose: true } };
  const row = { agent: 'claude', agentReady: true, status: 'idle' };
  const why = (handoff, ownFailure) => S.promptRefusal(row, { brief: { handoff, turnAt: 1000 }, startedAt: 0, now: 10 * 60 * 60 * 1000, ownFailure });

  test('only the hand-off itself, and only after a failure that had its verdict', () => {
    expect(why(failed, false)).toBe('handed-off');
    expect(why(failed, true)).toBeNull();
    expect(why({ ...failed, state: 'kept' }, true)).toBe('handed-off');
    expect(why({ ...failed, verdict: null }, true)).toBe('handed-off');
  });
});

test.describe('#886 the first prompt on the launch line', () => {
  const { withLaunchPrompt, withoutLaunchPrompt } = require('../lib/launch-prompt');
  const A = require('../lib/agents');
  const isClaude = (w) => A.commandLaunches('claude', w);

  test('right after the program, quoted for the shell, and only where it can be placed', () => {
    expect(withLaunchPrompt('claude --model sonnet --add-dir a b', 'read "C:\\x\\b.md" of \'x\' $HOME', isClaude))
      .toBe(`claude 'read "C:\\x\\b.md" of '\\''x'\\'' $HOME' --model sonnet --add-dir a b`);
    expect(withLaunchPrompt('cd /w && claude -c; echo done', 'go', isClaude)).toBe("cd /w && claude 'go' -c; echo done");
    expect(withLaunchPrompt('echo claude', 'go', isClaude)).toBeNull();
    expect(withLaunchPrompt('claude "$(cat f)"', 'go', isClaude)).toBeNull();
    expect(withLaunchPrompt('claude', 'two\nlines', isClaude)).toBeNull();
    expect(withLaunchPrompt('claude', 'x'.repeat(3000), isClaude)).toBeNull();
    // What goes on the line comes off it again, so a later hand-off does not carry it.
    const line = withLaunchPrompt('claude --model sonnet', 'go on', isClaude);
    expect(withoutLaunchPrompt(line, A.launchGrammar('claude'), isClaude)).toBe('claude --model sonnet');
  });

  test('a turn already seen outranks the clock, an unanswered create is not a refusal, a late start drops the note', () => {
    const H = require('../lib/handoff');
    const cfg = H.handoffConfig(null);
    const late = 10 * cfg.successorTimeoutMs;
    const ve = { state: 'verifying', at: 100, sentAt: 100 };
    expect(H.overrun(ve, late, cfg)).toBe('successor-not-up');
    expect(H.overrun(ve, late, cfg, 99)).toBe('successor-not-up');
    expect(H.overrun(ve, late, cfg, 101)).toBeNull();
    expect(H.overrun({ state: 'spawning', at: 100 }, late, cfg, 101)).toBeNull();
    expect(H.createUncertain(new Error('RPC createSession timed out after 30000ms'))).toBe(true);
    expect(H.createUncertain(new Error('worker disconnected'))).toBe(true);
    expect(H.createUncertain(new Error('worker-client: not connected'))).toBe(false);
    expect(H.createUncertain(new Error('command too long'))).toBe(false);
    expect(H.noteStale({ successorId: 's' }, { turnAt: 5 })).toBe(true);
    expect(H.noteStale({ successorId: 's' }, {})).toBe(false);
    expect(H.noteStale({ successorId: null }, { turnAt: 5 })).toBe(false); // the children note
  });

  test('a launched prompt is never re-sent', () => {
    const run = { state: 'verifying', sentAt: 1, launched: true };
    expect(H.resendDue(run, 10 ** 9, H.handoffConfig(null))).toBe(false);
  });
});
