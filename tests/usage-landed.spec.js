// #632 - what it takes to land a fix, by model: list prices, what a session produced, the take-over and
// "caused by" recorder, and the report's per-model figures. Pure over the modules, plus the CLI. No server.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const prices = require('../lib/model-prices');
const { createSessionAccumulator, localDay } = require('../lib/usage-session');
const col = require('../lib/usage-collector');
const ops = require('../lib/usage-ops');
const wk = require('../lib/usage-week');
const landed = require('../lib/usage-landed');
const { buildReport, renderText } = require('../lib/usage-report');

const ROOT = path.join(__dirname, '..');
const T0 = Date.parse('2026-12-09T08:00:00Z');
const at = (min) => new Date(T0 + min * 60e3).toISOString();
const user = (min, content, extra = {}) => ({ type: 'user', timestamp: at(min), message: { role: 'user', content }, ...extra });
const asst = (min, id, usage, extra = {}) => ({
  type: 'assistant', timestamp: at(min), requestId: `req-${id}`,
  message: { id, model: extra.model || 'claude-opus-5-5', content: extra.content || [], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage } },
});
const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const result = (id, content, isError = false) => ({ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) });

test.describe('list prices', () => {
  test('priced from tokens: a cache read on Opus 5.5 costs 0.05x of input, not the 0.1x a unit assumes', () => {
    const tok = { in: 1e6, out: 1e6, cr: 1e6, cw: 2e6, cw1h: 1e6 };
    expect(prices.usdOf('opus-5-5', tok)).toBeCloseTo(4 + 20 + 0.2 + 5 + 8, 6);
    expect(prices.usdOf('claude-sonnet-5-5[1m]', { cr: 1e6 })).toBeCloseTo(0.1, 6);
    expect(prices.usdOf('haiku-4-5-20251001', { in: 1e6 })).toBeCloseTo(1, 6);
  });

  test('a model that is not listed has no price, never a guess', () => {
    expect(prices.usdOf('gpt-9', { in: 1e6 })).toBeNull();
    expect(prices.usdOf('opus-6', { in: 1e6 })).toBeNull();
  });

  test('requests over the long tier pay it, only for their own tokens', () => {
    expect(prices.usdOf('haiku-5-5', { in: 3e6 }, { in: 1e6 })).toBeCloseTo(2 * 0.10 + 0.50, 6);
    expect(prices.longTierOver('opus-5-5')).toBeNull();
  });

  test('a record: one model uses the session tokens, two models need their own, else unpriced', () => {
    const one = prices.sessionPrice({ models: { 'opus-5-5': { units: 5 } }, tok: { in: 1e6 } });
    expect(one.usd).toBeCloseTo(4, 6);
    const old = prices.sessionPrice({ models: { 'opus-5-5': { units: 5 }, 'sonnet-5-5': { units: 7 } }, tok: { in: 2e6 } });
    expect(old).toEqual({ models: { 'opus-5-5': null, 'sonnet-5-5': null }, usd: 0, unpricedUnits: 12 });
    const two = prices.sessionPrice({ models: { 'opus-5-5': { units: 5, tok: { in: 1e6 } }, 'sonnet-5-5': { units: 7, tok: { in: 1e6 } } }, tok: { in: 2e6 } });
    expect(two.usd).toBeCloseTo(6, 6);
  });
});

