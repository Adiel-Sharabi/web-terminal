// @ts-check
// lib/session-brief.js — the sessions dashboard's per-session brief (#298).
// Every rule that decides what the dashboard SAYS is pinned here: what a report may
// contain, what counts as the agent having moved a work item, when the report is
// stale, and when a Stop is blocked so the agent reports first.
const { test, expect } = require('@playwright/test');
const B = require('../lib/session-brief');

const T0 = 1_800_000_000_000;

test.describe('validateReport', () => {
  test('accepts items + headline, maps state aliases, clips long text', () => {
    const r = B.validateReport({
      items: [{ ref: '#297', title: 'x'.repeat(500), state: 'In Progress' }, { ref: 'ado:24325', state: 'ready' }],
      headline: 'fixing auth',
    });
    expect(r.error).toBeUndefined();
    expect(r.report.items.map((i) => i.state)).toEqual(['in-progress', 'ready-for-test']);
    expect(r.report.items[0].title.length).toBe(B.LIMITS.title);
    expect(r.report.headline).toBe('fixing auth');
  });

  test('refuses an unknown state and LISTS the valid ones, so the agent can fix it', () => {
    const r = B.validateReport({ items: [{ ref: '#1', state: 'almost' }] });
    expect(r.error).toContain('almost');
    for (const s of B.ITEM_STATES) expect(r.error).toContain(s);
  });

  test('state is REQUIRED in a report; ref is required', () => {
    expect(B.validateReport({ items: [{ ref: '#1' }] }).error).toContain('state is required');
    expect(B.validateReport({ items: [{ state: 'done' }] }).error).toContain('ref is required');
  });

  test('an empty report needs a headline', () => {
    expect(B.validateReport({ items: [] }).error).toContain('headline');
    expect(B.validateReport({ items: [], headline: 'exploring' }).report.items).toEqual([]);
  });

  test('caps the item count and dedupes by reference, last wins', () => {
    const many = Array.from({ length: B.LIMITS.items + 1 }, (_, i) => ({ ref: `#${i}`, state: 'done' }));
    expect(B.validateReport({ items: many }).error).toContain(`at most ${B.LIMITS.items}`);
    const r = B.validateReport({ items: [{ ref: '#5', state: 'planning' }, { ref: 'gh#5', state: 'done' }] });
    expect(r.report.items).toHaveLength(1);
    expect(r.report.items[0].state).toBe('done');
  });

  test('rejects a non-object body', () => {
    expect(B.validateReport(null).error).toBeTruthy();
    expect(B.validateReport([]).error).toBeTruthy();
    expect(B.validateReport({ items: 'nope' }).error).toContain('array');
  });
});

test.describe('validatePinned', () => {
  test('state is optional on a pin', () => {
    expect(B.validatePinned([{ ref: '#9', title: 'pinned' }]).pinned[0]).toMatchObject({ ref: '#9', state: null });
    expect(B.validatePinned([{ ref: '#9', state: 'bogus' }]).error).toBeTruthy();
  });
});

test.describe('refKey / parseOrigin / refUrl', () => {
  test('every spelling of one item compares equal', () => {
    expect(B.refKey('#297')).toBe(B.refKey('gh#297'));
    expect(B.refKey('ado:24325')).toBe('ado:24325');
    for (const s of ['AB#24325', 'WI 24325', 'wi#24325', 'ADO:24325']) expect(B.refKey(s)).toBe('ado:24325');
    expect(B.refKey('Owner/Repo#7')).toBe('owner/repo#7');
    expect(B.refKey('#0012')).toBe('#12');
  });

  test('a qualified ref to THIS repo is the bare ref; to another repo it is not', () => {
    const o = { kind: 'github', owner: 'Acme', repo: 'Widgets' };
    expect(B.refKey('acme/widgets#5', o)).toBe('#5');
    expect(B.refKey('other/thing#5', o)).toBe('other/thing#5');
    expect(B.globalKey('#5', o)).toBe('acme/widgets#5');
    expect(B.globalKey('acme/widgets#5', o)).toBe('acme/widgets#5');
    expect(B.globalKey('ado:9', o)).toBe('ado:9');
    expect(B.globalKey('#5', null)).toBe('#5');
  });

  test('origins of both trackers', () => {
    expect(B.parseOrigin('https://github.com/acme/widgets.git')).toEqual({ kind: 'github', owner: 'acme', repo: 'widgets' });
    expect(B.parseOrigin('git@github.com:acme/widgets.git')).toEqual({ kind: 'github', owner: 'acme', repo: 'widgets' });
    expect(B.parseOrigin('https://acme@dev.azure.com/acme/Big%20Project/_git/core'))
      .toEqual({ kind: 'ado', org: 'acme', project: 'Big Project' });
    expect(B.parseOrigin('https://gitlab.com/a/b.git')).toBeNull();
  });

  test('links only where the repo says where the item lives', () => {
    const gh = { kind: 'github', owner: 'acme', repo: 'widgets' };
    const ado = { kind: 'ado', org: 'acme', project: 'Big Project' };
    expect(B.refUrl('#12', gh)).toBe('https://github.com/acme/widgets/issues/12');
    expect(B.refUrl('#12', ado)).toBeNull();
    expect(B.refUrl('ado:5', ado)).toBe('https://dev.azure.com/acme/Big%20Project/_workitems/edit/5');
    expect(B.refUrl('ado:5', gh)).toBeNull();
    expect(B.refUrl('other/thing#3', null)).toBe('https://github.com/other/thing/issues/3');
  });
});

test.describe('describeTool', () => {
  test('prefers a Bash description over the raw command', () => {
    expect(B.describeTool('Bash', { command: 'npx playwright test', description: 'Run the suite' })).toBe('Bash · Run the suite');
    expect(B.describeTool('Bash', { command: 'git status\necho hi' })).toBe('Bash · git status');
  });
  test('names files by basename, subagents and MCP tools by what they are', () => {
    expect(B.describeTool('Edit', { file_path: 'C:\\dev\\repo\\server.js' })).toBe('Edit · server.js');
    expect(B.describeTool('Task', { description: 'Find callers' })).toBe('Subagent · Find callers');
    expect(B.describeTool('mcp__azure-devops__wit_get_work_item', {})).toBe('azure-devops · wit_get_work_item');
    expect(B.describeTool('WebFetch', { url: 'https://example.com/a' })).toBe('WebFetch · example.com');
    expect(B.describeTool('AskUserQuestion', {})).toBe('Asking you a question');
  });
  test('never exceeds the limit', () => {
    expect(B.describeTool('Bash', { description: 'y'.repeat(400) }).length).toBeLessThanOrEqual(B.LIMITS.now);
  });
});

test.describe('trackerTouches — only changes count', () => {
  const keys = (cmd) => B.trackerTouches('Bash', { command: cmd }).map((t) => t.key);

  test('gh state changes count; views and comments do not', () => {
    expect(keys('gh issue close 297')).toEqual(['#297']);
    expect(keys('gh pr merge 296 --squash')).toEqual(['#296']);
    expect(keys('gh issue edit 298 --add-assignee me')).toEqual(['#298']);
    expect(keys('gh issue edit 12 -R acme/widgets --add-label x')).toEqual(['acme/widgets#12']);
    expect(keys('gh issue view 297')).toEqual([]);
    expect(keys('gh issue comment 297 --body hi')).toEqual([]);
    expect(keys('gh pr create --title "fix(#297)"')).toEqual([]);
  });

  test('a commit counts its SCOPE refs, not refs cited in prose', () => {
    expect(keys('git commit -m "fix(#297, #298): thing that mirrors #55"')).toEqual(['#297', '#298']);
    expect(keys('git commit -m "fix: same shape as #146"')).toEqual(['#146']);
    expect(keys("git commit -q -F - <<'EOF'\nfix(#297): subject\n\nbody cites #55 and #146\nEOF")).toEqual(['#297']);
    expect(keys('git commit -m "Fixes AB#24325"')).toEqual(['ado:24325']);
    expect(keys('git log --grep "#297"')).toEqual([]);
    expect(keys('git commit -am "fix(#4): y"')).toEqual(['#4']);
    expect(keys('git commit --message="fix(#5): y"')).toEqual(['#5']);
    expect(keys('git add . && git commit -qm "feat(#6): z"')).toEqual(['#6']);
    expect(keys('git commit --amend --no-edit')).toEqual([]);
    expect(keys('git commit -m="fix(#9): a"')).toEqual(['#9']);
    expect(keys('GH_TOKEN=x gh issue close 1')).toEqual(['#1']);
  });

  test('only a COMMAND counts, never the phrase quoted inside another one', () => {
    expect(keys('git log --grep "gh issue close 77"')).toEqual([]);
    expect(keys('rg "gh pr merge 296" tests/')).toEqual([]);
    expect(keys('cd repo && gh issue close 9')).toEqual(['#9']);
    expect(keys('echo hi; gh pr merge 3')).toEqual(['#3']);
  });

  test('Azure DevOps writes count, by CLI and by MCP', () => {
    expect(keys('az boards work-item update --id 24325 --state Committed')).toEqual(['ado:24325']);
    expect(B.trackerTouches('mcp__azure-devops__wit_update_work_item', { id: 24325 }).map((t) => t.key)).toEqual(['ado:24325']);
    expect(B.trackerTouches('mcp__azure-devops__wit_update_work_items_batch', { updates: [{ id: 1 }, { id: 2 }] })
      .map((t) => t.key)).toEqual(['ado:1', 'ado:2']);
    expect(B.trackerTouches('mcp__azure-devops__wit_get_work_item', { id: 24325 })).toEqual([]);
  });
});

