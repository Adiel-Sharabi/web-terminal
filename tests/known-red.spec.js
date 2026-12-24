// @ts-check
// #806 - the per-machine known-red list: a red run must say whether something NEW failed. The list and the
// run log are the spec's own files (WT_KNOWN_RED_FILE, WT_TEST_RUNS_FILE), never the machine's real ones.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ops = require('../lib/usage-ops');
const wk = require('../lib/usage-week');
const retro = require('../lib/usage-retro');
const { readKnownRed, keyOf, entryFromRuns } = require('../lib/known-red');
const RunLogReporter = require('../scripts/playwright-run-log');

const ROOT = path.join(__dirname, '..');
const T0 = Date.parse('2026-12-22T08:00:00Z');
const linesOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const t = (file, line, title, outcome, known = false) => ({ file, line, title, outcome, ms: 10, known });
const rec = (tests, extra = {}) => ops.testRunRecord({ machine: 'M', branch: 'b', commit: 'abc', ci: false, status: 'failed', startedAt: T0, durationMs: 6000, tests, ...extra }, T0);

let dir;
test.beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt806-')); });
test.afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test.describe('#806 is a red run new red', () => {
  const known = t('tests/a.spec.js', 1, 'old', 'unexpected', true);
  const fresh = t('tests/b.spec.js', 2, 'broke', 'unexpected');

  test('only when some failure is not known; a run that died with no failing test is new', () => {
    expect(ops.isNewRed(rec([known]))).toBe(false);
    expect(ops.isNewRed(rec([known, fresh]))).toBe(true);
    expect(ops.isNewRed(rec([], { status: 'timedout' }))).toBe(true);
    expect(ops.isNewRed(rec([known], { status: 'interrupted' }))).toBe(true);
    expect(ops.isNewRed(rec([], { status: 'failed' }))).toBe(true);
    expect(ops.isNewRed(rec([t('tests/a.spec.js', 1, 'old', 'expected', true)], { status: 'passed' }))).toBe(false);
  });

  test('a line that does not say (older version, unreadable list) is null, not "all new" and not "all known"', () => {
    const r = rec([known], { knownRed: false });
    expect(r).not.toHaveProperty('failedKnown');
    expect(r).not.toHaveProperty('newFailing');
    expect(ops.isNewRed(r)).toBeNull();
  });

  test('twenty known failures do not push the new one out of the line', () => {
    const many = Array.from({ length: 25 }, (_, i) => t('tests/a.spec.js', i + 1, `old ${i}`, 'unexpected', true));
    const r = rec([...many, fresh]);
    expect(r).toMatchObject({ failed: 26, failedKnown: 25, newFailing: ['tests/b.spec.js:2 broke'] });
    expect(r.failing).toHaveLength(ops.FAILING_KEEP);
  });
});

