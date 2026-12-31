const { defineConfig } = require('@playwright/test');
const crypto = require('crypto');
const path = require('path');

// #616 - at module scope on purpose: every worker re-loads this file, and each one needs it.
require('./tests/no-pooled-sockets');

// Issue #18: test-run-scoped handshake token shared by server.js and the
// pty-worker it spawns (WT_SPAWN_WORKER=1). Unique per run so parallel/
// previous-run stragglers can't accidentally authenticate.
const TEST_IPC_TOKEN = crypto.randomBytes(32).toString('base64');

// #72 — the Claude metrics mirror. Set on process.env (not just the webServer block)
// so the spec and the server under test agree on the path without either hardcoding
// it, and so a run can never write into the production claude-metrics.json that the
// real server loads on its next restart. The short debounce lets a spec assert the
// file's content through the ordinary code path instead of waiting out 10s.
process.env.WT_CLAUDE_METRICS_FILE = path.join(__dirname, 'claude-metrics.test.json');
process.env.WT_CLAUDE_METRICS_DEBOUNCE_MS = '250';

// #389 - the home whose Claude login /api/claude-account reads and switches. Without it
// the server under test would switch the REAL login of the machine running the suite;
// server.js refuses the route under WT_TEST when this is unset. Only a path is set here
// (never a delete at module scope, see #240): tests/claude-account.spec.js fills it.
process.env.WT_CLAUDE_ACCOUNT_HOME = path.join(require('os').tmpdir(), 'wt-claude-account-test-home');

// #204 — the same protection, for a file that matters more. `cluster-tokens.json`
// holds a live bearer token for every peer in the real cluster, and
// tests/cluster-proxy-drop.spec.js has to PUT AN ENTRY IN IT (one pointing at a dead
// port, so the proxy's remote link is down and the reconnect buffer is the path under
// test). Backing the real file up around the test would not be enough: a suite run
// that is SIGTERM'd part-way — which is exactly what happens when the full suite
// outlives a 10-minute tool ceiling — never reaches its restore. Redirecting the path
// means the real file is not merely restored, it is never opened.
process.env.WT_CLUSTER_TOKENS_FILE = path.join(__dirname, 'cluster-tokens.test.json');

// #240 — and the same problem for the file the suite writes ON PURPOSE. Redirecting
// the path is what saves the two files above; `config.test.json` IS the redirect, so
// nothing protects it from the run before. It is gitignored, so no checkout restores
// it, and `global-teardown.js` restores only `config.json`/`sessions.json` — which an
// interrupted run never reaches anyway. So whatever the last run left is what the next
// one starts from, permanently, on that machine alone: reproducible for one person and
// invisible in CI, which has no such file. Measured on adiel-Home 2026-09-07, a leaked
// `autoResumeOnReset: false` failed the #227 arming chain on every later local run
// while CI stayed green.
//
// Deleting it puts the run in exactly the state a fresh CI checkout is in — the state
// every run is already proven green from — rather than inventing a template that would
// become its own thing to keep in step. The specs that need config recreate it through
// `PUT /api/config` as they always have.
//
// THE DELETE LIVES IN THE webServer COMMAND (`scripts/reset-test-run-files.js`), not
// here and not in `global-setup.js`:
//  * not `global-setup.js` (#177's home for start-of-run sweeps): Playwright runs plugin
//    setup - where the `webServer` lives - BEFORE globalSetup, so by then `server.js` has
//    already read the poisoned file, and `_refreshLiveConfig` skips a file that no longer
//    exists, pinning the stale values in cache for the whole run;
//  * not here, at module scope, where it used to be: this file is also loaded by every
//    WORKER (re-required on start, and a fresh worker follows every failing test) and by
//    every LISTING (`--list`, `--ui`, the VS Code extension re-listing on save). Either
//    one fired the delete in the middle of a live run - harmless-ish for the config, but
//    for the token store below it revoked every token the run had minted so far.
// Only a real run executes the webServer command, and `&&` puts the reset strictly
// before `server.js` reads either file.