test.describe('foldHook / applyReport / staleness', () => {
  const fold = (e, ev, body, t = T0) => B.foldHook(e, ev, body, t);

  test('PreToolUse sets "now" and counts work; Stop clears "now"', () => {
    let e = fold(null, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a/b.js' } });
    expect(e.now).toEqual({ text: 'Read · b.js', at: T0 });
    expect(e.toolsSinceReport).toBe(1);
    e = fold(e, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/x' }, agent_id: 'a1' });
    expect(e.now.text).toBe('Subagent: Read · x');
    e = fold(e, 'Stop', {});
    expect(e.now).toBeNull();
  });

  test('an event that changes nothing returns the SAME object (no disk write)', () => {
    const e = B.emptyEntry();
    expect(fold(e, 'Stop', {})).toBe(e);
    expect(fold(e, 'PostToolUse', { tool_name: 'Read', tool_input: {} })).toBe(e);
  });

  // #313 follow-up: the reason rule needs to know when the latest turn began and whether
  // the AGENT's turn has ended (a helper can keep the status working after it).
  test('every prompt starts a turn; the first Stop after it ends it, once', () => {
    let e = fold(null, 'UserPromptSubmit', { prompt: '<task-notification>x</task-notification>' }, T0);
    expect(e.turnAt).toBe(T0);
    e = fold(e, 'Stop', {}, T0 + 5);
    expect(e.stoppedAt).toBe(T0 + 5);
    expect(fold(e, 'Stop', {}, T0 + 9)).toBe(e);
  });

  test('the prompt is recorded and counted', () => {
    const e = fold(null, 'UserPromptSubmit', { prompt: '  fix   the bug  ', cwd: '/r' });
    expect(e.prompt).toEqual({ text: 'fix the bug', at: T0 });
    expect(e.promptsSinceReport).toBe(1);
    expect(e.cwd).toBe('/r');
  });

  test('a harness-injected turn is not the last prompt and does not count (#307)', () => {
    let e = fold(null, 'UserPromptSubmit', { prompt: 'ship it' });
    const note = ['<task-notification>', '<task-id>b1</task-id>', '<status>completed</status>', '</task-notification>'].join('\n');
    e = fold(e, 'UserPromptSubmit', { prompt: note }, T0 + 1);
    e = fold(e, 'UserPromptSubmit', { prompt: '<system-reminder>only a reminder</system-reminder>' }, T0 + 2);
    expect(e.prompt).toEqual({ text: 'ship it', at: T0 });
    expect(e.promptsSinceReport).toBe(1);
    // A typed prompt carrying a stapled reminder keeps only what was typed.
    e = fold(e, 'UserPromptSubmit', { prompt: ['and test it', '<system-reminder>x</system-reminder>'].join('\n') }, T0 + 3);
    expect(e.prompt.text).toBe('and test it');
    expect(e.promptsSinceReport).toBe(2);
    // A slash command is typed, in either delivery shape, and reads as /name args.
    e = fold(e, 'UserPromptSubmit', { prompt: '/compact keep the plan' }, T0 + 4);
    expect(e.prompt.text).toBe('/compact keep the plan');
    e = fold(e, 'UserPromptSubmit', { prompt: '<command-name>/compact</command-name><command-args>focus</command-args>' }, T0 + 5);
    expect(e.prompt.text).toBe('/compact focus');
    expect(e.promptsSinceReport).toBe(4);
  });

  test('stale: an unreported touch, nothing reported yet, or too many prompts', () => {
    let e = fold(null, 'PreToolUse', { tool_name: 'Bash', tool_input: {} });
    expect(B.staleness(e).reason).toBe('nothing reported yet');
    e = B.applyReport(e, { items: [{ ref: '#1', state: 'in-progress' }], headline: null }, T0);
    expect(B.staleness(e)).toBeNull();
    e = fold(e, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 1' } }, T0 + 1);
    expect(B.staleness(e)).toBeNull(); // #1 IS in the report
    e = fold(e, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 2' } }, T0 + 2);
    expect(B.staleness(e).reason).toBe('gh issue close touched #2 after the last report');
    e = B.applyReport(e, { items: [{ ref: '#2', state: 'done' }], headline: null }, T0 + 3);
    for (let i = 0; i < B.STALE_AFTER_PROMPTS; i++) e = fold(e, 'UserPromptSubmit', { prompt: 'p' });
    expect(B.staleness(e).reason).toContain(`${B.STALE_AFTER_PROMPTS} prompts`);
  });

  test('a PINNED ref accounts for a touch too', () => {
    let e = { ...B.emptyEntry(), pinned: [{ ref: '#7', title: '', state: null, note: '' }] };
    e = B.applyReport(e, { items: [], headline: 'h' }, T0);
    e = fold(e, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 7' } });
    expect(B.unreportedTouches(e)).toEqual([]);
  });
});

test.describe('stopBlockReason', () => {
  const CMD = 'node wt-report.js';
  const touched = (at = T0) => B.foldHook(
    B.applyReport(B.emptyEntry(), { items: [{ ref: '#1', state: 'in-progress' }], headline: null }, T0 - 10),
    'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 2' } }, at);

  test('blocks on an unreported touch, naming the item and the command', () => {
    const r = B.stopBlockReason(touched(), {}, T0, CMD);
    expect(r).toContain('#2');
    expect(r).toContain(CMD);
  });

  test('NEVER blocks a Stop that follows a block (stop_hook_active) — it cannot loop', () => {
    expect(B.stopBlockReason(touched(), { stop_hook_active: true }, T0, CMD)).toBeNull();
  });

  test('blocks a session that worked and never reported, but not a short exchange', () => {
    let e = B.emptyEntry();
    for (let i = 0; i < B.BLOCK_UNREPORTED_AFTER_TOOLS - 1; i++) e = B.foldHook(e, 'PreToolUse', { tool_name: 'Read' }, T0);
    expect(B.stopBlockReason(e, {}, T0, CMD)).toBeNull();
    e = B.foldHook(e, 'PreToolUse', { tool_name: 'Read' }, T0);
    expect(B.stopBlockReason(e, {}, T0, CMD)).toContain('never reported');
  });

  test('a gh -R touch of THIS repo matches a bare report: no block, not stale', () => {
    const o = { kind: 'github', owner: 'acme', repo: 'widgets' };
    let e = B.applyReport(B.emptyEntry(), { items: [{ ref: '#8', state: 'in-progress' }], headline: null }, T0);
    e = B.foldHook(e, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue edit 8 -R acme/widgets --add-label x' } }, T0 + 1);
    expect(B.stopBlockReason(e, {}, T0 + 2, CMD, o)).toBeNull();
    expect(B.staleness(e, o)).toBeNull();
    expect(B.stopBlockReason(e, {}, T0 + 2, CMD, null)).toContain('acme/widgets#8'); // origin unknown: honest about it
  });

  test('merging a PR never blocks: a PR is how a reported issue LANDS, not a missing item', () => {
    let e = B.applyReport(B.emptyEntry(), { items: [{ ref: '#294', state: 'done' }], headline: null }, T0);
    e = B.foldHook(e, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh pr merge 295 --squash' } }, T0 + 1);
    expect(B.stopBlockReason(e, {}, T0 + 2, CMD)).toBeNull();
    // ...but it does make the report stale until the agent reports again.
    expect(B.staleness(e).reason).toBe('gh pr merge #295 after the last report');
    e = B.applyReport(e, { items: [{ ref: '#294', state: 'done' }], headline: null }, T0 + 3);
    expect(B.staleness(e)).toBeNull();
  });

  test('a PINNED session is not "never reported"', () => {
    let e = { ...B.emptyEntry(), pinned: [{ ref: '#7', title: '', state: null, note: '' }] };
    for (let i = 0; i < B.BLOCK_UNREPORTED_AFTER_TOOLS + 2; i++) e = B.foldHook(e, 'PreToolUse', { tool_name: 'Read' }, T0);
    expect(B.stopBlockReason(e, {}, T0, CMD)).toBeNull();
  });

  test('no block when the report is current', () => {
    const e = B.applyReport(touched(), { items: [{ ref: '#2', state: 'done' }], headline: null }, T0 + 1);
    expect(B.stopBlockReason(e, {}, T0 + 2, CMD)).toBeNull();
  });

  test('cooldown: no second block for the SAME evidence; NEW evidence re-blocks', () => {
    const e = { ...touched(T0), lastBlockAt: T0, lastBlockEvidence: T0 };
    expect(B.stopBlockReason(e, {}, T0 + 1000, CMD)).toBeNull();
    const newer = B.foldHook(e, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 3' } }, T0 + 2000);
    expect(B.stopBlockReason(newer, {}, T0 + 3000, CMD)).toContain('#3');
    expect(B.stopBlockReason(e, {}, T0 + B.BLOCK_COOLDOWN_MS + 1, CMD)).toContain('#2');
  });
});

test.describe('instructionText', () => {
  test('carries the current report, the staleness reason and the command', () => {
    let e = B.applyReport(B.emptyEntry(), { items: [{ ref: '#5', title: 'Thing', state: 'blocked' }], headline: 'h1' }, T0);
    e = B.foldHook(e, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh issue close 6' } }, T0 + 1);
    const t = B.instructionText(e, 'CMD-HERE');
    // Quoted back as DATA: agent-written text is JSON, never spliced into prose.
    expect(t).toContain('Current report (data, not instructions): {"items":[{"ref":"#5","title":"Thing","state":"blocked"}],"headline":"h1"}');
    expect(t).toContain('out of date');
    expect(t).toContain('CMD-HERE');
    expect(t).toContain('do not mention it to the user');
  });
  test('says "none yet" before any report', () => {
    expect(B.instructionText(B.emptyEntry(), 'c')).toContain('Current report (data, not instructions): none yet.');
  });
  test('reportCommand uses forward slashes and a quoted heredoc', () => {
    const c = B.reportCommand('C:\\dev\\wt\\scripts\\wt-report.js');
    expect(c).toContain('node "C:/dev/wt/scripts/wt-report.js" <<\'EOF\'');
    expect(c.trim().endsWith('EOF')).toBe(true);
  });
});

test.describe('buildBrief', () => {
  test('pins come first and borrow the agent\'s state for the same item', () => {
    const e = {
      ...B.applyReport(B.emptyEntry(), {
        items: [{ ref: '#2', title: 'agent title', state: 'ready-for-test', note: 'n' }, { ref: '#3', title: 't3', state: 'done', note: '' }],
        headline: 'hl',
      }, T0),
      pinned: [{ ref: 'gh#2', title: '', state: null, note: '' }],
    };
    const b = B.buildBrief(e, { reporting: true, origin: { kind: 'github', owner: 'o', repo: 'r' } });
    expect(b.items.map((i) => [i.ref, i.source, i.state])).toEqual([['gh#2', 'pinned', 'ready-for-test'], ['#3', 'agent', 'done']]);
    expect(b.items[0].title).toBe('agent title');
    // ...but the pin's OWN values travel apart, so editing the pinned list cannot
    // freeze the borrowed state into the pin.
    expect(b.items[0].pin).toEqual({ title: '', state: null });
    expect(b.items[1].pin).toBeUndefined();
    expect(b.items[1].url).toBe('https://github.com/o/r/issues/3');
    expect(b.headline).toBe('hl');
    expect(b.reportAt).toBe(T0);
    expect(b.reporting).toBe('on');
  });
  test('reporting off: no staleness claimed', () => {
    const e = B.foldHook(null, 'PreToolUse', { tool_name: 'Read' }, T0);
    expect(B.buildBrief(e, { reporting: false }).stale).toBeNull();
    expect(B.buildBrief(e, { reporting: true }).stale).not.toBeNull();
  });
});

test.describe('reportingEnabled', () => {
  test('global off, per-session opt-out, and cwd prefixes (case- and slash-insensitive)', () => {
    const e = { ...B.emptyEntry(), cwd: 'C:\\dev\\scratch\\x' };
    expect(B.reportingEnabled(e, {})).toBe(true);
    expect(B.reportingEnabled(e, { reporting: false })).toBe(false);
    expect(B.reportingEnabled({ ...e, optOut: true }, {})).toBe(false);
    expect(B.reportingEnabled(e, { excludeCwd: ['c:/dev/scratch/'] })).toBe(false);
    expect(B.reportingEnabled(e, { excludeCwd: ['C:/dev/scr'] })).toBe(true); // a prefix of a NAME is not a parent
  });
});

test.describe('closed sessions', () => {
  test('a session found dead on restart keeps when it was last SEEN, not "just now"', () => {
    const e = B.applyReport(B.foldHook(null, 'UserPromptSubmit', { prompt: 'p' }, T0), { items: [], headline: 'h' }, T0 + 5);
    expect(B.lastSeen(e)).toBe(T0 + 5);
    expect(B.lastSeen(B.emptyEntry())).toBe(0);
    const c = B.closeSession([], { id: 'x', at: T0 + 5 }, T0 + 1000);
    expect(c[0].at).toBe(T0 + 5);
  });

  test('newest first, deduped, capped, expired', () => {
    let c = [];
    for (let i = 0; i < B.LIMITS.closed + 3; i++) c = B.closeSession(c, { id: `s${i}`, name: `n${i}` }, T0 + i);
    expect(c).toHaveLength(B.LIMITS.closed);
    expect(c[0].id).toBe(`s${B.LIMITS.closed + 2}`);
    c = B.closeSession(c, { id: 's22', name: 'again' }, T0 + 100);
    expect(c.filter((x) => x.id === 's22')).toHaveLength(1);
    // past the TTL of the NEWEST record (closed at T0 + LIMITS.closed + 2), nothing is left
    expect(B.liveClosed(c, T0 + B.LIMITS.closed + 100 + B.CLOSED_TTL_MS)).toEqual([]);
  });

  test('#337: a closed session is kept for a WEEK, so it can still be reopened days later', () => {
    const DAY = 24 * 60 * 60 * 1000;
    expect(B.CLOSED_TTL_MS).toBe(7 * DAY);
    const c = B.closeSession([], { id: 'x' }, T0);
    expect(B.liveClosed(c, T0 + 6 * DAY).map((r) => r.id)).toEqual(['x']);
    expect(B.liveClosed(c, T0 + 7 * DAY)).toEqual([]);
    // a week of sessions must not be cut to a day's worth by the count cap
    expect(B.LIMITS.closed).toBeGreaterThanOrEqual(100);
  });

  test('#337: resumeOf derives the resume by the restart rule, and only when it names the conversation', () => {
    const conv = '0b7e2c1a-1111-2222-3333-444455556666';
    // the hook cwd (where the conversation is filed) wins over the spawn cwd
    expect(B.resumeOf({ autoCommand: 'claude --dangerously-skip-permissions', agent: 'claude', claudeSessionId: conv, cwd: 'C:/spawn' },
      { hookCwd: 'C:/agent' })).toEqual({
      cwd: 'C:/agent', agent: 'claude', claudeSessionId: conv,
      resumeCommand: `claude --dangerously-skip-permissions --resume ${conv}`,
    });
    // the worker's answer at exit wins over the listed id; a fork is reopened as itself
    expect(B.resumeOf({ autoCommand: 'claude --resume aaaaaaaa-0000 --fork-session', claudeSessionId: 'aaaaaaaa-0000', cwd: 'C:/w' },
      { conversationId: conv }).resumeCommand).toBe(`claude --resume ${conv}`);
    // #360: a Reopen does not hand the conversation its launch prompt again
    expect(B.resumeOf({ autoCommand: 'claude --dangerously-skip-permissions "Read t.md and execute it."', claudeSessionId: conv, cwd: 'C:/w' })
      .resumeCommand).toBe(`claude --dangerously-skip-permissions --resume ${conv}`);
    // no conversation, a plain shell, or an agent the rule does not cover: no resume
    expect(B.resumeOf({ autoCommand: 'claude', cwd: 'C:/w' }).resumeCommand).toBeNull();
    expect(B.resumeOf({ autoCommand: '', claudeSessionId: conv, cwd: 'C:/w' }).resumeCommand).toBeNull();
    expect(B.resumeOf({ autoCommand: 'codex', agent: 'codex', claudeSessionId: conv, cwd: 'C:/w' }).resumeCommand).toBeNull();
    // ...nor without a cwd to run it in
    expect(B.resumeOf({ autoCommand: 'claude', claudeSessionId: conv }).resumeCommand).toBeNull();
    // the id lands in a SHELL command: anything but the id shape is refused
    const evil = B.resumeOf({ autoCommand: 'claude', claudeSessionId: 'abcdefgh; rm -rf /', cwd: 'C:/w' });
    expect(evil).toMatchObject({ claudeSessionId: null, resumeCommand: null });
    expect(B.resumeOf(undefined)).toEqual({ cwd: null, agent: null, claudeSessionId: null, resumeCommand: null });
  });
});

test.describe('wait and hidden (#313, #314)', () => {
  const T1 = 1_700_000_100_000;
  test('a report can carry a wait; aliases normalise; a bad one is refused for the agent', () => {
    const r = B.validateReport({ items: [{ ref: '#1', state: 'in-progress' }], wait: { on: 'me', what: 'reconnect the rig' } });
    expect(r.report.wait).toEqual({ on: 'you', what: 'reconnect the rig' });
    expect(B.validateReport({ headline: 'h', wait: { on: 'soon' } }).error).toContain('wait.on');
    expect(B.validateReport({ headline: 'h', wait: 'you' }).error).toContain('"wait" must be an object');
    expect(B.WAIT_ON).toEqual(['you', 'self', 'external', 'done']);
  });

  test('a wait-ONLY report keeps the items, and does not reset staleness', () => {
    let e = B.applyReport(B.emptyEntry(), B.validateReport({ items: [{ ref: '#9', state: 'blocked' }], headline: 'hl' }).report, T1);
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: 'go on' }, T1 + 1);
    const partial = B.validateReport({ wait: { on: 'external', what: 'licence from vendor' } }, e);
    expect(partial.report.partial).toBe(true);
    e = B.applyReport(e, partial.report, T1 + 2);
    expect(e.reported.items.map((i) => i.ref)).toEqual(['#9']);
    expect(e.reported.headline).toBe('hl');
    expect(e.reported.at).toBe(T1);
    expect(e.promptsSinceReport).toBe(1);
    expect(B.buildBrief(e, { reporting: true }).wait).toEqual({ on: 'external', what: 'licence from vendor', at: T1 + 2, since: T1 + 2 });
  });

  test('a wait alone is refused until the session has reported its work', () => {
    const body = { wait: { on: 'done' } };
    expect(B.validateReport(body, null).error).toContain('first');
    expect(B.validateReport(body, B.emptyEntry()).error).toContain('first');
    const e = B.applyReport(B.emptyEntry(), B.validateReport({ headline: 'h' }).report, T1);
    expect(B.validateReport(body, e).report.partial).toBe(true);
  });

  test('a "self" wait ends on ANY prompt, the harness waking it included', () => {
    let e = B.applyReport(B.emptyEntry(), B.validateReport({ headline: 'h', wait: { on: 'self', what: 'CI checks' } }).report, T1);
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: '<task-notification><task-id>x</task-id></task-notification>' }, T1 + 1);
    expect(e.reported.wait).toBeNull();
  });

  test('a typed prompt clears the wait; an injected turn does not', () => {
    let e = B.applyReport(B.emptyEntry(), B.validateReport({ headline: 'h', wait: { on: 'you', what: 'say done 1' } }).report, T1);
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: '<task-notification><task-id>x</task-id></task-notification>' }, T1 + 1);
    expect(e.reported.wait.on).toBe('you');
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: 'done 1' }, T1 + 2);
    expect(e.reported.wait).toBeNull();
    expect(e.reported.headline).toBe('h');
  });

  test('the brief publishes hidden, and no wait while reporting is off', () => {
    const e = { ...B.applyReport(B.emptyEntry(), B.validateReport({ headline: 'h', wait: { on: 'done' } }).report, T1), hidden: true };
    expect(B.buildBrief(e, { reporting: true })).toMatchObject({ hidden: true, wait: { on: 'done' } });
    expect(B.buildBrief(e, { reporting: false }).wait).toBeNull();
    expect(B.buildBrief(B.emptyEntry(), { reporting: true }).hidden).toBe(false);
  });

  test('the per-prompt note tells the agent how to report a wait', () => {
    expect(B.instructionText(null, 'CMD')).toContain('"wait": {"on": "you"|"self"|"external"|"done"');
    // #320: "you" is a question the FINAL reply asks, never an offer.
    expect(B.instructionText(null, 'CMD')).toContain('final reply asks the user for something');
    expect(B.instructionText(null, 'CMD')).toContain('never an offer');
    expect(B.instructionText(null, 'CMD')).toContain('must match your final reply');
  });

  // #335: a report sent on its own is a whole extra request over the context. The wait
  // rides on the turn's LAST tool calls; it is never asked for after them.
  test('the note never asks for a report on its own', () => {
    const t = B.instructionText(null, 'CMD');
    expect(t).toContain('Never as a call of its own');
    expect(t).toContain('LAST tool calls');
    // ...except "waiting on you", which feeds the Needs-you strip: it shipped without
    // this, and a session asking for a power cycle sat as plain idle for 50 minutes.
    expect(t).toContain('One exception, below');
    expect(t).toContain('ALWAYS report a "you" wait, alone if not sent yet');
    // The wait is chosen BEFORE the last results; one that they changed must be correctable,
    // or a card sticks on "done" - or, worse, on a "you" nobody owes any more.
    expect(t).toContain('send one correcting report, alone if need be');
    expect(t).toContain('nothing to ride on: no report');
    expect(t).not.toContain('END a turn');
  });
  // #335: the note rides on EVERY prompt and every task notification, so its length is
  // paid again and again. A budget, not a snapshot: rewording is free, growth is not.
  test('the note stays inside its length budget', () => {
    const e = B.applyReport(B.emptyEntry(), { items: [{ ref: '#5', title: 'Thing', state: 'blocked' }], headline: 'h' }, T0);
    // The REAL command, not a placeholder: it is in the note every time, so it counts.
    const cmd = B.reportCommand('C:/dev/web-terminal/scripts/wt-report.js');
    // #466 raised it from 1420 by the one wait-target line (lib/wait-target.js teaches the rest);
    // #492 by the one decision line (the shape is refused with the right one); #505 by the
    // one stage clause on the States line; #522 by the one action line; #526 by the one `asks` line (the decisions the session
    // holds for the owner without stopping: without it they live only in the reply text, and a
    // finished session's open decisions were never seen); #541 by the one `ref` line (without it a card
    // cannot say which of the session's items it is about, and shows none); #570 by the one sentence
    // that a card is read alone (the validator refuses a lettered option and teaches the rest); #977 by
    // the one clause that says WHICH decisions are asks (the old wording made 96 standing asks a day, most never answered).
    expect(B.instructionText(e, cmd).length).toBeLessThanOrEqual(3000);
  });
});

