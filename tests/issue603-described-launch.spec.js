// @ts-check
// #603 - the companion's New session "What should it do?" builds `claude --dangerously-skip-permissions '<text>'`
// (ai-terminal/lib/util/launch_command.dart). That launch prompt must be dropped on every resume (#360): a cold
// restart (lib/restore-command.js), a hand-off successor (lib/handoff.js freshLaunchCommand) - or the task is typed
// again into the conversation that already did it. The commands below are EXACTLY what the app builds for the same
// texts (ai-terminal/test/mc_sessions_home_test.dart "the command line" asserts the same strings on the Dart side):
// plain single quotes, a quote written '\'', control characters turned into spaces, a leading '-' given a space.
// The first cut used ANSI-C quoting ($'...'), which lib/launch-prompt.js refuses to read: the prompt stayed on the
// resume line (final review of #603).
const { test, expect } = require('@playwright/test');
const { resolveRestoreRunCommand } = require('../lib/restore-command');
const H = require('../lib/handoff');
const agents = require('../lib/agents');

const BASE = 'claude --dangerously-skip-permissions';
const BUILT = [
  `${BASE} 'fix the bug'`,
  `${BASE} 'it'\\''s $HOME \`id\` "q" !! and $(id)'`,
  `${BASE} ' - a pasted bullet'`,
  `${BASE} ' --resume abc'`,
  `${BASE} 'two lines and a tab'`,
  `${BASE} 'back\\slash'`,
];

test.describe('#603 a described New session drops its prompt on resume', () => {
  test('a cold restart resumes the conversation without the task', () => {
    for (const c of BUILT) expect(resolveRestoreRunCommand({ autoCommand: c, claudeSessionId: 'abc-123' }), c).toBe(`${BASE} --resume abc-123`);
  });

  test('a hand-off successor starts fresh without the old task', () => {
    const launches = (c) => agents.commandLaunches('claude', c);
    for (const c of BUILT) expect(H.freshLaunchCommand(c, launches, agents.handoffPolicy('claude'), agents.launchGrammar('claude')), c).toBe(BASE);
  });

  test('negative: the ANSI-C form the first cut built is NOT stripped (why the app must not use it)', () => {
    expect(resolveRestoreRunCommand({ autoCommand: `${BASE} $'fix the bug'`, claudeSessionId: 'abc-123' })).toContain('fix the bug');
  });
});