// #272 follow-up — the API TOKEN store, which had no redirect at all. `server.js`
// resolved `api-tokens.json` beside itself unconditionally, so every run minted live,
// 90-day, full-access bearer tokens into the PRODUCTION store of whatever checkout it ran
// in (hundreds of `exec-test` / `client:companion:test-device` / `client:evilscript`
// entries, none ever revoked). Same treatment as `cluster-tokens.test.json` above, plus
// the #240 reset (in the webServer command, see above): a token minted by one run must
// not still authenticate in the next. `tests/api-tokens-isolation.spec.js` is the gate -
// it fails if this path is the production store, or if minting a token through the
// suite's server changes the production file. Set on process.env so the webServer env
// below, the specs, and any server a spec spawns all inherit the same path.
process.env.WT_API_TOKENS_FILE = path.join(__dirname, 'api-tokens.test.json');
// #686/#769 - the scoped token store (lib/scoped-tokens.js); reset per run like the one above, so the suite never opens the real one.
process.env.WT_SCOPED_TOKENS_FILE = path.join(__dirname, 'scoped-tokens.test.json');
// #298 - the sessions dashboard's brief store. A spec that reports, pins or opts out
// must never write into production's session-briefs.json; reset per run like the above.
process.env.WT_SESSION_BRIEFS_FILE = path.join(__dirname, 'session-briefs.test.json');
// #340 - hand-off brief files land here, never in the production handoffs/ dir.
process.env.WT_HANDOFF_DIR = path.join(__dirname, 'handoffs.test');
// #413 - the work-item event log. The suite's reports and closes must never land in
// production's logs/work-items.jsonl, where a `continue ado:N` would read them; reset per run.
process.env.WT_WORK_ITEMS_LOG_FILE = path.join(__dirname, 'work-items.test.jsonl');
// #466 - the sessions journal: the suite's opens and closes never land in production's
// logs/sessions-journal.jsonl, where the supervisor would merge them into the real journal.
process.env.WT_SESSIONS_JOURNAL_FILE = path.join(__dirname, 'sessions-journal.test.jsonl');
// #467 - the push device registry: the suite's registrations never land in production's
// push-devices.json, where a real push would fan out to them; reset per run.
process.env.WT_PUSH_DEVICES_FILE = path.join(__dirname, 'push-devices.test.json');
// #529 - the fleet usage ledger: its files, the persisted Claude-session map and the fixture ~/.claude tree a spec
// fills all live under this checkout and are reset per run; the suite never reads or writes the machine's real ones.
process.env.WT_FLEET_USAGE_DIR = path.join(__dirname, 'usage-ledger.test');
process.env.WT_FLEET_USAGE_CLAUDE_DIR = path.join(__dirname, 'usage-claude.test');
process.env.WT_AGENT_SESSIONS_FILE = path.join(__dirname, 'agent-sessions.test.jsonl');
process.env.WT_FLEET_USAGE_ROOTS = path.join(__dirname, 'usage-claude.test', 'work');
// #393 - the agent settings the context budget reads (autoCompactWindow). Never the real
// ~/.claude/settings.json: the suite's budget must not depend on the machine it runs on, and
// tests/context-budget.spec.js writes and edits this one to prove the setting is read live.
process.env.WT_AGENT_SETTINGS_DIR = path.join(require('./scripts/scratch-dirs').DIRS.tests, 'agent-settings');
// #311 - the device-ops log. The suite's submits must never land in production's
// logs/device-ops.jsonl, where they would be counted as real use; reset per run like the above.
process.env.WT_DEVICE_OPS_FILE = path.join(__dirname, 'device-ops.test.jsonl');
// #425 - the usage logs (hand-off skip reasons, session cost, viewer time): the suite's copies,
// reset per run, so its sessions never count as real use in production's logs/.
process.env.WT_HANDOFF_SKIPS_FILE = path.join(__dirname, 'handoff-skips.test.jsonl');
process.env.WT_SESSION_COST_FILE = path.join(__dirname, 'session-cost.test.jsonl');
process.env.WT_DEVICE_VIEWS_FILE = path.join(__dirname, 'device-views.test.jsonl');
process.env.WT_ACCOUNT_USAGE_FILE = path.join(__dirname, 'account-usage.test.jsonl'); // #1034
process.env.WT_ACCOUNT_WEEK_FILE = path.join(__dirname, 'account-week.test.jsonl'); // #1021
process.env.WT_STUCK_LOG_FILE = path.join(__dirname, 'stuck.test.jsonl'); // #1021
// #608 - companion screens, answer surfaces, `you` waits, pushes.
process.env.WT_UI_EVENTS_FILE = path.join(__dirname, 'ui-events.test.jsonl');
// #612 - the operations recorders (lib/usage-ops.js), never into production's logs/.
process.env.WT_DELIVERY_LOG_FILE = path.join(__dirname, 'delivery.test.jsonl');
process.env.WT_HEALTH_LOG_FILE = path.join(__dirname, 'health.test.jsonl');
process.env.WT_LEASE_LOG_FILE = path.join(__dirname, 'lease-log.test.jsonl');
// #612 - the weekly retrospective's files and its model: the suite's own folder and a fake CLI.
process.env.WT_RETRO_DIR = path.join(__dirname, 'retro.test');
process.env.WT_RETRO_COMMAND = JSON.stringify([process.execPath, path.join(__dirname, 'tests', 'fixtures', 'fake-retro-cli.js')]);
// #351 - the spawn reaper's verdicts, and its classify window: 60 s, generous on purpose. A spec
// that needs a viewer INSIDE the window has 60 s of slack on a host whose processes stall for
// seconds at a time (a bare Node timer measured 8 s late on Home), and one that needs it PASSED
// does not sleep for it - it moves the clock with POST /api/test/spawn-age/:id.
process.env.WT_SPAWNED_SESSIONS_FILE = path.join(__dirname, 'spawned-sessions.test.json');
process.env.WT_SPAWN_CLASSIFY_MS = '60000';
// The suite server's own sweep must not run inside a suite run: specs age sessions by hours, so
// it would close one under the spec that aged it (the 5-minute tick did, on master CI,
// 2026-12-22). A sweep in the suite is only ever a spec's POST /api/test/spawn-reaper-sweep.
process.env.WT_SPAWN_SWEEP_EVERY_MS = String(24 * 60 * 60 * 1000);
// #359 - the restart hold. A hold left in production's maintenance.json by a spec would
// refuse every new session on the real server; reset per run like the above.
process.env.WT_MAINTENANCE_FILE = path.join(__dirname, 'maintenance.test.json');
// #868 - the owner notices held for quiet hours: the suite's copy, reset per run.
process.env.WT_QUIET_NOTICES_FILE = path.join(__dirname, 'quiet-notices.test.json');
process.env.WT_OWNER_ALERTS_FILE = path.join(__dirname, 'owner-alerts.test.json'); // #958
// Usage freeze - the suite must NEVER read or write the real ~/.claude/usage-freeze.json:
// a freeze left there by a spec would freeze this machine (and every script that honours it).
process.env.WT_USAGE_FREEZE_FILE = path.join(__dirname, 'usage-freeze.test.json');
process.env.WT_USAGE_FREEZE_STATE_FILE = path.join(__dirname, 'usage-freeze-state.test.json');
// #412 - the lease table and this machine's cleanup ledger. The suite's server has no
// `leases` config, so it never writes either; redirected anyway, because a spec that ever
// gave it one must not move a production lease or clean up what production recorded.
process.env.WT_LEASES_FILE = path.join(__dirname, 'leases.test.json');
process.env.WT_LEASE_RECORDS_FILE = path.join(__dirname, 'lease-records.test.json');
// #975 - cloud sessions: the suite's store, reset per run; never the production cloud-sessions.json. Under
// WT_TEST the server also takes the CLI, the git remote and the transcript folder only from a test's own env.
process.env.WT_CLOUD_FILE = path.join(__dirname, 'cloud-sessions.test.json');
// #502 - the tracker-details cache. The suite's fake answers must never land in production's
// mc-tracker-cache.json (they would be served as real work items); reset per run.
process.env.WT_MC_TRACKER_CACHE_FILE = path.join(__dirname, 'mc-tracker-cache.test.json');
// #505 - Mission Control's state (stage history): the suite's subjects must never land in
// production's mc-state.json; reset per run.
process.env.WT_MC_STATE_FILE = path.join(__dirname, 'mc-state.test.json');
// #366 - the binary behind GET /api/dashboard/background-agents. The suite must never launch
// the real CLI: its listing names every project's sessions on the machine, and a developer
// box and a CI runner would answer differently. Pointing it at a path that does not exist
// makes the route's answer the same everywhere ({available:false}), and means a regression
// that ignored the override would show up on any machine that has a real `claude`.
process.env.WT_CLAUDE_BIN = path.join(__dirname, 'no-such-claude.test.exe');
// #383 - the inbox digest runs `claude -p`. The suite must never call the real model, so the
// runner is a fake CLI (tests/fixtures/fake-digest-cli.js) that records what it was given
// into FAKE_DIGEST_DIR and answers as that directory's mode.json says. The ceiling is short
// so the timeout spec does not wait 90 s; a normal fake run answers in well under a second.
process.env.WT_INBOX_DIGEST_COMMAND = JSON.stringify([process.execPath, path.join(__dirname, 'tests', 'fixtures', 'fake-digest-cli.js')]);
process.env.FAKE_DIGEST_DIR = path.join(require('./scripts/scratch-dirs').DIRS.tests, 'digest-fake');
process.env.WT_INBOX_DIGEST_TIMEOUT_MS = '4000';
// #511 - Mission Control's Ask runs `claude -p` the same way: a fake CLI here too
// (tests/fixtures/fake-analyst-cli.js), recording into FAKE_ANALYST_DIR.
process.env.WT_MC_ANALYST_COMMAND = JSON.stringify([process.execPath, path.join(__dirname, 'tests', 'fixtures', 'fake-analyst-cli.js')]);
process.env.FAKE_ANALYST_DIR = path.join(require('./scripts/scratch-dirs').DIRS.tests, 'analyst-fake');
process.env.WT_MC_ANALYST_TIMEOUT_MS = '4000';
// #540 - the check-in's pre-check runs `claude -p` too: a fake CLI (tests/fixtures/fake-precheck-cli.js), recording
// into FAKE_PRECHECK_DIR and answering as that directory's mode.json says (default: wake, which is what a check-in
// did before). The usage ledger the server appends its decisions to is a file of its own - never the real one.
process.env.WT_CHECKIN_PRECHECK_COMMAND = JSON.stringify([process.execPath, path.join(__dirname, 'tests', 'fixtures', 'fake-precheck-cli.js')]);
process.env.FAKE_PRECHECK_DIR = path.join(require('./scripts/scratch-dirs').DIRS.tests, 'precheck-fake');
process.env.WT_CHECKIN_PRECHECK_TIMEOUT_MS = '4000';
process.env.WT_USAGE_LEDGER_FILE = path.join(__dirname, 'handoffs.test', 'usage-ledger.test.jsonl');
// One variable the digest child must NOT inherit by each scrub rule (exact name, WT_ prefix)
// and one it must keep, so the route-level env assertion cannot pass on a server env that
// holds none of them (CI's does not).
process.env.CLAUDE_CODE_SSE_PORT = '1';
process.env.WT_DIGEST_SPEC_SCRUBBED = '1';
process.env.CLAUDE_CODE_DIGEST_SPEC_KEPT = '1';

