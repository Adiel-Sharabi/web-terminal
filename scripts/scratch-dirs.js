#!/usr/bin/env node
'use strict';
// SSOT for the generated, disposable trees this repo's tooling creates OUTSIDE the
// production checkout (#80).
//
// WHY THEY LIVE OUTSIDE THE REPO AT ALL — this is deliberate, not sloppiness:
//   * rig.js's orphan sweep identifies rig processes by the rig directory's name, which
//     only works while that name cannot appear in a production command line;
//   * the Flutter build scripts write a STRIPPED copy of the tree (Firebase bits removed)
//     and must not do that inside the checkout they copied from.
// So "move them into the repo" is the wrong fix. The right one is to stop them littering
// C:\dev as siblings of real repos, and to make their disposability obvious — hence one
// clearly-scratch parent, and one place that decides where it is.
//
// WHY THE BASENAMES ARE PRESERVED. The obvious layout — .wt-scratch/{rig,winbuild,probe} —
// silently breaks rig.js's safety property. That sweep globs process command lines for
// `*<basename(RIG)>*`; with a basename of `rig` it would match any path containing "rig"
// and could kill unrelated node processes. Keeping `wt-rig` keeps the glob as specific as
// it was, and `wt-rig` still cannot occur inside `web-terminal`. Do not "tidy" these names.
//
// Every entry stays individually overridable by env var, so an existing WT_RIG_DIR keeps
// working and a machine that wants its scratch on another drive can say so once.
//
//   node scripts/scratch-dirs.js            # print all, as `name<TAB>path`
//   node scripts/scratch-dirs.js rig        # print one (Windows form)
//   node scripts/scratch-dirs.js winbuild --posix   # /c/dev/... form, for bash

const path = require('path');
const os = require('os');

/** Parent of every generated tree. Dot-prefixed so it sorts away from real repos. */
const PARENT = process.env.WT_SCRATCH_DIR
  || (process.platform === 'win32'
    ? 'C:\\dev\\.wt-scratch'
    : path.join(os.homedir(), '.wt-scratch'));

const DIRS = Object.freeze({
  /** Isolated web-terminal instance (scripts/rig/rig.js). */
  rig: process.env.WT_RIG_DIR || path.join(PARENT, 'wt-rig'),
  /** Stripped Flutter tree for the release Windows build. */
  winbuild: process.env.WT_WINBUILD_DIR || path.join(PARENT, 'ai-terminal-winbuild'),
  /** The working directory of the bug-hunt dispatcher's `claude -p` cases (#1021): never a project. */
  dispatch: process.env.WT_DISPATCH_DIR || path.join(PARENT, 'wt-dispatch'),
  /** Stripped Flutter tree for the input-probe build. */
  probe: process.env.WT_PROBE_DIR || path.join(PARENT, 'ai-terminal-probe'),
  /**
   * Isolated CODEX_HOME for the hook probe (scripts/rig/probe-codex-hooks.js).
   *
   * Isolation is a safety requirement, not tidiness: an installed-but-untrusted
   * `hooks.json` blocks EVERY new Codex session at an interactive trust prompt,
   * which is fatal for a worker-spawned PTY with nobody to answer it. The probe
   * must never write into the real `~/.codex`.
   */
  codexHooks: process.env.WT_CODEX_HOOKS_DIR || path.join(PARENT, 'codex-hook-probe'),
  /**
   * Throwaway working directories for the Playwright suite (#177).
   *
   * A spec that asserts "this session has NO transcript" needs a cwd no agent
   * has ever run in. The default is `WT_CWD` = `%TEMP%` (playwright.config.js),
   * which is emphatically not that: several specs write Codex rollout fixtures
   * declaring `cwd: %TEMP%`, and transcript resolution matches a rollout to a
   * session BY CWD — so those fixtures answer for every "no transcript"
   * session in the suite. An empty directory nothing else names is what makes
   * the assertion a property of the test instead of of the machine.
   */
  tests: process.env.WT_TESTS_DIR || path.join(PARENT, 'wt-tests'),
  /**
   * Per-run working directories for scripts/rig/probe-askq-layout.js.
   *
   * Must sit under the trusted tree (trust is inherited, so claude boots to its
   * composer instead of the folder-trust dialog whose default row is "No, exit")
   * and must NOT be under `rig`: rig.js's orphan sweep matches the `wt-rig` basename
   * in command lines, and these directories are created and deleted per run.
   */
  askq: process.env.WT_ASKQ_DIR || path.join(PARENT, 'askq-runs'),
  /**
   * The working directory of the `claude -p` run that writes an inbox digest (#383).
   * Never a project: the run has every tool off, and a project cwd would still hand
   * the CLI a CLAUDE.md to read and a repo to be confused by.
   */
  digest: process.env.WT_DIGEST_DIR || path.join(PARENT, 'digest-runs'),
  /** The working directory of Mission Control's Ask runs (#511): the digest's rule, its own folder. */
  analyst: process.env.WT_ANALYST_DIR || path.join(PARENT, 'analyst-runs'),
  /** The working directory of the check-in pre-check's tools-off runs (#540): the digest's rule, its own folder. */
  precheck: process.env.WT_PRECHECK_DIR || path.join(PARENT, 'check-in-precheck-runs'),
});

/** `C:\dev\x\y` -> `/c/dev/x/y`, the form Git Bash needs. */
function toPosix(p) {
  return p.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`).replace(/\\/g, '/');
}

function main(argv) {
  const posix = argv.includes('--posix');
  const name = argv.find((a) => !a.startsWith('--'));
  const fmt = (p) => (posix ? toPosix(p) : p);

  if (!name) {
    for (const [k, v] of Object.entries(DIRS)) console.log(`${k}\t${fmt(v)}`);
    return 0;
  }
  if (!(name in DIRS)) {
    console.error(`unknown scratch dir '${name}' — known: ${Object.keys(DIRS).join(', ')}`);
    return 1;
  }
  console.log(fmt(DIRS[name]));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { PARENT, DIRS, toPosix };
