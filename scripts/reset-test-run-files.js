#!/usr/bin/env node
'use strict';
// Start-of-run reset for the per-run test state files (#240, #272).
//
// Runs as the FIRST HALF of the Playwright `webServer.command`
// (`node scripts/reset-test-run-files.js && node server.js`), and only there:
//
//  * A real run is the ONLY thing that executes a webServer command. A listing
//    (`playwright test --list`, the VS Code extension re-listing on save) loads
//    `playwright.config.js` but never launches the server, so it can no longer
//    delete anything. When the delete lived at config module scope, a listing
//    during a live run emptied the token store under it: `loadApiTokens()` then
//    read `{}` on its next refresh and every token minted so far stopped working.
//  * Workers never run it either, so a worker restarted after a failing test
//    cannot delete mid-run (the reason an earlier cut gated on TEST_WORKER_INDEX).
//  * `&&` orders it BEFORE `server.js` reads either file - #240's requirement:
//    plugin setup (where the webServer lives) runs before globalSetup, so by
//    then the server has already read whatever the last run left.
//
// The files:
//  * `config.test.json` (#240) - the path `server.js` derives under `WT_TEST`.
//    Deleting it puts the run where a fresh CI checkout is; the specs that need
//    config recreate it through `PUT /api/config`.
//  * the API token store at `WT_API_TOKENS_FILE` (#272) - set by
//    `playwright.config.js`, inherited through the webServer env. A token minted
//    by one run must not still authenticate in the next.
//
// REFUSES to touch a production file. This script deletes by path, and the token
// path comes from the environment; a mis-set variable must not be able to turn a
// test reset into the deletion of the real credential store or the real config.
const fs = require('fs');
const path = require('path');

// `WT_RESET_ROOT` exists ONLY so tests/api-tokens-isolation.spec.js can drive the refusal
// against a scratch tree holding a FAKE api-tokens.json. A refusal test pointed at the
// real checkout would delete the real store the day the refusal broke.
const CHECKOUT = path.join(__dirname, '..');
const ROOT = process.env.WT_RESET_ROOT ? path.resolve(process.env.WT_RESET_ROOT) : CHECKOUT;
// The production files of BOTH trees are refused, so the override can widen what is
// protected but never narrow it: setting WT_RESET_ROOT elsewhere does not make the real
// checkout's store deletable.
const PRODUCTION = new Set([CHECKOUT, ROOT].flatMap((dir) =>
  ['api-tokens.json', 'scoped-tokens.json', 'scoped-tokens.renewed.json', 'config.json', 'cluster-tokens.json', 'push-devices.json', path.join('logs', 'work-items.jsonl'), path.join('logs', 'work-items.jsonl.1'), 'mc-tracker-cache.json', path.join('logs', 'test-runs.jsonl'), path.join('logs', 'reviews.jsonl'), 'cloud-sessions.json'].map((f) => path.resolve(dir, f).toLowerCase())));

function reset(file, issue) {
  const abs = path.resolve(ROOT, file);
  if (PRODUCTION.has(abs.toLowerCase())) {
    console.error(`[test-reset] REFUSED: ${path.basename(abs)} is a production file (${issue})`);
    process.exitCode = 1;
    return;
  }
  try {
    fs.unlinkSync(abs);
    // stderr, not stdout: Playwright discards a webServer's stdout and forwards its stderr.
    console.error(`[test-reset] removed ${path.basename(abs)} left by an earlier run (${issue})`);
  } catch (e) {
    // ENOENT is the normal case (CI, or a run that cleaned up). Anything else is worth
    // seeing rather than swallowing - a locked file would silently reinstate the leak.
    if (e.code !== 'ENOENT') console.warn(`[test-reset] could not remove ${path.basename(abs)}:`, e.message);
  }
}