test.describe('what a session produced', () => {
  const run = (lines, subs = []) => {
    const a = createSessionAccumulator();
    a.main(user(0, 'do it'));
    a.main(asst(1, 'm', { output_tokens: 1 }));
    for (const l of lines) a.main(l);
    for (const l of subs) a.sub(l, 'general-purpose', 'agent-1');
    return a.finish();
  };
  const call = (n, tool, out, isError) => [asst(n, `a${n}`, { output_tokens: 1 }, { content: [tool] }), user(n, [result(tool.id, out, isError)])];

  test('commits and pull requests are counted from the tool calls, main and subagents', () => {
    const s = run([
      ...call(2, bash('c1', 'cd /x && git add a.js && git commit -m "one"'), '[main 1a2b3c4] one'),
      ...call(3, bash('c2', 'git -C "C:/w t" -c user.name=x commit -q -F msg.txt'), ''),
      ...call(4, bash('p1', 'gh pr create --title t'), 'https://github.com/Some-Owner/Repo/pull/42\n'),
      ...call(5, { type: 'tool_use', id: 'p2', name: 'mcp__azure-devops__repo_create_pull_request', input: {} }, [{ type: 'text', text: '{"pullRequestId": 1132}' }]),
      ...call(6, bash('p3', 'powershell -File .githooks/land-via-pr.ps1'), 'opened https://dev.azure.com/o/p/_git/r/pullrequest/77'),
    ], [...call(7, bash('c3', 'git commit -am sub'), 'ok')]);
    expect(s.made).toEqual({ commits: 3, prs: ['some-owner/repo#42', 'ado-pr:1132', 'ado-pr:77'] });
  });

  test('a failed commit, nothing to commit, and a command that only mentions committing do not count', () => {
    const s = run([
      ...call(2, bash('c1', 'git commit -m x'), 'pre-commit hook blocked', true),
      ...call(3, bash('c2', 'git commit -m x | tail -n 1'), 'nothing to commit, working tree clean'),
      ...call(4, bash('c3', 'git log --grep="git commit" && grep -r "gh pr create" .'), 'x'),
      ...call(5, bash('c4', 'git commit --dry-run'), 'x'),
      ...call(6, bash('c5', 'git commit-graph write'), 'x'),
      ...call(7, bash('p1', 'gh pr create'), 'a pull request already exists: https://github.com/o/r/pull/1', true),
    ]);
    expect(s).not.toHaveProperty('made');
  });

  test('main models and per-model tokens appear only when there is more than one thing to tell apart', () => {
    const plain = run([]);
    expect(plain).not.toHaveProperty('mainModels');
    expect(plain.models['opus-5-5']).not.toHaveProperty('tok');
    const mixed = run([], [asst(3, 's1', { input_tokens: 500 }, { model: 'claude-haiku-5-5' })]);
    expect(Object.keys(mixed.mainModels)).toEqual(['opus-5-5']);
    expect(mixed.models['haiku-5-5'].tok).toEqual({ in: 500, out: 0, cr: 0, cw: 0, cw1h: 0 });
    expect(mixed.models['haiku-5-5']).not.toHaveProperty('long');
    const long = run([], [asst(3, 's1', { cache_read_input_tokens: 200000 }, { model: 'claude-haiku-5-5' })]);
    expect(long.models['haiku-5-5'].long.cr).toBe(200000);
  });

  test('what is counted: a brace block, a quoted -c value, and a copied line only once', () => {
    const twice = call(2, bash('c1', 'if ($?) { git commit -m x }'), 'ok');
    const s = run([...twice, ...twice, ...call(3, bash('c2', 'git -c user.name="a b" commit -m y'), 'ok')]);
    expect(s.made).toEqual({ commits: 2, prs: [] });
  });

  test('a long or odd command does not stall the collector', () => {
    const started = Date.now();
    run([
      ...call(2, bash('c1', `git${' -C "a"'.repeat(60)}`), 'ok'),
      ...call(3, bash('c2', `x${'\r\n'.repeat(100000)}y`), 'ok'),
    ]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('a session recorded before this is read once more', () => {
    expect(col.needsHowRead({ prev: { hash: 'x', hv: 1 } })).toBe(true);
  });

  test('the record carries them, and a session with none is written exactly as before', () => {
    const rec = (summary) => col.buildSessionRecord({ origin: 'Home', sid: 's', summary, entry: null });
    const withMade = rec(run(call(2, bash('c1', 'git commit -m x'), 'ok')));
    expect(withMade.made).toEqual({ commits: 1, prs: [] });
    const bare = JSON.parse(JSON.stringify(rec(run([]))));
    expect(bare).not.toHaveProperty('made');
    expect(bare).not.toHaveProperty('mainModels');
  });
});

test.describe('the take-over and caused-by recorder', () => {
  const cli = (args, env = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt632-'));
    const file = path.join(dir, 'fix-events.jsonl');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'fix-log.js'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, WT_FIX_EVENTS_FILE: file, ...env } });
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    fs.rmSync(dir, { recursive: true, force: true });
    return { status: r.status, err: r.stderr, lines };
  };

  test('keys, a session id and model names only', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const a = cli(['takeover', '--ref', 'ado:7', '--session', 'me', '--from', 'sonnet-5-5', '--to', 'opus-5-5'], { WT_SESSION_ID: id });
    expect(a.status).toBe(0);
    expect(a.lines).toEqual([{ t: expect.any(String), event: 'fix', kind: 'takeover', ref: 'ado:7', session: id, from: 'sonnet-5-5', to: 'opus-5-5' }]);
    const b = cli(['caused-by', '--ref', 'Some-Owner/Repo#15', '--by', 'ado:12']);
    expect(b.lines[0]).toMatchObject({ kind: 'caused-by', ref: 'some-owner/repo#15', by: 'ado:12' });
  });

  test('refused, and nothing written: a bare #N outside a GitHub repo, item 0, itself, no session, words', () => {
    for (const args of [
      ['caused-by', '--ref', '#15', '--by', 'ado:1'],
      ['caused-by', '--ref', 'ado:0', '--by', 'ado:1'],
      ['caused-by', '--ref', 'ado:5', '--by', 'ado:5'],
      ['takeover', '--ref', 'ado:5'],
      ['takeover', '--ref', 'ado:5', '--session', '11111111-2222-3333-4444-555555555555', '--from', 'it was bad'],
      ['takeover', '--ref', 'ado:5', '--why', 'x'],
      ['redo', '--ref', 'ado:5'],
    ]) {
      const r = cli(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.lines).toEqual([]);
    }
  });

  test('the lines reach the week record, and only weeks since the log began have the figure', () => {
    const rec = ops.fixEventRecord({ kind: 'caused-by', ref: 'ado:2', by: 'ado:1' }, T0);
    const absent = { state: 'absent', lines: [], from: null, first: null };
    const logs = Object.fromEntries(Object.keys(wk.TIME_FIELD).map((k) => [k, absent]));
    logs.fixEvents = { state: 'ok', lines: [rec], from: null, first: T0 };
    logs.journal = { state: 'ok', lines: [{ at: '2026-11-30T10:00:00Z', event: 'opened' }], from: null, first: null };
    const { weeks } = wk.rollupLogs(logs);
    expect(weeks['2026-12-07'].fixEvents).toEqual([{ t: rec.t, kind: 'caused-by', ref: 'ado:2', by: 'ado:1' }]);
    expect(weeks['2026-11-30']).not.toHaveProperty('fixEvents');
  });

  test('only the two known kinds, with item keys, reach the week record', () => {
    const t = new Date(T0).toISOString();
    const absent = { state: 'absent', lines: [], from: null, first: null };
    const logs = Object.fromEntries(Object.keys(wk.TIME_FIELD).map((k) => [k, absent]));
    logs.fixEvents = { state: 'ok', from: null, first: T0, lines: [
      { t, event: 'fix', kind: 'redo', ref: 'ado:2' },
      { t, event: 'fix', kind: 'caused-by', ref: 'ado:2', by: 'some words' },
      { t, event: 'fix', kind: 'caused-by', ref: 'ado:3', by: 'ado:1' },
    ] };
    expect(wk.rollupLogs(logs).weeks['2026-12-07'].fixEvents).toEqual([{ t, kind: 'caused-by', ref: 'ado:3', by: 'ado:1' }]);
  });
});