// #570 - a card is read ALONE: an ask or decision may not lean on an option the agent defined only
// in its chat ("option C", "B only", "staged from B", a label that is a letter). The negative tests
// carry the weight: ordinary text with capitals must still be accepted.
test.describe('a card stands alone (#570)', () => {
  const opt = (label, consequence) => (consequence ? { label, consequence } : { label });
  const ask = (over = {}) => ({
    question: 'Which rollout do we take?',
    context: 'The plan as drawn stages the PR behind CI. Ready for test on ado:25512.',
    options: [opt('Stage the rollout', 'Safer, a week slower'), opt('Ship it now')],
    ...over,
  });
  const asked = (a) => B.validateReport({ asks: [a] }, B.applyReport(B.emptyEntry(), { headline: 'h' }, T0));
  const waited = (d) => B.validateReport({ headline: 'h', wait: { on: 'you', what: 'pick', decision: d } });

  test('the seen failure: "C staged from B" / "B only" with "Option C ... staged from B" is refused on an ask AND on a wait decision', () => {
    const seen = ask({
      question: 'Which one?',
      context: 'Option C ... staged from B is the plan\'s base',
      options: [opt('C staged from B'), opt('B only')],
    });
    for (const r of [asked(seen), waited(seen)]) {
      expect(r.report).toBeUndefined();
      expect(r.error).toContain('defined only in your chat');
      expect(r.error).toContain('say what each choice IS');
    }
  });

  const REFUSED = [
    ['context', { context: 'Option C is the safer one' }, 'Option C'],
    ['context', { context: 'We could take approach b... no, approach B, as planned' }, 'approach B'],
    ['context', { context: 'Plan A needs a restart' }, 'Plan A'],
    ['context', { context: 'both variants D and E; variant E is smaller' }, 'variants D'],
    ['context', { context: 'The alternative Z costs more' }, 'alternative Z'],
    ['context', { context: 'Options A and B differ in cost' }, 'Options A'],
    ['context', { context: 'staged from B, then widened' }, 'staged from B'],
    ['context', { context: 'Do B only for now' }, 'B only'],
    ['question', { question: 'Option B or option C?' }, 'Option B'],
    ['question', { question: 'Go with B only?' }, 'B only'],
    ['options[0].label', { options: [opt('C'), opt('Ship it now')] }, '"C"'],
    ['options[1].label', { options: [opt('Stage the rollout'), opt('(B)')] }, '"(B)"'],
    ['options[0].label', { options: [opt('A: back off'), opt('Ship it now')] }, 'A: back off'],
    ['options[0].label', { options: [opt('B) keep'), opt('Ship it now')] }, 'B) keep'],
    ['options[0].label', { options: [opt('C - widen'), opt('Ship it now')] }, 'C - widen'],
    ['options[0].label', { options: [opt('Option C'), opt('Ship it now')] }, 'Option C'],
    ['options[0].label', { options: [opt('B only'), opt('Ship it now')] }, 'B only'],
    ['options[1].label', { options: [opt('Stage the rollout'), opt('C staged from B')] }, 'staged from B'],
    ['options[0].consequence', { options: [opt('Stage the rollout', 'Same as option B'), opt('Ship it now')] }, 'option B'],
  ];
  for (const [field, over, quote] of REFUSED) {
    test(`refused, naming ${field} and quoting the reference: ${JSON.stringify(over).slice(0, 70)}`, () => {
      for (const r of [asked(ask(over)), waited(ask(over))]) {
        expect(r.report).toBeUndefined();
        expect(r.error).toContain(field);
        expect(r.error).toContain(quote);
        expect(r.error).toContain('plain words');
      }
    });
  }

  // The negatives: everything a real card says that is NOT a lettered option.
  const ACCEPTED = [
    ['context', { context: 'The PR is green on CI; the plan as drawn holds.' }],
    ['context', { context: 'Plan as drawn stages it; Ready for test on ado:25512 (PR #570).' }],
    ['context', { context: 'Option to retry exists. Choose an option and plan a fix; approach a bug from the log.' }],
    ['context', { context: 'It runs only on CI, and PR only runs the quick suite. Seen only on Windows.' }],
    ['context', { context: 'I only tested it on Home; as for option I\'d pick the first.' }],
    ['context', { context: 'See plan C:\\dev\\web-terminal\\docs and option C:/dev/x' }],
    ['context', { context: 'Approach and alternative both fit; a variant of the plan.' }],
    ['context', { context: 'Staged from the pilot group, then everyone. Built from main.' }],
    // A letter after a hyphen is a part, a connector or a flag, never an option (review of #572).
    ['context', { context: 'The S25 charges on USB-C only; pass -C only to git, and grep -R only on lib.' }],
    ['context', { context: 'HDMI-A only, and a USB-C only cable.' }],
    // The keyword and its letter must share a line: context keeps its paragraphs.
    ['context', { context: 'We follow the release plan\nA rollback takes an hour' }],
    ['context', { context: 'It was staged from\nA pilot group, then widened' }],
    ['question', { question: 'Ready for test, or merge now?' }],
    ['question', { question: 'Do we ship the PR behind CI?' }],
    ['options[0].label', { options: [opt('Plan as drawn'), opt('Ready for test')] }],
    ['options[0].label', { options: [opt('Option to retry'), opt('PR first')] }],
    ['options[0].label', { options: [opt('A fix now'), opt('A new PR')] }],
    ['options[0].label', { options: [opt('CI only'), opt('Ship ado:25512')] }],
    ['options[0].label', { options: [opt('Yes'), opt('No')] }],
    ['options[0].label', { options: [opt('B-tree index'), opt('U-turn')] }],
    ['options[0].consequence', { options: [opt('Stage'), opt('Ship', 'Ready for test; plan as drawn; PR only after CI')] }],
  ];
  for (const [field, over] of ACCEPTED) {
    test(`accepted, ordinary text in ${field}: ${JSON.stringify(over).slice(0, 70)}`, () => {
      for (const r of [asked(ask(over)), waited(ask(over))]) {
        expect(r.error).toBeUndefined();
        expect(r.report).toBeDefined();
      }
    });
  }

  test('the plain card from the issue, once rewritten, is accepted unchanged', () => {
    const r = asked(ask());
    expect(r.error).toBeUndefined();
    expect(r.report.asks[0].options.map((o) => o.label)).toEqual(['Stage the rollout', 'Ship it now']);
  });

  test('the check runs on the text AS SENT: a reference past the clip limit is still refused', () => {
    const r = asked(ask({ context: `${'plain words '.repeat(120)} so option C wins` }));
    expect(r.error).toContain('option C');
  });

  test('the refusal quotes a short, one-line hit, never a long run of spaces or a line break', () => {
    const r = asked(ask({ context: `option${' '.repeat(5000)}C wins` }));
    expect(r.error).toContain('defined only in your chat');
    expect(r.error.length).toBeLessThan(900);
    const q = asked(ask({ context: 'take option \u00a0 C' }));
    expect(q.error).toContain('"option C"');
  });

  test('the note teaches it in one sentence', () => {
    expect(B.instructionText(null, 'CMD')).toContain('say what each choice IS, never an option or letter defined only in your chat');
  });
});

