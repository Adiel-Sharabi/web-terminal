'use strict';
// Playwright reporter (#612): one line per run to the production checkout's
// logs/test-runs.jsonl (lib/usage-ops.js testRunRecord owns the line), so a run in a
// worktree that is deleted afterwards is still counted. `WT_TEST_RUNS_FILE` redirects it.
// Best effort: a reporter that throws would fail the run it only watches, so every step
// here is guarded and a write failure prints one line and nothing else.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ops = require('../lib/usage-ops');
const { knownRedFile, readKnownRed, keyOf } = require('../lib/known-red');

// The describe path is part of a test's name: two tests in a file can share the last title, and a known one must
// not cover the other. titlePath() is ['', project, file, ...describes, title].
const SEP = ` ${String.fromCodePoint(0x203a)} `;
const fullTitle = (t) => (t.titlePath ? t.titlePath().slice(3).join(SEP) : t.title);

function git(args, cwd) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

// Its own `try`: a path that cannot be written must not cost the run its line in the log.
function writeSpecDurations(tests) {
  const file = process.env.WT_SPEC_DURATIONS_FILE;
  if (!file) return;
  try {
    const ms = {};
    for (const t of tests) ms[t.file] = (ms[t.file] || 0) + t.ms;
    fs.writeFileSync(file, `${JSON.stringify(ms)}\n`);
  } catch (e) {
    console.error(`playwright-run-log: spec durations not written (${e.message})`);
  }
}

/// The end of a run in one glance (#806): what is new, and which known-red spec passed and can leave the list.
function sayKnown(rec, tests, state) {
  if (state === 'unreadable') { console.log('known-red: this machine\'s list cannot be read, failures are not marked'); return; }
  if (rec.failed || rec.errors) {
    const fresh = rec.failed - rec.failedKnown;
    const lines = rec.newFailing.map((f) => `\n  NEW ${f}`);
    if (fresh > lines.length) lines.push(`\n  and ${fresh - lines.length} more`);
    const outside = rec.errors ? `, ${rec.errors} error(s) outside any test (NEW)` : '';
    console.log(`known-red: ${fresh} NEW, ${rec.failedKnown} known on this machine${outside}${lines.join('')}`);
  }
  const fixed = tests.filter((t) => t.known && t.outcome === 'expected');
  for (const t of fixed) console.log(`known-red: ${t.file} "${t.title}" passed: if it is fixed, take it off (node scripts/known-red.js list, then remove)`);
}

class RunLogReporter {
  onError() { this.errors = (this.errors || 0) + 1; }

  onBegin(config, suite) {
    this.rootDir = (config && config.configFile) ? path.dirname(config.configFile) : process.cwd();
    this.suite = suite;
  }

  onEnd(result) {
    try {
      const root = this.rootDir || process.cwd();
      const tests = [];
      let ran = false;
      for (const t of (this.suite ? this.suite.allTests() : [])) {
        if ((t.results || []).length) ran = true;
        const ms = (t.results || []).reduce((a, r) => a + (r.duration || 0), 0);
        tests.push({
          file: path.relative(root, t.location.file).split(path.sep).join('/'),
          line: t.location.line, title: fullTitle(t), outcome: t.outcome(), ms,
        });
      }
      // `--list` also builds the reporters and calls onEnd ("passed", nothing run): not a run.
      if (!ran) return;
      // #810 - every spec file's time, for the shard table (scripts/test-shard.js --update). CI only sets it.
      writeSpecDurations(tests);
      const known = readKnownRed(knownRedFile(root));
      const knownKeys = new Set(known.list.map((e) => keyOf(e.file, e.title)));
      for (const t of tests) t.known = knownKeys.has(keyOf(t.file, t.title));
      const rec = ops.testRunRecord({
        machine: os.hostname(),
        branch: process.env.GITHUB_HEAD_REF || git(['rev-parse', '--abbrev-ref', 'HEAD'], root),
        commit: git(['rev-parse', '--short', 'HEAD'], root),
        ci: !!process.env.CI,
        status: result && result.status,
        startedAt: result && result.startTime ? result.startTime.getTime() : null,
        durationMs: result && result.duration,
        tests, knownRed: known.state !== 'unreadable', errors: this.errors,
      }, Date.now());
      sayKnown(rec, tests, known.state);
      // Synchronous: the runner exits right after onEnd, and an async append could be lost.
      const file = process.env.WT_TEST_RUNS_FILE || path.join(ops.mainLogsDir(root), 'test-runs.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
    } catch (e) {
      console.error(`playwright-run-log: not recorded (${e.message})`);
    }
  }

  printsToStdio() { return false; }
}

module.exports = RunLogReporter;