// --- the report -----------------------------------------------------------------------------

const WT = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const NOW = Date.parse('2027-01-15T12:00:00Z'); // more than three weeks after recording began
const DAY = '2027-01-10';
let seq = 0;
const record = (r) => ({ origin: 'Home', seq: ++seq, at: `${DAY}T12:00:00Z`, ...r });
const session = (n, model, o = {}) => record({
  type: 'session', key: `Home|s${n}`, sid: `s${n}`, wtId: WT(n), cls: 'child', project: 'p', start: `${DAY}T0${n % 10}:00:00Z`,
  tok: { in: o.units ?? 1e6, out: 0, cr: 0, cw: 0, cw1h: 0 }, units: o.units ?? 1e6, models: { [model]: { calls: 1, units: o.units ?? 1e6 } },
  byDay: { [DAY]: o.units ?? 1e6 }, ...(o.commits === 0 ? {} : { made: { commits: o.commits ?? 1, prs: [] } }), ...(o.extra || {}),
});
const item = (key, wts, o = {}) => record({ type: 'work-item', key: `Home|item|${key}`, item: key, first: `${DAY}T00:00:00Z`, done: o.done === undefined ? `${DAY}T10:00:00Z` : o.done, state: o.state || 'done', lastDay: DAY, sessions: wts.map(WT) });
const week = (fixEvents) => record({ type: 'week', key: 'Home|week|2027-01-04', week: '2027-01-04', fixEvents, devices: {} });
const report = (records, days = 30) => buildReport(records, { now: NOW, days }).landed;
const rowOf = (l, model) => l.models.find((r) => r.model === model);

