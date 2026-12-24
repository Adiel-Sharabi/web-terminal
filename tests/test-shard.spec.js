// @ts-check
// #810 - scripts/test-shard.js splits the suite over the CI runners by recorded time. What must
// hold whatever the table says: every spec file runs in exactly one shard. A wrong or stale time
// only costs balance; a dropped file would be a silently untested one.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { planShards, parseShard, filesOfListing, readTable } = require('../scripts/test-shard');
const RunLogReporter = require('../scripts/playwright-run-log');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'test-shard.js');
const specs = (n) => Array.from({ length: n }, (_, i) => `tests/s${String(i).padStart(3, '0')}.spec.js`);
const flat = (plan) => plan.shards.flatMap((s) => s.files).sort();

test.describe('#810 the shard split', () => {
  test('every file lands in exactly one shard, with no time, some times or a stale table', () => {
    const files = specs(50);
    const some = Object.fromEntries(files.slice(0, 20).map((f, i) => [f, i * 1000]));
    for (const table of [{}, some, { 'tests/gone.spec.js': 9e6, ...some }]) {
      for (const total of [1, 4, 7]) {
        const plan = planShards(files, table, total);
        expect(plan.shards).toHaveLength(total);
        expect(flat(plan)).toEqual(files);
      }
    }
  });

  test('balances by time, not by count', () => {
    const files = specs(9);
    const table = Object.fromEntries(files.map((f, i) => [f, i === 0 ? 80000 : 10000]));
    const plan = planShards(files, table, 2);
    expect(plan.shards.map((s) => s.ms)).toEqual([80000, 80000]);
    expect(plan.shards.map((s) => s.files.length)).toEqual([1, 8]);
  });

  test('every runner computes the same split, whatever order the files came in', () => {
    const files = specs(40);
    const table = Object.fromEntries(files.map((f, i) => [f, (i % 5) * 1000]));
    expect(planShards([...files].reverse(), table, 4)).toMatchObject({ shards: planShards(files, table, 4).shards });
  });

  test('a file with no recorded time weighs the median and is reported; a recorded zero is a time', () => {
    const plan = planShards(specs(4), { 'tests/s000.spec.js': 0, 'tests/s001.spec.js': 4000, 'tests/s002.spec.js': 9000 }, 1);
    expect(plan.unmeasured).toEqual(['tests/s003.spec.js']);
    expect(plan.shards[0].ms).toBe(0 + 4000 + 9000 + 4000);
  });

  test('the shard argument: 1-based and inside the total, anything else refused', () => {
    expect(parseShard('2/6')).toEqual({ index: 2, total: 6 });
    for (const bad of ['0/6', '7/6', '1/0', '1', '', undefined, '1/6x', '-1/6']) expect(parseShard(bad), String(bad)).toBeNull();
    const r = spawnSync(process.execPath, [SCRIPT, '7/6'], { encoding: 'utf8', windowsHide: true });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage');
  });

  test('CI runs the split through the script, with the shard count read from the matrix', () => {
    const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
    expect(yml).toContain('run: node scripts/test-shard.js ${{ matrix.shard }}/${{ strategy.job-total }}\n');
    expect(yml).not.toMatch(/--shard=/);
    // 1..n with no gap: a missing number is a shard nobody runs.
    const shards = /\n {8}shard: \[([\d, ]+)\]/.exec(yml);
    const list = shards ? shards[1].split(',').map(Number) : [];
    expect(list.length).toBeGreaterThan(1);
    expect(list).toEqual(list.map((_, i) => i + 1));
    expect(/\n {8}node-version: \[([^\]]+)\]/.exec(yml)?.[1].split(',')).toHaveLength(1); // job-total is shards x node versions
  });

  test('end to end: a shard of the real suite is exactly the tests of its files, no fewer and no more', () => {
    test.setTimeout(300000); // three listings of the whole suite
    const listed = (args) => {
      const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.split('\n').filter((l) => l.includes('.spec.js:')).map((l) => l.trim());
    };
    const fileOf = (l) => `tests/${/([\w./-]+\.spec\.js):\d/.exec(l)[1]}`;
    const all = listed([require.resolve('@playwright/test/cli'), 'test', '--list']);
    const files = [...new Set(all.map(fileOf))];
    expect(files.length).toBeGreaterThan(100);
    const mine = new Set(planShards(files, readTable(), 2).shards[0].files);
    // `--list` after the shard argument reaches Playwright: it lists the shard instead of running it.
    expect(listed([SCRIPT, '1/2', '--list'])).toEqual(all.filter((l) => mine.has(fileOf(l))));
  });

  test('a failing shard fails the script: Playwright\'s exit code is the script\'s', () => {
    test.setTimeout(240000); // two listings of the whole suite
    const r = spawnSync(process.execPath, [SCRIPT, '1/2', '--list', '--no-such-flag'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    expect(r.stdout).toContain('shard 1/2:'); // it got as far as handing its shard to Playwright
    expect(r.status).toBe(1);
  });

  test('a test declared outside its spec file is refused: no shard would run it', () => {
    const listing = (file) => ({ suites: [{ file: 'a.spec.js', specs: [], suites: [{ specs: [{ file: 'a.spec.js', title: 'own' }], suites: [{ specs: [{ file, title: 'shared' }] }] }] }] });
    expect(filesOfListing(listing('a.spec.js'))).toEqual(['a.spec.js']);
    expect(() => filesOfListing(listing('helper.js'))).toThrow(/a\.spec\.js: "shared" is declared in helper\.js/);
  });

  test('the run log writes each spec file\'s time, and a path it cannot write still records the run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt810-'));
    const saved = { d: process.env.WT_SPEC_DURATIONS_FILE, r: process.env.WT_TEST_RUNS_FILE };
    const one = (file, duration) => ({ location: { file: path.join(ROOT, file), line: 1 }, title: 't', outcome: () => 'expected', results: [{ duration }] });
    const run = (durations, log) => {
      process.env.WT_SPEC_DURATIONS_FILE = durations;
      process.env.WT_TEST_RUNS_FILE = log;
      const reporter = new RunLogReporter();
      reporter.onBegin({ configFile: path.join(ROOT, 'playwright.config.js') }, { allTests: () => [one('tests/a.spec.js', 5), one('tests/a.spec.js', 7), one('tests/b.spec.js', 3)] });
      reporter.onEnd({ status: 'passed', duration: 15, startTime: new Date() });
    };
    try {
      run(path.join(dir, 'ms.json'), path.join(dir, 'runs.jsonl'));
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'ms.json'), 'utf8'))).toEqual({ 'tests/a.spec.js': 12, 'tests/b.spec.js': 3 });
      run(path.join(dir, 'no', 'such', 'ms.json'), path.join(dir, 'runs2.jsonl'));
      expect(fs.readFileSync(path.join(dir, 'runs2.jsonl'), 'utf8')).toContain('"status":"passed"');
    } finally {
      for (const [name, value] of [['WT_SPEC_DURATIONS_FILE', saved.d], ['WT_TEST_RUNS_FILE', saved.r]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--update keeps the time of a spec the run did not cover and drops one that is gone', () => {
    test.setTimeout(120000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt810-'));
    const table = path.join(dir, 'table.json');
    try {
      fs.mkdirSync(path.join(dir, 'in', 'spec-durations-1'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'in', 'spec-durations-1', 'spec-durations-1.json'), JSON.stringify({ 'tests/account-autoswitch.spec.js': 1234, 'tests/gone.spec.js': 5 }));
      fs.writeFileSync(table, JSON.stringify({ ms: { 'tests/agent-ready.spec.js': 700, 'tests/account-autoswitch.spec.js': 9, 'tests/old.spec.js': 5 } }));
      const r = spawnSync(process.execPath, [SCRIPT, '--update', path.join(dir, 'in')], { encoding: 'utf8', windowsHide: true, env: { ...process.env, WT_SPEC_TABLE_FILE: table } });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(fs.readFileSync(table, 'utf8')).ms).toEqual({ 'tests/agent-ready.spec.js': 700, 'tests/account-autoswitch.spec.js': 1200 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the committed table is times by spec path', () => {
    for (const [f, ms] of Object.entries(readTable())) {
      expect(f).toMatch(/^tests\/[\w./-]+\.spec\.js$/);
      expect(Number.isInteger(ms) && ms >= 0, f).toBe(true);
    }
  });
});