module.exports = defineConfig({
  testDir: './tests',
  timeout: 30000,
  retries: 0,
  workers: 1,
  testIgnore: ['**/diagnostic*', '**/mobile-debug*', '**/paste-diag*'],
  // #612 - Playwright's own default (dot in CI, list otherwise) plus one line per run in
  // the production checkout's logs/test-runs.jsonl. A `--reporter` flag replaces both.
  reporter: [[process.env.CI ? 'dot' : 'list'], [path.join(__dirname, 'scripts', 'playwright-run-log.js')]],
  // #177: sweep Codex rollout fixtures an interrupted earlier run left in the
  // real ~/.codex/sessions tree. They match on cwd and are the newest rollouts
  // on disk, so they answer for specs asserting "no transcript" until removed.
  globalSetup: path.join(__dirname, 'tests', 'global-setup.js'),
  globalTeardown: path.join(__dirname, 'tests', 'global-teardown.js'),
  use: {
    baseURL: 'http://127.0.0.1:17681',
  },
  webServer: {
    // The reset runs first, and only in a real run - see the #240/#272 note above.
    command: 'node scripts/reset-test-run-files.js && node server.js',
    url: 'http://127.0.0.1:17681/login',
    env: {
      ...process.env,
      WT_TEST: '1',
      // Test-only override of the reset script's root (scripts/reset-test-run-files.js).
      // A value left in a developer's shell would otherwise reach a REAL run, so the
      // real config.test.json would never be reset (#240 reopening, green) and one
      // under that directory would be deleted instead. `undefined` is dropped by spawn.
      WT_RESET_ROOT: undefined,
      // #612 - for the server only: set process-wide, WT_TEST_RUNS_FILE would also redirect the run-log
      // reporter, and this run would not be recorded.
      WT_TEST_RUNS_FILE: path.join(__dirname, 'test-runs.test.jsonl'),
      WT_REVIEWS_FILE: path.join(__dirname, 'reviews.test.jsonl'),
      WT_FIX_EVENTS_FILE: path.join(__dirname, 'fix-events.test.jsonl'),
      WT_CHANGES_FILE: path.join(__dirname, 'changes.test.jsonl'),
      WT_PORT: '17681',
      WT_USER: 'testuser',
      WT_PASS: 'testpass:colon',
      WT_CWD: process.env.TEMP || 'C:\\Windows\\Temp',
      WT_HOST: '127.0.0.1',
      WT_RATE_LIMIT_BLOCK: '1000',
      // Hot-reload Phase 3+: have server.js spawn the pty-worker as a child
      // process so tests have a fully-wired server without a separate monitor.
      WT_SPAWN_WORKER: '1',
      // Use a test-specific pipe so production worker (if any) isn't disturbed.
      WT_WORKER_PIPE: process.platform === 'win32'
        ? '\\\\.\\pipe\\web-terminal-pty-test'
        : '/tmp/web-terminal-pty-test.sock',
      // Issue #18: shared handshake token for server.js <-> pty-worker IPC.
      WT_IPC_TOKEN: TEST_IPC_TOKEN,
      // Shorten the hook-event idle debounce so tests don't wait 750ms per
      // debounce assertion. server.js reads this on startup.
      WT_HOOK_STOP_DEBOUNCE_MS: '200',
      // G2 FCM transport: capture sends to an in-memory sink (no network) and
      // drive the FCM path alongside ntfy so integration tests exercise it.
      WT_FCM_TEST: '1',
      WT_PUSH_PROVIDER: 'both',
      // #467 quiet hours hold every push at night and on Shabbat: pinned OFF for the suite,
      // or every push spec would fail when the suite runs at 23:00. A spec turns them on
      // with POST /api/test/quiet.
      WT_QUIET_FORCE: '0',
      // The running-work badge's stuck backstop, in seconds instead of 6 hours, so a
      // spec can watch a stranded launch expire for real rather than assert around it.
      // Only that one code path reads it.
      WT_BG_TASK_MAX_AGE_MS: '2500',
      // #502 - both trackers point at the fake tracker tests/mc-routes.spec.js
      // serves on this port, and the tokens are the suite's own: under WT_TEST the server never
      // reads a real GitHub token or ADO PAT, and nothing in the suite reaches a real tracker.
      WT_MC_GITHUB_API: 'http://127.0.0.1:17688/gh',
      WT_MC_ADO_URL: 'http://127.0.0.1:17688/ado',
      WT_MC_GITHUB_TOKEN: 'suite-github-token',
      WT_MC_ADO_PAT: 'suite-ado-pat',
      // #567 - the work board's own-repo source reads this repo from the fake tracker (never the checkout's origin).
      WT_MC_BOARD_OWN_REPO: 'acme/own',
    },
    reuseExistingServer: false,
    timeout: 30000,
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
  ],
});