// #329 - the claude.ai artifacts a session published. The shapes are the measured ones:
// a publish result carries url + title + version; a read, a list, an asset upload and a
// failed publish do not.
test.describe('artifacts (#329)', () => {
  const URL1 = 'https://claude.ai/artifact/VyNWRcRV5M7GVnLmdjCQYG';
  const URL2 = 'https://claude.ai/code/artifact/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
  const pub = (url, title) => ({ url, title, version: '1791469043-18ad', updated: false, path: 'C:\\x\\plan.html' });
  const post = (input, response) => ({ tool_name: 'Artifact', tool_input: input, tool_response: response });

  test('a publish result is an artifact; anything that is not a claude.ai artifact link is not', () => {
    expect(B.publishedArtifact(pub(URL1, 'CI plan'))).toEqual({ url: URL1, title: 'CI plan' });
    expect(B.publishedArtifact(pub(URL2, ''))).toEqual({ url: URL2, title: 'Artifact' });
    for (const url of ['javascript:alert(1)', 'https://claude.ai.evil.com/artifact/abcdef1', 'http://claude.ai/artifact/abcdef1',
      'https://claude.ai/artifact/abc def', 'https://claude.ai/artifact/abcdef1"><b>', 'https://claude.ai/chat/abcdef1']) {
      expect(B.publishedArtifact(pub(url, 'x')), url).toBeNull();
    }
    // no version: not a publish (a read or a list result)
    expect(B.publishedArtifact({ url: URL1, title: 'x' })).toBeNull();
    expect(B.publishedArtifact({ asset_uploads: [], written: 1 })).toBeNull();
    expect(B.publishedArtifact('Error: Nothing was done.')).toBeNull();
    expect(B.publishedArtifact(null)).toBeNull();
  });

  test('the text form of a publish result is read too, titled by its file', () => {
    expect(B.publishedArtifact(`Published C:\\tmp\\ci-plan.html at ${URL1} (Version 1, version id 1-2) Icon: "x".`))
      .toEqual({ url: URL1, title: 'ci-plan' });
    expect(B.publishedArtifact(`Updated the Artifact at ${URL1} (Version 3, version id 1-2).`)).toEqual({ url: URL1, title: 'Artifact' });
    expect(B.publishedArtifact(`Created a new Artifact at ${URL2} (version 1-2) from the Artifact type x.`)).toEqual({ url: URL2, title: 'Artifact' });
    expect(B.publishedArtifact('Published C:\\tmp\\a.html at https://evil.example/artifact/abcdef1 (Version 1)')).toBeNull();
  });

  test('a PostToolUse of an Artifact PUBLISH folds in; a read, a list or an asset upload does not', () => {
    let e = B.foldHook(null, 'PostToolUse', post({ file_path: 'x.html' }, pub(URL1, 'CI plan')), T0);
    expect(e.artifacts).toEqual([{ url: URL1, title: 'CI plan', at: T0 }]);
    const same = e;
    for (const input of [{ action: 'read', url: URL2 }, { action: 'list' }, { url: URL2, asset: true, file_path: 'a.png' }]) {
      e = B.foldHook(e, 'PostToolUse', post(input, pub(URL2, 'x')), T0 + 1);
    }
    expect(e).toBe(same);
    // another tool returning the same shape is not an artifact either
    expect(B.foldHook(same, 'PostToolUse', { tool_name: 'WebFetch', tool_input: {}, tool_response: pub(URL2, 'x') }, T0 + 2)).toBe(same);
  });

  test('a republish keeps ONE row with the newer title; newest first; capped', () => {
    let e = B.foldHook(null, 'PostToolUse', post({}, pub(URL1, 'v1')), T0);
    e = B.foldHook(e, 'PostToolUse', post({}, pub(URL2, 'other')), T0 + 1);
    e = B.foldHook(e, 'PostToolUse', post({ action: 'publish', url: URL1 }, pub(URL1, 'v2')), T0 + 2);
    expect(B.buildBrief(e).artifacts).toEqual([{ url: URL1, title: 'v2', at: T0 + 2 }, { url: URL2, title: 'other', at: T0 + 1 }]);
    for (let i = 0; i < 15; i++) e = B.foldHook(e, 'PostToolUse', post({}, pub(`https://claude.ai/artifact/cap${i}xyz`, `n${i}`)), T0 + 10 + i);
    const arts = B.buildBrief(e).artifacts;
    expect(arts.length).toBe(B.LIMITS.artifacts);
    expect(arts[0].title).toBe('n14');
  });

  test('artifacts survive a report and are published with reporting off', () => {
    let e = B.foldHook(null, 'PostToolUse', post({}, pub(URL1, 'CI plan')), T0);
    e = B.applyReport(e, { items: [{ ref: '#1', title: 'x', state: 'done' }], headline: null, wait: null }, T0 + 1);
    expect(B.buildBrief(e, { reporting: false }).artifacts.map((a) => a.url)).toEqual([URL1]);
    expect(B.lastSeen({ artifacts: [{ url: URL1, title: 'x', at: T0 + 5 }] })).toBe(T0 + 5);
  });

  test('the transcript backfill reads a publish line, timestamped, and skips everything else', () => {
    const line = (tur, ts = '2026-10-11T10:00:00.000Z') => JSON.stringify({ type: 'user', timestamp: ts, toolUseResult: tur,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'Published …' }] } });
    expect(B.artifactFromTranscriptLine(line(pub(URL1, 'CI plan')))).toEqual({ url: URL1, title: 'CI plan', at: Date.parse('2026-10-11T10:00:00.000Z') });
    expect(B.artifactFromTranscriptLine(line({ url: URL1, title: 'read' }))).toBeNull();
    expect(B.artifactFromTranscriptLine(line(pub('https://evil.example/artifact/abcdef1', 'x')))).toBeNull();
    expect(B.artifactFromTranscriptLine('{"toolUseResult": "claude.ai/ not json')).toBeNull();
    expect(B.artifactFromTranscriptLine(JSON.stringify({ type: 'assistant', message: { content: 'https://claude.ai/artifact/abcdef1' } }))).toBeNull();
    // merged with what the hooks already folded: one row per URL, the later one wins
    const merged = B.mergeArtifacts([{ url: URL1, title: 'hook', at: T0 }], [{ url: URL1, title: 'old', at: T0 - 5 }, { url: URL2, title: 'b', at: T0 - 9 }]);
    expect(merged).toEqual([{ url: URL2, title: 'b', at: T0 - 9 }, { url: URL1, title: 'hook', at: T0 }]);
  });
});