if (process.env.WT_TEST !== '1') {
  // Only ever meaningful inside the suite's webServer, which sets WT_TEST=1.
  console.error('[test-reset] WT_TEST is not 1 - refusing to reset anything');
  process.exit(1);
}
reset('config.test.json', '#240');
if (process.env.WT_API_TOKENS_FILE) reset(process.env.WT_API_TOKENS_FILE, '#272');
else {
  console.error('[test-reset] WT_API_TOKENS_FILE is not set - the server would mint into production');
  process.exitCode = 1;
}
// Below the guard, not between it and its `if`: #298 once landed there, which hung the
// #272 refusal off the briefs file instead of the token store.
if (process.env.WT_SESSION_BRIEFS_FILE) reset(process.env.WT_SESSION_BRIEFS_FILE, '#298');
if (process.env.WT_DEVICE_OPS_FILE) reset(process.env.WT_DEVICE_OPS_FILE, '#311');
// #425 - the usage logs (and the one rotated generation of each).
for (const v of ['WT_HANDOFF_SKIPS_FILE', 'WT_SESSION_COST_FILE', 'WT_DEVICE_VIEWS_FILE', 'WT_UI_EVENTS_FILE', 'WT_ACCOUNT_USAGE_FILE', 'WT_ACCOUNT_WEEK_FILE', 'WT_STUCK_LOG_FILE']) {
  if (process.env[v]) { reset(process.env[v], '#425'); reset(`${process.env[v]}.1`, '#425'); }
}
// #612 - the operations recorders: a run's start line must be this run's, not the last one's.
for (const v of ['WT_DELIVERY_LOG_FILE', 'WT_HEALTH_LOG_FILE', 'WT_LEASE_LOG_FILE', 'WT_TEST_RUNS_FILE', 'WT_REVIEWS_FILE', 'WT_FIX_EVENTS_FILE', 'WT_CHANGES_FILE']) {
  if (process.env[v]) { reset(process.env[v], '#612'); reset(`${process.env[v]}.1`, '#612'); }
}
// #413 - the work-item event log (and its one rotated generation).
if (process.env.WT_WORK_ITEMS_LOG_FILE) {
  reset(process.env.WT_WORK_ITEMS_LOG_FILE, '#413');
  reset(`${process.env.WT_WORK_ITEMS_LOG_FILE}.1`, '#413');
  const probe = `${process.env.WT_WORK_ITEMS_LOG_FILE.replace(/\.jsonl$/, '')}.probe.jsonl`; // #633
  reset(probe, '#633');
  reset(`${probe}.1`, '#633');
}
// #466 - the sessions journal (and its one rotated generation).
if (process.env.WT_SESSIONS_JOURNAL_FILE) {
  reset(process.env.WT_SESSIONS_JOURNAL_FILE, '#466');
  reset(`${process.env.WT_SESSIONS_JOURNAL_FILE}.1`, '#466');
}
// #529 - the fleet usage ledger: a run starts with an empty ledger, an empty fixture tree and no remembered
// Claude sessions. The two directories are removed only when their name ends in `.test` (never a real ledger).
for (const d of [process.env.WT_FLEET_USAGE_DIR, process.env.WT_FLEET_USAGE_CLAUDE_DIR, process.env.WT_RETRO_DIR]) {
  if (!d) continue;
  if (!path.basename(d).endsWith('.test')) { console.error(`[test-reset] REFUSED: ${path.basename(d)} is not a .test directory (#529)`); process.exitCode = 1; continue; }
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { console.warn(`[test-reset] could not remove ${path.basename(d)}:`, e.message); }
}
if (process.env.WT_AGENT_SESSIONS_FILE) {
  reset(process.env.WT_AGENT_SESSIONS_FILE, '#529');
  reset(`${process.env.WT_AGENT_SESSIONS_FILE}.1`, '#529');
}
// #351 - the spawn reaper's verdicts: per-run state like the files above, so a run starts
// from none rather than from whatever an interrupted one left.
if (process.env.WT_SPAWNED_SESSIONS_FILE) reset(process.env.WT_SPAWNED_SESSIONS_FILE, '#351');
// #359 - a restart hold an interrupted run left on would refuse every session the next
// run tries to create.
if (process.env.WT_MAINTENANCE_FILE) reset(process.env.WT_MAINTENANCE_FILE, '#359');
if (process.env.WT_QUIET_NOTICES_FILE) reset(process.env.WT_QUIET_NOTICES_FILE, '#868');
if (process.env.WT_OWNER_ALERTS_FILE) reset(process.env.WT_OWNER_ALERTS_FILE, '#958');
// Usage freeze - a freeze an interrupted run left on would refuse every session the next run creates.
if (process.env.WT_USAGE_FREEZE_FILE) reset(process.env.WT_USAGE_FREEZE_FILE, 'usage-freeze');
if (process.env.WT_USAGE_FREEZE_STATE_FILE) reset(process.env.WT_USAGE_FREEZE_STATE_FILE, 'usage-freeze');
// #686/#769 - a scoped token minted by one run must not still authenticate in the next.
if (process.env.WT_SCOPED_TOKENS_FILE) {
  reset(process.env.WT_SCOPED_TOKENS_FILE, '#686');
  reset(process.env.WT_SCOPED_TOKENS_FILE.replace(/(\.json)?$/i, '.renewed.json'), '#763'); // its renewals
}
// #975 - cloud sessions: a run starts from none (a start an interrupted run left would read as failed).
if (process.env.WT_CLOUD_FILE) {
  reset(process.env.WT_CLOUD_FILE, '#975');
  // ...and its folder of messages, only when its name ends in `.test` (never a real one).
  const messages = path.resolve(ROOT, process.env.WT_CLOUD_FILE.replace(/\.json$/i, ''));
  if (path.basename(messages).endsWith('.test')) {
    try { fs.rmSync(messages, { recursive: true, force: true }); } catch (e) { console.warn(`[test-reset] could not remove ${path.basename(messages)}:`, e.message); }
  }
}
// #467 - the push device registry: a run starts with no devices but its own.
if (process.env.WT_PUSH_DEVICES_FILE) reset(process.env.WT_PUSH_DEVICES_FILE, '#467');
// #502 - the tracker-details cache: a run starts from no cached work items.
if (process.env.WT_MC_TRACKER_CACHE_FILE) reset(process.env.WT_MC_TRACKER_CACHE_FILE, '#502');
// #505 - Mission Control's stage history: a run starts from none.
if (process.env.WT_MC_STATE_FILE) reset(process.env.WT_MC_STATE_FILE, '#505');