test.describe('#806 the list', () => {
  test('absent is empty, a broken file is unreadable - never "nothing is known"', () => {
    const f = path.join(dir, 'k.json');
    expect(readKnownRed(f).state).toBe('absent');
    for (const bad of ['{', '{}', '[{"file":"a"}]', '[null]']) { fs.writeFileSync(f, bad); expect(readKnownRed(f).state, bad).toBe('unreadable'); }
    fs.writeFileSync(f, '[]');
    expect(readKnownRed(f)).toEqual({ state: 'ok', list: [] });
  });

  test('matching survives a moved line and the log\'s cut title, and tells files and titles apart', () => {
    const long = `${'x'.repeat(ops.TITLE_KEEP - 1)} tail`;
    expect(keyOf('tests/a.spec.js', long)).toBe(keyOf('tests/a.spec.js', long.slice(0, ops.TITLE_KEEP).trim()));
    expect(keyOf('tests/a.spec.js', 'one')).not.toBe(keyOf('tests/a.spec.js', 'two'));
    expect(keyOf('tests/a.spec.js', 'one')).not.toBe(keyOf('tests/b.spec.js', 'one'));
  });

  test('an entry comes from a recorded failure: since = the first run that had it, at whatever line', () => {
    const runs = [
      { t: '0', commit: 'old', failing: ['tests/a.spec.js:13 before the mark'] },
      { t: '1', commit: 'aaa', failedKnown: 0, failing: ['tests/a.spec.js:10 breaks', 'tests/a.spec.js:50 other'] },
      { t: '2', commit: 'bbb', failedKnown: 0, failing: ['tests/a.spec.js:13 breaks'], newFailing: ['tests/a.spec.js:13 breaks', 'tests/a.spec.js:70 past the cap'] },
    ];
    expect(entryFromRuns(runs, 'tests/a.spec.js', 70)).toMatchObject({ title: 'past the cap', since: 'bbb' });
    expect(entryFromRuns(runs, 'tests/a.spec.js', 13)).toEqual({ file: 'tests/a.spec.js', title: 'breaks', line: 13, since: 'aaa', firstSeen: '1' });
    expect(entryFromRuns(runs, 'tests/a.spec.js', 99).error).toMatch(/no recorded run/);
  });

  test('tests that share a line are told apart by a part of their title, never guessed', () => {
    const env = { ...process.env, WT_KNOWN_RED_FILE: path.join(dir, 'known-red.json'), WT_TEST_RUNS_FILE: path.join(dir, 'runs.jsonl') };
    const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'known-red.js'), ...args], { env, encoding: 'utf8', windowsHide: true });
    const two = [t('tests/a.spec.js', 4, 'param p1', 'unexpected'), t('tests/a.spec.js', 4, 'param p2', 'unexpected')];
    fs.writeFileSync(env.WT_TEST_RUNS_FILE, `${JSON.stringify(rec(two))}\n`);
    const add = (...more) => run('add', 'tests/a.spec.js:4', '--ref', '#1', ...more);
    expect(add().stderr).toContain('more than one test there');
    expect(add('--title', 'param').status).toBe(2);
    expect(add('--title', 'nothing').stderr).toContain('no such title there');
    expect(add('--title', 'p1').status).toBe(0);
    expect(add('--title', 'param p2').status).toBe(0);
    expect(run('remove', 'tests/a.spec.js:4').status).toBe(2);
    expect(run('remove', 'tests/a.spec.js:4', '--title', 'p1').status).toBe(0);
    expect(run('list').stdout.trim()).toBe('tests/a.spec.js:4 param p2 (since abc, #1)');
  });

  test('the CLI: add, list, remove; refuses an unrecorded failure, a missing ref and a broken list', () => {
    const env = { ...process.env, WT_KNOWN_RED_FILE: path.join(dir, 'known-red.json'), WT_TEST_RUNS_FILE: path.join(dir, 'runs.jsonl') };
    const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'known-red.js'), ...args], { env, encoding: 'utf8', windowsHide: true });
    fs.writeFileSync(env.WT_TEST_RUNS_FILE, `${JSON.stringify(rec([t('tests/a.spec.js', 7, 'breaks here', 'unexpected')]))}\n`);
    expect(run('add', 'tests/a.spec.js:7').status).toBe(2);
    expect(run('add', 'tests/a.spec.js:8', '--ref', '#1').stderr).toContain('no recorded run');
    expect(fs.existsSync(env.WT_KNOWN_RED_FILE)).toBe(false);
    expect(run('add', 'tests/a.spec.js:7', '--ref', '#1').status).toBe(0);
    expect(run('add', 'tests/a.spec.js:7', '--ref', '#2').status).toBe(0); // the same spec again replaces its entry
    expect(run('list').stdout.trim()).toBe('tests/a.spec.js:7 breaks here (since abc, #2)');
    expect(run('remove', 'tests/a.spec.js:9').status).toBe(2);
    expect(run('remove', 'tests/a.spec.js:7').status).toBe(0);
    expect(run('list').stdout).toContain('nothing is known red');
    fs.writeFileSync(env.WT_KNOWN_RED_FILE, 'broken');
    expect(run('add', 'tests/a.spec.js:7', '--ref', '#1').status).toBe(2);
    expect(fs.readFileSync(env.WT_KNOWN_RED_FILE, 'utf8')).toBe('broken');
  });
});