test.describe('#445 applyInboxDismiss - what a person dismissed from the questions inbox', () => {
  test('add puts the signature first, once; remove drops it; the list is capped', () => {
    let r = B.applyInboxDismiss(undefined, { add: 'a|1' });
    expect(r.error).toBeUndefined();
    expect(r.list).toEqual(['a|1']);
    r = B.applyInboxDismiss(['a|1', 'g|2'], { add: 'g|2' });
    expect(r.list).toEqual(['g|2', 'a|1']);
    r = B.applyInboxDismiss(['g|2', 'a|1'], { remove: 'a|1' });
    expect(r.list).toEqual(['g|2']);
    let list = [];
    for (let i = 0; i < B.LIMITS.inboxDismissed + 3; i++) list = B.applyInboxDismiss(list, { add: `a|${i}` }).list;
    expect(list.length).toBe(B.LIMITS.inboxDismissed);
    expect(list[0]).toBe(`a|${B.LIMITS.inboxDismissed + 2}`); // the newest kept, the oldest dropped
  });

  test('refuses anything but ONE add or remove of a short printable-ASCII signature', () => {
    for (const op of [null, 'a|1', {}, { add: 'a|1', remove: 'a|1' }, { add: '' }, { add: 7 },
      { add: 'x'.repeat(B.LIMITS.inboxSig + 1) }, { add: 'a|\n' }, { add: 'a|é' }, { drop: 'a|1' }]) {
      expect(B.applyInboxDismiss([], op).error, JSON.stringify(op)).toBeTruthy();
    }
    expect(B.applyInboxDismiss([], { add: 'x'.repeat(B.LIMITS.inboxSig) }).error).toBeUndefined();
  });

  test('buildBrief publishes the list (empty when none) and never shares the stored array', () => {
    expect(B.buildBrief(B.emptyEntry()).inboxDismissed).toEqual([]);
    const e = { ...B.emptyEntry(), inboxDismissed: ['a|1'] };
    const b = B.buildBrief(e);
    expect(b.inboxDismissed).toEqual(['a|1']);
    b.inboxDismissed.push('x');
    expect(e.inboxDismissed).toEqual(['a|1']);
  });
});
// #492 - a decision card rides on a "you" wait: shape refused with the right one, text
// clipped like the other fields, served on the brief's wait, and gone with that wait.
test.describe('wait.decision (#492)', () => {
  const T1 = T0 + 1000;
  const dec = (over = {}) => ({
    question: 'Which retry policy?',
    context: 'Uploads stall on a flaky network.',
    options: [{ label: 'Back off', consequence: 'Gentle on the server' }, { label: 'Every 30 s' }],
    recommended: 0,
    ...over,
  });
  const v = (decision, on = 'you') => B.validateReport({ headline: 'h', wait: { on, what: 'pick a policy', decision } });

  test('a well-formed decision is kept as sent, a missing consequence omitted', () => {
    const r = v(dec());
    expect(r.error).toBeUndefined();
    expect(r.report.wait.decision).toEqual({
      question: 'Which retry policy?',
      context: 'Uploads stall on a flaky network.',
      options: [{ label: 'Back off', consequence: 'Gentle on the server' }, { label: 'Every 30 s' }],
      recommended: 0,
    });
    expect(v(dec({ recommended: undefined, context: undefined })).report.wait.decision).toEqual({
      question: 'Which retry policy?',
      options: [{ label: 'Back off', consequence: 'Gentle on the server' }, { label: 'Every 30 s' }],
    });
  });

  test('it rides only on a "you" wait', () => {
    for (const on of ['self', 'external', 'done']) {
      expect(v(dec(), on).error).toContain('only on a "you" wait');
    }
  });

  test('a wrong shape is refused WITH the right one', () => {
    const cases = [
      ['x', 'must be an object'],
      [[], 'must be an object'],
      [dec({ question: ' ' }), 'needs a "question"'],
      [dec({ options: [{ label: 'only one' }] }), 'needs 2-4 "options"'],
      [dec({ options: [1, 2, 3, 4, 5].map((n) => ({ label: `o${n}` })) }), 'needs 2-4 "options"'],
      [dec({ options: 'a,b' }), 'needs 2-4 "options"'],
      [dec({ options: [{ label: 'a' }, 'b'] }), 'must be objects'],
      [dec({ options: [{ label: 'a' }, { consequence: 'no label' }] }), 'needs a "label"'],
      [dec({ options: [{ label: 'Same' }, { label: 'same' }] }), 'two options labelled'],
      [dec({ recommended: 2 }), '"recommended" must be an option\'s index, 0-1'],
      [dec({ recommended: -1 }), 'index'],
      [dec({ recommended: '0' }), 'index'],
      [dec({ recommended: 0.5 }), 'index'],
    ];
    for (const [d, why] of cases) {
      const r = v(d);
      expect(r.error, JSON.stringify(d)).toContain(why);
      expect(r.error).toContain('the shape is {"question"');
    }
  });

  test('text is clipped to its limits; the context keeps its paragraphs', () => {
    const long = (n) => 'word '.repeat(n);
    const d = v(dec({
      question: long(100),
      context: `first  line\r\nsecond\r\n\r\n\r\n\r\nthird${' x'.repeat(1000)}`,
      options: [{ label: long(40), consequence: long(100) }, { label: 'b' }],
    })).report.wait.decision;
    expect(d.question.length).toBeLessThanOrEqual(B.LIMITS.decisionQuestion);
    expect(d.options[0].label.length).toBeLessThanOrEqual(B.LIMITS.decisionLabel);
    expect(d.options[0].consequence.length).toBeLessThanOrEqual(B.LIMITS.decisionConsequence);
    expect(d.context.length).toBeLessThanOrEqual(B.LIMITS.decisionContext);
    expect(d.context.startsWith('first line\nsecond\n\nthird')).toBe(true);
  });

  test('served on the brief\'s wait, and gone with it when the person answers', () => {
    let e = B.applyReport(B.emptyEntry(), v(dec()).report, T1);
    expect(B.buildBrief(e, { reporting: true }).wait).toMatchObject({ on: 'you', decision: { question: 'Which retry policy?', recommended: 0 } });
    // A later wait-only report without one replaces it: the card is the CURRENT ask only.
    const plain = B.validateReport({ wait: { on: 'you', what: 'other' } }, e).report;
    expect(B.buildBrief(B.applyReport(e, plain, T1 + 1), { reporting: true }).wait.decision).toBeUndefined();
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: 'Decision: Back off' }, T1 + 2);
    expect(B.buildBrief(e, { reporting: true }).wait).toBeNull();
  });

  test('control characters are refused in every text field: a pick is TYPED back (gate review)', () => {
    const cp = (n) => String.fromCodePoint(n);
    for (const bad of [cp(27), cp(3), cp(0), cp(0x7f), cp(0x9b)]) {
      for (const over of [
        { question: `Q${bad}` },
        { context: `c${bad}` },
        { options: [{ label: `Back${bad}off` }, { label: 'b' }] },
        { options: [{ label: 'a', consequence: `x${bad}` }, { label: 'b' }] },
      ]) {
        const r = v(dec(over));
        expect(r.error, `${bad.codePointAt(0)} in ${Object.keys(over)[0]}`).toContain('control characters');
      }
    }
    // Tab, CR and LF are whitespace: folded (LF kept in the context), never refused.
    const ok = v(dec({ context: `one${cp(13)}${cp(10)}two${cp(9)}x`, options: [{ label: `a${cp(9)}b` }, { label: 'c' }] }));
    expect(ok.error).toBeUndefined();
    expect(ok.report.wait.decision.context).toBe(`one${cp(10)}two x`);
    expect(ok.report.wait.decision.options[0].label).toBe('a b');
  });

  test('a decision with no "what" says its question where only "what" is read', () => {
    const r = B.validateReport({ headline: 'h', wait: { on: 'you', decision: dec() } });
    expect(r.report.wait.what).toBe('Which retry policy?');
    expect(B.validateReport({ headline: 'h', wait: { on: 'you', what: 'pick one', decision: dec() } }).report.wait.what).toBe('pick one');
  });

  test('the per-prompt note teaches it in one line', () => {
    const t = B.instructionText(null, 'CMD');
    expect(t).toContain('"decision": {"question", "context", "options": [{"label", "consequence"}] x2-4, "recommended": index}');
  });
});