test.describe('cost per landed fix, by model', () => {
  test('an item is its author model\'s, its cost includes the lead, and one lead commit does not flip it', () => {
    for (const leadCommits of [0, 1]) {
      const l = report([
        session(1, 'sonnet-5-5', { units: 2e6, extra: { parentWt: WT(2) } }),
        session(2, 'opus-5-5', { units: 50e6, commits: leadCommits, extra: { cls: 'interactive' } }), // the lead
        item('ado:1', [1, 2]),
      ]);
      expect(l.models.map((r) => r.model), `lead commits ${leadCommits}`).toEqual(['sonnet-5-5']);
      expect(rowOf(l, 'sonnet-5-5')).toMatchObject({ fixes: 1, medianUnitsM: 52, allInUnitsM: 52, leadUnitsM: 50 });
      expect(landed.renderLanded(l).join('\n')).toContain('of which lead');
    }
  });

  test('a lead that committed alone is the author; two authors are mixed', () => {
    const l = report([
      session(1, 'sonnet-5-5', { commits: 0, extra: { parentWt: WT(2) } }),
      session(2, 'opus-5-5', { extra: { cls: 'interactive' } }),
      session(3, 'opus-5-5'), session(4, 'sonnet-5-5'),
      item('ado:1', [1, 2]),
      item('ado:3', [3, 4]),
    ]);
    expect(rowOf(l, 'opus-5-5').fixes).toBe(1);
    expect(rowOf(l, landed.MIXED).fixes).toBe(1);
  });

  test('a bare #N is the same item as owner/repo#N of its repo, and two repos\' #N stay two', () => {
    const linked = report([
      session(1, 'sonnet-5-5', { units: 2e6 }), session(2, 'opus-5-5', { units: 6e6 }),
      item('#12', [1]), item('#13', [2]), item('o/p#13', [2]),
      week([{ t: `${DAY}T09:00:00Z`, kind: 'caused-by', ref: 'o/p#13', by: 'o/p#12' }]),
    ]);
    expect(linked.fixes).toBe(1);
    // session 2 wrote #13 both ways: one item, so all of the session is its
    expect(rowOf(linked, 'sonnet-5-5')).toMatchObject({ followUps: { n: 1, unitsM: 6 }, allInUnitsM: 8 });

    const two = report([session(3, 'opus-5-5'), session(4, 'opus-5-5', { extra: { project: 'q' } }), item('#12', [3, 4])]);
    expect(rowOf(two, 'opus-5-5')).toMatchObject({ fixes: 2, medianUnitsM: 1 });
  });

  test('a take-over of a session that never reported the item counts; one that matches nothing is said', () => {
    const l = report([
      session(1, 'sonnet-5-5', { units: 3e6 }), session(2, 'opus-5-5', { units: 1e6 }),
      item('o/p#1', [2]),
      week([
        { t: `${DAY}T09:00:00Z`, kind: 'takeover', ref: 'o/p#1', session: WT(1), from: 'sonnet' },
        { t: `${DAY}T09:00:00Z`, kind: 'takeover', ref: 'o/p#1', session: WT(77) },   // no such session
        { t: `${DAY}T09:00:00Z`, kind: 'takeover', ref: 'ado:999', session: WT(2) },  // no such item
      ]),
    ]);
    // the measured model names the row, not the short name that was typed
    expect(l.models.map((r) => r.model).sort()).toEqual(['opus-5-5', 'sonnet-5-5']);
    expect(rowOf(l, 'sonnet-5-5').thrownAway).toEqual({ n: 1, unitsM: 3 });
    expect(l.takeovers).toMatchObject({ n: 1, unmatched: 2 });
    expect(l.takeovers.list[0].item).toBe('o/p#1');
    expect(landed.renderLanded(l).join('\n')).toContain('2 more recorded take-over(s) are not shown');
  });

  test('a "caused by" loop loses neither item', () => {
    const l = report([
      session(1, 'opus-5-5'), session(2, 'opus-5-5'), item('ado:1', [1]), item('ado:2', [2]),
      week([
        { t: `${DAY}T09:00:00Z`, kind: 'caused-by', ref: 'ado:2', by: 'ado:1' },
        { t: `${DAY}T09:00:00Z`, kind: 'caused-by', ref: 'ado:1', by: 'ado:2' },
      ]),
    ]);
    expect(l.fixes).toBe(2);
    expect(l.followUps).toEqual({ linked: 0, ofOlderWork: 0 });
  });

  test('a taken-over session that reported another item is shared between the two, not counted twice', () => {
    const l = report([
      session(1, 'sonnet-5-5', { units: 3e6 }), session(2, 'opus-5-5', { units: 1e6 }),
      item('ado:1', [2]), item('ado:2', [1]),
      week([{ t: `${DAY}T09:00:00Z`, kind: 'takeover', ref: 'ado:1', session: WT(1) }]),
    ]);
    expect(rowOf(l, 'sonnet-5-5')).toMatchObject({ fixes: 1, medianUnitsM: 1.5, thrownAway: { n: 1, unitsM: 1.5 } });
  });

  test('landed means committed, ready for test or done - not planned, in progress or blocked', () => {
    const l = report([
      session(1, 'opus-5-5'), session(2, 'opus-5-5'), session(3, 'opus-5-5'), session(4, 'opus-5-5'),
      item('ado:1', [1], { done: null, state: 'committed' }),
      item('ado:2', [2], { done: null, state: 'ready-for-test' }),
      item('ado:3', [3], { done: null, state: 'in-progress' }),
      item('ado:4', [4], { done: null, state: 'blocked' }),
    ]);
    expect(l.fixes).toBe(2);
  });

  test('a delivered item stays landed when another machine later calls it in progress (#633, #634)', () => {
    const later = (key, wt) => ({ ...item(key, [wt], { done: null, state: 'in-progress' }), origin: 'Office', key: `Office|item|${key}`, lastDay: '2027-01-12', stateAt: '2027-01-12T09:00:00Z' });
    const l = report([
      session(1, 'opus-5-5'), session(2, 'opus-5-5'), session(3, 'opus-5-5'), session(4, 'opus-5-5'),
      // the record notes when it was first delivered
      { ...item('ado:1', [1], { done: null, state: 'committed' }), delivered: `${DAY}T10:00:00Z`, stateAt: `${DAY}T10:00:00Z` },
      later('ado:1', 2),
      // a record from a server that does not note it yet: the shared state rule still holds it
      { ...item('ado:2', [3], { done: null, state: 'committed' }), stateAt: `${DAY}T10:00:00Z` },
      later('ado:2', 4),
      item('#0', [4]), // the placeholder an older report wrote is no item
    ]);
    expect(l.fixes).toBe(2);
  });

  test('a recorded take-over moves the thrown-away attempt to the model that made it', () => {
    const l = report([
      session(1, 'sonnet-5-5', { units: 3e6 }),
      session(2, 'opus-5-5', { units: 1e6 }),
      item('ado:1', [1, 2]),
      week([{ t: `${DAY}T09:00:00Z`, kind: 'takeover', ref: 'ado:1', session: WT(1) }]),
    ]);
    expect(rowOf(l, 'opus-5-5')).toMatchObject({ fixes: 1, medianUnitsM: 1, thrownAway: { n: 0, unitsM: 0 } });
    expect(rowOf(l, 'sonnet-5-5')).toMatchObject({ fixes: 0, thrownAway: { n: 1, unitsM: 3 }, allInUnitsM: null });
    expect(l.takeovers.list).toEqual([{ item: 'ado:1', from: 'sonnet-5-5', to: null, how: 'recorded', unitsM: 3 }]);
  });

  test('a follow-up is folded into the fix that caused it, and is not a fix of its own', () => {
    const l = report([
      session(1, 'sonnet-5-5', { units: 2e6 }), session(2, 'opus-5-5', { units: 6e6 }), session(3, 'opus-5-5', { units: 1e6 }),
      item('ado:1', [1]), item('ado:2', [2]), item('ado:3', [3]),
      week([
        { t: `${DAY}T09:00:00Z`, kind: 'caused-by', ref: 'ado:2', by: 'ado:1' },
        { t: `${DAY}T09:00:00Z`, kind: 'caused-by', ref: 'ado:3', by: 'ado:900' },   // older work: counted as its own
      ]),
    ]);
    expect(rowOf(l, 'sonnet-5-5')).toMatchObject({ fixes: 1, medianUnitsM: 2, followUps: { n: 1, unitsM: 6 }, allInUnitsM: 8 });
    expect(rowOf(l, 'opus-5-5').fixes).toBe(1);
    expect(l.followUps).toEqual({ linked: 1, ofOlderWork: 1 });
  });

  test('a chain of hand-offs throws nothing away; a worker that never committed is still the author', () => {
    const bh = (n, model, o = {}) => session(n, model, { ...o, extra: { cls: 'bh-worker', bh: { item: 8, role: 'worker' }, name: 'BH worker #8', ...(o.extra || {}) } });
    const bhItem = record({ type: 'bh-item', key: 'Home|bh|r|8', item: 8, outcome: 'fixed', startedAt: `${DAY}T00:00:00Z`, finishedAt: `${DAY}T10:00:00Z`, workers: [WT(1), WT(2), WT(3)], reviews: {} });
    const chain = report([bh(1, 'sonnet-5-5'), bh(2, 'sonnet-5-5', { extra: { replaces: [WT(1)] } }), bh(3, 'opus-5-5', { extra: { replaces: [WT(2)] } }), bhItem]);
    expect(chain.takeovers.n).toBe(0);
    // no worker committed; the orchestrator landed it: the item is the workers', not the lead's
    const lead = session(9, 'opus-5-5', { units: 40e6, extra: { cls: 'bh-orchestrator', bh: { item: null, role: 'orchestrator' } } });
    const silent = report([bh(1, 'sonnet-5-5', { commits: 0 }), lead, item('ado:8', [9]), bhItem]);
    expect(silent.models.map((r) => r.model)).toEqual(['sonnet-5-5']);
  });

  test('a bug-hunter item fixed by a later worker on another model: the earlier one was thrown away', () => {
    const bh = (n, model, o = {}) => session(n, model, { ...o, extra: { cls: 'bh-worker', bh: { item: 7, role: 'worker' }, name: 'BH worker #7', ...(o.extra || {}) } });
    const bhItem = record({ type: 'bh-item', key: 'Home|bh|r|7', item: 7, outcome: 'fixed', startedAt: `${DAY}T00:00:00Z`, finishedAt: `${DAY}T10:00:00Z`, workers: [WT(1), WT(2)], reviews: { 'gate:reject': 2, 'gate:pass': 1 } });
    const l = report([bh(1, 'sonnet-5-5', { units: 3e6 }), bh(2, 'opus-5-5', { units: 2e6 }), bhItem]);
    expect(rowOf(l, 'opus-5-5')).toMatchObject({ fixes: 1, medianUnitsM: 2, bhRejectsPerFix: 2 });
    expect(rowOf(l, 'sonnet-5-5').thrownAway).toEqual({ n: 1, unitsM: 3 });
    expect(l.takeovers.list[0]).toMatchObject({ from: 'sonnet-5-5', to: 'opus-5-5', how: 'bug hunter' });
    // handed over is not thrown away
    const handed = report([bh(1, 'sonnet-5-5'), bh(2, 'opus-5-5', { extra: { replaces: [WT(1)] } }), bhItem]);
    expect(handed.takeovers.n).toBe(0);
  });

  test('too few: before three weeks of recording, and for a model with under 5 fixes; never a verdict', () => {
    const many = [];
    for (let n = 1; n <= 6; n++) many.push(session(n, 'sonnet-5-5'), item(`ado:${n}`, [n]));
    many.push(session(7, 'opus-5-5'), item('ado:7', [7]));
    const l = report(many);
    expect(l.tooFew).toBe(false);
    expect(rowOf(l, 'sonnet-5-5').tooFew).toBe(false);
    expect(rowOf(l, 'opus-5-5').tooFew).toBe(true);
    const text = landed.renderLanded(l).join('\n');
    expect(text).toContain('n=6');
    expect(text).toContain('n=1, too few');
    expect(text).not.toMatch(/cheaper|better|worse|should|recommend|saves/i);

    const early = buildReport(many.map((r) => JSON.parse(JSON.stringify(r).replaceAll('2027-01-10', '2026-12-10'))), { now: Date.parse('2026-12-12T12:00:00Z'), days: 7 }).landed;
    expect(early.tooFew).toBe(true);
    expect(landed.renderLanded(early).join('\n')).toContain('n=6, too few');
  });

  test('nothing landed before recording began is counted', () => {
    const old = [session(1, 'opus-5-5'), item('ado:1', [1], { done: '2026-12-01T10:00:00Z' })];
    expect(report(old, 60).fixes).toBe(0);
  });

  test('the text report shows list price beside units, with its source and date', () => {
    const rep = buildReport([session(1, 'opus-5-5', { units: 2e6 })], { now: NOW, days: 30 });
    expect(rep.byModel[0]).toMatchObject({ model: 'opus-5-5', unitsM: 2, listUsd: 8, listUsdPct: 100 });
    expect(rep.totals).toMatchObject({ listUsd: 8, unpricedUnitsM: 0 });
    const text = renderText(rep);
    expect(text).toContain('$8');
    expect(text).toContain(prices.SOURCE.url);
    expect(text).toContain(prices.SOURCE.read);
  });

  test('the weekly page carries it, counted up to the week, escaped; the judging model is not given it', async () => {
    const retro = require('../lib/usage-retro');
    const records = [session(1, 'opus-5-5<b>'), item('ado:1', [1])];
    let asked = '';
    const data = await retro.buildRetro('2027-01-04', { records, now: NOW, gh: null, waiting: null, limit: null, model: async (prompt) => { asked = prompt; return { ok: false, reason: 'off' }; } });
    expect(data.landed.fixes).toBe(1);
    const html = retro.renderHtml(data, []);
    expect(html).toContain('What a landed fix took, by model');
    expect(html).toContain('opus-5-5&lt;b&gt;');
    expect(html).not.toContain('opus-5-5<b>');
    expect(html).toContain('too few');
    expect(asked).not.toMatch(/landed|ado:1/);
    // a week saved before this existed has no section
    const { landed: _gone, ...old } = data;
    expect(retro.renderHtml(old, [])).not.toContain('What a landed fix took');
  });

  test('roles: who wrote, who reviewed, who ran the others', () => {
    const l = report([
      session(1, 'sonnet-5-5'),
      session(2, 'opus-5-5', { commits: 0, extra: { cls: 'pr-review', wtId: null } }),
      session(3, 'opus-5-5', { commits: 0, extra: { cls: 'interactive' } }),
      session(4, 'haiku-5-5', { commits: 0, extra: { parentWt: WT(3) } }),
    ]);
    const roles = Object.fromEntries(l.roles.map((r) => [r.role, r.model]));
    expect(roles).toEqual({ author: 'sonnet-5-5', reviewer: 'opus-5-5', orchestrator: 'opus-5-5', worker: 'haiku-5-5' });
    expect(localDay(NOW) > landed.RECORDED_FROM).toBe(true);
  });
});