test.describe('#806 the run log and the weekly figures', () => {
  test('the reporter marks each failure and prints what is new and what can leave the list', () => {
    const files = { WT_KNOWN_RED_FILE: path.join(dir, 'known-red.json'), WT_TEST_RUNS_FILE: path.join(dir, 'runs.jsonl') };
    const prev = Object.fromEntries(Object.keys(files).map((k) => [k, process.env[k]]));
    const durations = process.env.WT_SPEC_DURATIONS_FILE;
    const log = console.log;
    const said = [];
    Object.assign(process.env, files);
    delete process.env.WT_SPEC_DURATIONS_FILE;
    console.log = (...a) => said.push(a.join(' '));
    try {
      const mk = (f, line, title, outcome) => ({ location: { file: path.join(ROOT, f), line }, title, outcome: () => outcome, results: [{ duration: 5 }] });
      const go = () => {
        const r = new RunLogReporter();
        r.onBegin({ configFile: path.join(ROOT, 'playwright.config.js') }, { allTests: () => [mk('tests/a.spec.js', 30, 'old one', 'unexpected'), mk('tests/b.spec.js', 2, 'broke', 'unexpected'), mk('tests/c.spec.js', 3, 'healed', 'expected')] });
        r.onEnd({ status: 'failed', startTime: new Date(T0), duration: 2000 });
      };
      fs.writeFileSync(files.WT_KNOWN_RED_FILE, JSON.stringify([{ file: 'tests/a.spec.js', title: 'old one', line: 10 }, { file: 'tests/c.spec.js', title: 'healed', line: 3 }]));
      go();
      fs.writeFileSync(files.WT_KNOWN_RED_FILE, 'broken');
      go();
      const [first, second] = linesOf(files.WT_TEST_RUNS_FILE);
      expect(first).toMatchObject({ failed: 2, failedKnown: 1, newFailing: ['tests/b.spec.js:2 broke'] });
      expect(second).not.toHaveProperty('failedKnown');
      expect(said[0]).toBe('known-red: 1 NEW, 1 known on this machine\n  NEW tests/b.spec.js:2 broke');
      expect(said[1]).toContain('tests/c.spec.js "healed" passed');
      expect(said[2]).toContain('cannot be read');
      expect(said).toHaveLength(3);
    } finally {
      console.log = log;
      for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      if (durations !== undefined) process.env.WT_SPEC_DURATIONS_FILE = durations;
    }
  });

  test('a known test does not cover one of the same title under another describe, or an error outside any test', () => {
    const files = { WT_KNOWN_RED_FILE: path.join(dir, 'known-red.json'), WT_TEST_RUNS_FILE: path.join(dir, 'runs.jsonl') };
    const prev = Object.fromEntries(Object.keys(files).map((k) => [k, process.env[k]]));
    const durations = process.env.WT_SPEC_DURATIONS_FILE;
    const log = console.log;
    const said = [];
    Object.assign(process.env, files);
    delete process.env.WT_SPEC_DURATIONS_FILE;
    console.log = (...a) => said.push(a.join(' '));
    try {
      const sep = ` ${String.fromCodePoint(0x203a)} `;
      const mk = (line, ...names) => ({ location: { file: path.join(ROOT, 'tests/a.spec.js'), line }, title: names[names.length - 1], titlePath: () => ['', 'chromium', 'a.spec.js', ...names], outcome: () => 'unexpected', results: [{ duration: 5 }] });
      fs.writeFileSync(files.WT_KNOWN_RED_FILE, JSON.stringify([{ file: 'tests/a.spec.js', title: `one${sep}needs auth`, line: 1 }]));
      const go = (tests, errors) => {
        const r = new RunLogReporter();
        r.onBegin({ configFile: path.join(ROOT, 'playwright.config.js') }, { allTests: () => tests });
        for (let i = 0; i < errors; i++) r.onError();
        r.onEnd({ status: 'failed', startTime: new Date(T0), duration: 2000 });
        return linesOf(files.WT_TEST_RUNS_FILE).pop();
      };
      const same = go([mk(1, 'one', 'needs auth'), mk(9, 'two', 'needs auth')], 0);
      expect(same).toMatchObject({ failed: 2, failedKnown: 1, newFailing: [`tests/a.spec.js:9 two${sep}needs auth`] });
      const outside = go([mk(1, 'one', 'needs auth')], 1);
      expect(outside).toMatchObject({ failed: 1, failedKnown: 1, errors: 1 });
      expect(ops.isNewRed(outside)).toBe(true);
      expect(said[1]).toBe('known-red: 0 NEW, 1 known on this machine, 1 error(s) outside any test (NEW)');
      said.length = 0;
      go(Array.from({ length: 25 }, (_, i) => mk(i + 20, `new ${i}`)), 0);
      expect(said[0]).toContain('known-red: 25 NEW, 0 known');
      expect(said[0].endsWith('and 5 more')).toBe(true);
    } finally {
      console.log = log;
      for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      if (durations !== undefined) process.env.WT_SPEC_DURATIONS_FILE = durations;
    }
  });

  test('the weeks of two machines are summed, and an older one leaves the hours unknown', async () => {
    const health = { starts: 1, errors: 0, webCrashes: 0, coldRestarts: 0, minMemFreeGb: 1, minDiskFreeGb: 1 };
    const newer = { n: 4, red: 2, ms: 4000, redMs: 2000, marked: 4, judged: 4, newRed: 1, newRedMs: 36e5, flaky: 0, failFiles: {} };
    const older = { n: 4, red: 2, ms: 4000, redMs: 2000, flaky: 0, failFiles: {} };
    const card = async (office) => {
      const week = (origin, testRuns) => ({ type: 'week', origin, at: '2026-12-21T00:00:00Z', week: '2026-12-14', health, testRuns });
      const data = await retro.buildRetro('2026-12-14', { records: [week('Home', newer), week('Office', office)], now: Date.parse('2026-12-21T12:00:00Z'), gh: null, model: null, waiting: null, limit: null });
      return (id) => data.card.find((m) => m.id === id).value;
    };
    const both = await card(newer);
    expect([both('new_red_pct'), both('new_red_h')]).toEqual([25, 2]);
    const mixed = await card(older);
    expect([mixed('new_red_pct'), mixed('new_red_h')]).toEqual([25, null]);
  });

  test('a week counts new red beside red, and an unmarked run is in neither share', () => {
    const at = (h, r) => ({ ...r, t: `2026-12-22T0${h}:00:00Z` });
    const known = t('tests/a.spec.js', 1, 'old', 'unexpected', true);
    const lines = [
      at(1, rec([], { status: 'passed' })), at(2, rec([known])), at(3, rec([known, t('tests/b.spec.js', 2, 'broke', 'unexpected')])),
      at(4, rec([known], { knownRed: false })), at(5, rec([], { status: 'passed', knownRed: false })),
      at(6, rec([known], { knownRed: false, errors: 1 })),
    ];
    const logs = wk.readLogs({});
    logs.testRuns = { state: 'ok', lines, from: null, first: Date.parse(lines[0].t) };
    expect(wk.rollupLogs(logs).weeks['2026-12-21'].testRuns).toMatchObject({ n: 6, red: 4, redMs: 24000, marked: 4, judged: 5, newRed: 2, newRedMs: 12000 });
  });

  test('the retro: share over the marked runs, hours only when every run is marked', () => {
    const get = (id, testRuns) => retro.METRICS.find((m) => m.id === id).get({ ops: { testRuns } });
    const runs = { n: 10, red: 5, redMs: 36e5, marked: 8, judged: 8, newRed: 2, newRedMs: 36e5 };
    expect(get('new_red_pct', runs)).toMatchObject({ v: 25, n: 8 });
    expect(get('new_red_h', runs)).toBeNull();
    expect(get('new_red_h', { ...runs, judged: 10 })).toEqual({ v: 1, n: 2 });
    expect(get('new_red_pct', { n: 10, red: 5 })).toBeNull(); // a week record of an older version
    expect(get('new_red_h', { n: 10, red: 5 })).toBeNull();
  });
});