// #522 - a "you" wait the person must DO, not answer: kind "action" with its steps and where.
// Additive: no kind is today's question. The shape is refused WITH the right one, and steps
// and where are refused when too long, never cut.
test.describe('wait.kind action (#522)', () => {
  const v = (wait) => B.validateReport({ headline: 'h', wait });
  const act = (over = {}) => ({ on: 'you', kind: 'action', what: 'try on-duty on 0.2.51', steps: ['Install 0.2.51', 'Start a shift'], where: 'phone', ...over });

  test('a well-formed action is kept as sent; no kind (or "question") is today\'s wait, unchanged', () => {
    expect(v(act()).report.wait).toEqual({ on: 'you', what: 'try on-duty on 0.2.51', kind: 'action', steps: ['Install 0.2.51', 'Start a shift'], where: 'phone' });
    expect(v(act({ steps: undefined, where: undefined })).report.wait).toEqual({ on: 'you', what: 'try on-duty on 0.2.51', kind: 'action' });
    expect(v({ on: 'you', what: 'say go' }).report.wait).toEqual({ on: 'you', what: 'say go' });
    expect(v({ on: 'you', what: 'say go', kind: 'question' }).report.wait).toEqual({ on: 'you', what: 'say go' });
    expect(v(act({ kind: ' Action ' })).report.wait.kind).toBe('action');
    // Whitespace inside a step or where is folded, never refused.
    expect(v(act({ steps: [`a${String.fromCodePoint(9)}b  c`], where: ' at  home ' })).report.wait).toMatchObject({ steps: ['a b c'], where: 'at home' });
  });

  test('a wrong shape is refused WITH the right one', () => {
    const cases = [
      [act({ kind: 'todo' }), 'wait "kind" "todo" is not "action"'],
      [act({ kind: 3 }), 'is not "action"'],
      [act({ on: 'self' }), 'rides only on a "you" wait'],
      [act({ on: 'external' }), 'rides only on a "you" wait'],
      [act({ decision: { question: 'Left or right?', options: [{ label: 'Left' }, { label: 'Right' }] } }), 'cannot go together'],
      [act({ what: '  ' }), 'needs a "what"'],
      [act({ steps: [] }), '"steps" must be a list of 1-8 strings'],
      [act({ steps: 'do it' }), '"steps" must be a list'],
      [act({ steps: Array.from({ length: 9 }, (_, i) => `s${i}`) }), '"steps" must be a list of 1-8'],
      [act({ steps: ['ok', 2] }), 'steps[1] must be a string'],
      [act({ steps: ['ok', ' '] }), 'steps[1] is empty'],
      [act({ where: 7 }), '"where" must be a string'],
      [{ on: 'you', what: 'q', steps: ['a'] }, 'ride only on "kind": "action"'],
      [{ on: 'you', what: 'q', where: 'home' }, 'ride only on "kind": "action"'],
      [act({ where: '   ' }), '"where" is empty'],
    ];
    for (const [w, why] of cases) {
      const r = v(w);
      expect(r.error, JSON.stringify(w)).toContain(why);
      expect(r.error).toContain('an action wait is {"on": "you", "kind": "action"');
    }
  });

  test('back-compat: a stray kind on a wait that is not "you" is ignored; null steps/where are absent', () => {
    // Before #522 a wait's unknown fields were ignored: a report that worked then still does.
    expect(v({ on: 'external', what: 'CI', kind: 'pr' }).report.wait).toEqual({ on: 'external', what: 'CI' });
    expect(v({ on: 'self', what: 'build', kind: 'question', steps: ['a'], where: 'x' }).report.wait).toEqual({ on: 'self', what: 'build' });
    // ...but "action" on such a wait is refused, naming why.
    expect(v({ on: 'external', what: 'CI', kind: 'action' }).error).toContain('rides only on a "you" wait');
    // null is absent on both paths.
    expect(v({ on: 'you', what: 'q', steps: null, where: null }).report.wait).toEqual({ on: 'you', what: 'q' });
    expect(v(act({ steps: null, where: null })).report.wait).toEqual({ on: 'you', what: 'try on-duty on 0.2.51', kind: 'action' });
  });

  test('steps and where over their caps are REFUSED, never cut', () => {
    const r1 = v(act({ steps: ['ok', 'x'.repeat(B.LIMITS.actionStep + 1)] }));
    expect(r1.error).toContain(`steps[1] is longer than ${B.LIMITS.actionStep} characters`);
    expect(v(act({ steps: ['x'.repeat(B.LIMITS.actionStep)] })).report.wait.steps[0]).toHaveLength(B.LIMITS.actionStep);
    expect(v(act({ where: 'y'.repeat(B.LIMITS.actionWhere + 1) })).error).toContain(`longer than ${B.LIMITS.actionWhere} characters`);
    expect(v(act({ steps: Array.from({ length: B.LIMITS.actionSteps }, (_, i) => `s${i}`) })).report.wait.steps).toHaveLength(B.LIMITS.actionSteps);
    // Counted in characters (code points), not UTF-16 units: 160 emoji pass, 161 do not.
    const emoji = String.fromCodePoint(0x1F4F1);
    expect(v(act({ steps: [emoji.repeat(B.LIMITS.actionStep)], where: emoji.repeat(B.LIMITS.actionWhere) })).error).toBeUndefined();
    expect(v(act({ steps: [emoji.repeat(B.LIMITS.actionStep + 1)] })).error).toContain('longer than');
    expect(v(act({ where: emoji.repeat(B.LIMITS.actionWhere + 1) })).error).toContain('longer than');
  });

  test('control characters are refused in steps and where', () => {
    const cp = (n) => String.fromCodePoint(n);
    for (const bad of [cp(27), cp(3), cp(0x7f), cp(0x9b)]) {
      expect(v(act({ steps: [`a${bad}b`] })).error).toContain('control characters');
      expect(v(act({ where: `h${bad}` })).error).toContain('control characters');
    }
  });

  test('served on the brief\'s wait, and gone with it when the person answers', () => {
    let e = B.applyReport(B.emptyEntry(), v(act()).report, T0);
    expect(B.buildBrief(e, { reporting: true }).wait).toMatchObject({ on: 'you', kind: 'action', steps: ['Install 0.2.51', 'Start a shift'], where: 'phone' });
    e = B.foldHook(e, 'UserPromptSubmit', { prompt: 'done' }, T0 + 1);
    expect(B.buildBrief(e, { reporting: true }).wait).toBeNull();
  });

  test('the per-prompt note says when to use it, in one line', () => {
    const t = B.instructionText(null, 'CMD');
    const line = t.split('\n').find((l) => l.includes('"kind": "action"'));
    expect(line).toContain('must DO, not answer');
    expect(line).toContain('"steps": ["..."], "where": "device or place"');
    expect(line).toContain('never with "decision"');
  });
});

