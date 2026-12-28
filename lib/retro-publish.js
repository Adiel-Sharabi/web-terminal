'use strict';
// #996 - who may publish the owner's weekly page, and what became of the last try. The page is a claude.ai
// artifact of ONE Claude account; a publisher session started under another one is answered "not found".
// scripts/retro-artifact.js publishes with these rules and server.js takes a page from a cluster machine by them.

const fs = require('fs');
const path = require('path');
const { identity } = require('./account-autoswitch');

const SLUG_RE = /^[A-Za-z0-9-]{8,64}$/;
const RETRY_MS = 60 * 60e3;
const MAX_TRIES = 3; // publisher sessions per week: a try that started none costs nothing and is not counted

/** config `retro.artifact.account` - `{ "email", "organization"? }`, the login that owns the page; null when unset.
 *  A value of another shape is refused: read as unset it would publish under whatever login is active. */
function pageAccount(cfg) {
  const a = cfg && cfg.retro && cfg.retro.artifact && cfg.retro.artifact.account;
  if (a === undefined || a === null) return null;
  if (typeof a.email !== 'string' || !a.email) throw new Error('config.json retro.artifact.account must be {"email": "...", "organization": "..."}');
  return a;
}

/** Is [active] (lib/claude-account.js status().active) the login that owns the page? Compared by the account
 *  switcher's identity (email and organization); without a configured organization, by email. */
function ownsPage(active, account) {
  if (!active || !active.email || !account || !account.email) return false;
  const who = (email, organization) => identity({ email: String(email).toLowerCase(), organization });
  return who(active.email, active.organization) === who(account.email, account.organization || active.organization);
}

const stateFile = (dir) => path.join(dir, 'state.json');

/** `{ week, at, tries, version?, error?, id? }` of the last publish from [dir], or null. */
function readState(dir) {
  try { return JSON.parse(fs.readFileSync(stateFile(dir), 'utf8')) || null; } catch { return null; }
}

function writeState(dir, state) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(stateFile(dir), JSON.stringify(state));
}

/** Should the newest saved [week] be published (again) now? */
function publishDue(state, week, now) {
  if (!state || state.week !== week) return true;
  if (state.version) return false;
  return (state.tries || 0) < MAX_TRIES && now - (state.at || 0) >= RETRY_MS;
}

/** Runs one publish and records what became of it in [dir]. [run] gets `started()`, to call once a publisher
 *  session exists, and resolves to `{ version }`. */
async function recorded(dir, { week, id }, run, now = Date.now) {
  const before = readState(dir);
  let tries = before && before.week === week ? before.tries || 0 : 0;
  const write = (more) => writeState(dir, { week, ...(id ? { id } : {}), at: now(), tries, ...more });
  write({});
  try {
    const done = await run(() => { tries += 1; write({}); });
    write({ version: done.version });
    return done;
  } catch (e) {
    write({ error: e.message });
    throw e;
  }
}

module.exports = { SLUG_RE, RETRY_MS, MAX_TRIES, pageAccount, ownsPage, readState, writeState, publishDue, recorded };