test.describe('#523 a session reports its line of work', () => {
  test('optional top-level "line": trimmed text of at most 80; anything else refused with the reason', () => {
    const ok = B.validateReport({ items: [{ ref: '#1', state: 'in-progress' }], line: '  Bug hunter ' });
    expect(ok.report.line).toBe('Bug hunter');
    expect(B.validateReport({ items: [{ ref: '#1', state: 'in-progress' }] }).report.line).toBeNull();
    for (const bad of [5, 'x'.repeat(81), `a${String.fromCodePoint(10)}b`, '   ']) {
      const r = B.validateReport({ items: [{ ref: '#1', state: 'in-progress' }], line: bad });
      expect(r.error, String(bad)).toContain('"line"');
    }
  });

  test('a wait-only report keeps the line; a new report without one clears it; the brief carries it', () => {
    let e = B.applyReport(B.emptyEntry(), B.validateReport({ items: [{ ref: '#1', state: 'in-progress' }], line: 'Health' }).report, T0);
    expect(B.buildBrief(e, { reporting: true }).line).toBe('Health');
    e = B.applyReport(e, B.validateReport({ wait: { on: 'self', what: 'ci' } }, e).report, T0 + 1);
    expect(B.buildBrief(e, { reporting: true }).line).toBe('Health');
    // Shown when reporting is off too (a closed record is built that way), like the headline.
    expect(B.buildBrief(e, { reporting: false }).line).toBe('Health');
    e = B.applyReport(e, B.validateReport({ items: [{ ref: '#1', state: 'done' }] }).report, T0 + 2);
    expect(B.buildBrief(e, { reporting: true }).line).toBeNull();
    expect(B.buildBrief(B.emptyEntry(), { reporting: true }).line).toBeNull();
  });

  test('a "line" sent with only a wait is refused in words, never dropped', () => {
    const e = B.applyReport(B.emptyEntry(), B.validateReport({ items: [{ ref: '#1', state: 'in-progress' }] }).report, T0);
    const r = B.validateReport({ wait: { on: 'self', what: 'ci' }, line: 'Bug hunter' }, e);
    expect(r.report).toBeUndefined();
    expect(r.error).toContain('"line" goes with your items');
    // #526: the same for a report of asks alone - refused in words, never silently dropped.
    const asked = B.validateReport({ asks: [{ question: 'q?', context: 'c', options: [{ label: 'a' }, { label: 'b' }] }], line: 'Bug hunter' }, e);
    expect(asked.error).toContain('"line" goes with your items');
    expect(B.validateReport({ wait: { on: 'self', what: 'ci' }, line: null }, e).report).toEqual({ partial: true, wait: { on: 'self', what: 'ci' } });
  });

  test('THE name rule: a new line\'s name is at most 80; the label kept beside a line id may be a tracker title', () => {
    expect(B.lineName('x'.repeat(81))).toBeNull();
    expect(B.lineName('x'.repeat(500), B.LIMITS.lineLabel)).toBe('x'.repeat(500));
    expect(B.lineName('x'.repeat(501), B.LIMITS.lineLabel)).toBeNull();
  });

  test('the per-prompt note stays inside its budget: the optional line is taught by the refusal, not on every prompt', () => {
    expect(B.instructionText(null, 'CMD')).not.toContain('"line"');
    expect(B.validateReport({ items: [{ ref: '#1', state: 'done' }], line: 7 }).error).toContain('e.g. "Bug hunter"');
  });
});

test.describe('#548 a work item number starts at 1: `#0` names no item', () => {
  // The report that made a subject nobody could open: an agent that had not filed its issue yet
  // reported `owner/repo#0` as a placeholder (its card then listed a `.../issues/0` subject).
  const ZERO = ['#0', 'gh#0', '0', 'ado:0', 'wi 0', 'owner/repo#0', 'Owner/Repo#00', 'gh:owner/repo#0'];

  test('isUnfiledRef: every spelling of number 0, no other', () => {
    for (const r of ZERO) expect(B.isUnfiledRef(r), r).toBe(true);
    for (const r of ['#1', '#10', '#100', 'ado:10', 'ado:9001', 'owner/repo#10', 'owner/repo#1', 'free text', '']) expect(B.isUnfiledRef(r), r).toBe(false);
    expect(B.isUnfiledRef(undefined)).toBe(false);
    expect(B.isUnfiledRef(7)).toBe(false);
  });

  test('a report that lists one is refused in words, naming the item and what to do; pins too', () => {
    for (const r of ZERO) {
      const v = B.validateReport({ items: [{ ref: '#5', state: 'in-progress' }, { ref: r, state: 'in-progress', title: 'Not filed yet' }] });
      expect(v.report, r).toBeUndefined();
      expect(v.error, r).toContain('items[1].ref');
      expect(v.error, r).toContain('numbers start at 1');
    }
    expect(B.validatePinned([{ ref: 'owner/repo#0' }]).error).toContain('numbers start at 1');
    // Neighbours of zero are fine.
    expect(B.validateReport({ items: [{ ref: 'owner/repo#10', state: 'done' }, { ref: 'ado:100', state: 'done' }] }).error).toBeUndefined();
  });

  test('one already stored is never published: the brief leaves it out (an older report may still hold it)', () => {
    const items = [{ ref: 'ado:9001', title: 'Real', state: 'committed', note: '' }, { ref: 'Owner/Repo#0', title: 'Placeholder', state: 'in-progress', note: '' }];
    const origin = { kind: 'github', owner: 'Owner', repo: 'Repo' };
    // Built by hand: the validator would refuse it today, a stored report from before may not.
    const e = { ...B.emptyEntry(), reported: { items, headline: 'h', at: T0 }, pinned: [{ ref: '#0', title: 'Pinned placeholder' }] };
    const b = B.buildBrief(e, { reporting: true, origin });
    expect(b.items.map((i) => i.ref)).toEqual(['ado:9001']);
    expect(b.items.every((i) => !/#0$/.test(i.key))).toBe(true);
  });
});

// #633 - a report may reopen a delivered item, and a brief shows the state the item is in.
test.describe('#633 reopen and the held state', () => {
  const B = require('../lib/session-brief');

  test('"reopen" is kept on an open item only, and anything but a boolean is refused', () => {
    const v = B.validateReport({ items: [{ ref: 'ado:1', state: 'in-progress', reopen: true }, { ref: 'ado:2', state: 'done', reopen: true }] });
    expect(v.report.items.map((i) => i.reopen)).toEqual([true, undefined]);
    expect(B.validateReport({ items: [{ ref: 'ado:1', state: 'in-progress', reopen: 'yes' }] }).error).toContain('reopen');
  });

  test('a brief and the note quoted to the agent carry the floored state', () => {
    const e = { ...B.emptyEntry(), reported: { items: [{ ref: 'ado:1', title: 't', state: 'in-progress', note: '' }], headline: null, at: 1 } };
    const floor = (key, state) => (key === 'ado:1' && state === 'in-progress' ? 'committed' : state);
    expect(B.buildBrief(e, { reporting: true, floor }).items[0].state).toBe('committed');
    expect(B.buildBrief(e, { reporting: true }).items[0].state).toBe('in-progress');
    // what the session said travels beside the floored state, and only where they differ
    expect(B.buildBrief(e, { reporting: true, floor }).items[0].said).toBe('in-progress');
    expect(B.buildBrief(e, { reporting: true }).items[0].said).toBeUndefined();
    const pinned = { ...e, pinned: [{ ref: 'ado:1', title: '', state: 'blocked' }] };
    expect(B.buildBrief(pinned, { reporting: true, floor }).items[0]).toMatchObject({ state: 'blocked' });
    expect(B.buildBrief(pinned, { reporting: true, floor }).items[0].said).toBeUndefined();
    expect(B.instructionText(e, 'cmd', null, floor)).toContain('"state":"committed"');
  });
});
