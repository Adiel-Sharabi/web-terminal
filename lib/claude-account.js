'use strict';
// This machine's Claude Code login, and switching it between saved accounts (#389).
// The one owner of the rule: scripts/claude-account.js (CLI) and the
// /api/claude-account routes (the companion's per-machine "Switch account") both call it.
//
// A login is TWO blocks in two files, and a switch changes those two keys and
// nothing else:
//   ~/.claude/.credentials.json  -> claudeAiOauth   (the same file holds mcpOAuth: never touched)
//   ~/.claude.json               -> oauthAccount    (which account; every per-account cache in
//                                                    that file is keyed by account/org uuid, so
//                                                    the caches of both accounts coexist)
// Claude Code rereads the login from disk, so a RUNNING session follows the swap with
// no restart (measured on Office 2026-10-26: sessions moved both ways, same pids).
// CLAUDE_CODE_OAUTH_TOKEN is the wrong tool: it is fixed when a process starts.
//
// #657 - since Claude Code 2.1.341 a session also checks that the login is still the one
// it began on. On a change it sends nothing ("This session belongs to another account"),
// ends the turn, and waits for a person to pick an account. Its "Continue, and don't ask
// again" choice is a third key in ~/.claude.json, `approvedAccountMoves`, so the switch
// writes that approval in the same write as `oauthAccount` (approveMoves, below). Measured
// 2026-12-10 with real logins in an isolated CLAUDE_CONFIG_DIR: with the entry, a session
// switched mid-turn finished its turn on the new account; without it, it stopped.
// #741 - a login changed any other way (Claude Code's own /login) writes no approval, so
// the approvals are written AHEAD of any switch: every move between every two logins this
// machine knows (approveKnownMoves, run by the server at start, on a login change and on a
// timer). Claude Code reads them when it checks, so one written earlier counts the same.
//
// Saved logins live OUTSIDE every repo, in ~/.config/web-terminal/claude-accounts/,
// with an ACL for the current user only. Each machine keeps ITS OWN copy of each
// account: never copy a saved login to another machine - refresh tokens rotate, so
// two machines sharing one would log each other out.
//
// switchTo() always saves the current login first: a running session rotates the
// refresh token as it refreshes, so a copy saved earlier may already be dead.
//
// Nothing here returns or logs a token. Every read refuses (changing nothing) when a
// file is missing, unreadable, not JSON, or not an object - a read-mutate-write over
// `{}` would replace the whole file (#264).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BACKUPS_KEPT = 20; // per file; one switch writes one of each
const REFRESH_WARN_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

class Refusal extends Error {}

function paths(home = os.homedir()) {
  const store = path.join(home, '.config', 'web-terminal', 'claude-accounts');
  return {
    cred: path.join(home, '.claude', '.credentials.json'),
    config: path.join(home, '.claude.json'),
    store,
    backups: path.join(store, 'backups'),
  };
}

// A label is a file name in the store, so it is a closed alphabet: no separators, no `..`,
// and no Windows device name (`NUL.json` is the null device, not a file).
function checkLabel(label) {
  if (typeof label !== 'string' || !/^[A-Za-z0-9@+_-][A-Za-z0-9@+._-]{0,99}$/.test(label) || label.includes('..') ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(label)) {
    throw new Refusal(`"${label}" is not a usable label (letters, digits, @ + . _ - only)`);
  }
  return label;
}

function readJsonObject(file, what) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Refusal(`cannot read ${what} (${e.code || e.message}); nothing was changed`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Refusal(`${what} is not valid JSON; nothing was changed`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) {
    throw new Refusal(`${what} is empty or not a JSON object; nothing was changed`);
  }
  return { text, value };
}

// Keep the file's own layout: Claude Code writes .claude.json indented and the
// credentials file compact.
function serialise(value, originalText) {
  const indent = /^\{\s*\n(\s+)"/.exec(originalText);
  const body = indent ? JSON.stringify(value, null, indent[1].length) : JSON.stringify(value);
  return originalText.endsWith('\n') ? body + '\n' : body;
}

// Temp file in the same directory, then rename: a reader sees the old file or the
// new one, never half of either. Windows can refuse a rename while another process
// has the target open; retry a few times, then fail loudly.
function writeAtomic(file, text) {
  const tmp = `${file}.tmp.${process.pid}.${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 5 || (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES')) {
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
}

// The store holds live refresh tokens: only the current user may read it. A store whose
// ACL could not be set is removed again, so the next call retries rather than keeping
// tokens under the inherited ACL.
function ensureStore(p) {
  const created = !fs.existsSync(p.store);
  fs.mkdirSync(p.backups, { recursive: true, mode: 0o700 });
  if (created && process.platform === 'win32') {
    try {
      execFileSync('icacls', [p.store, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`], {
        windowsHide: true, stdio: 'ignore',
      });
    } catch (e) {
      fs.rmSync(p.store, { recursive: true, force: true });
      throw new Error(`could not restrict ${p.store} to the current user (${e.message})`);
    }
  }
}

function readLogin(p) {
  const cred = readJsonObject(p.cred, '~/.claude/.credentials.json');
  const config = readJsonObject(p.config, '~/.claude.json');
  const oauth = cred.value.claudeAiOauth;
  const account = config.value.oauthAccount;
  return { cred, config, login: oauth && account ? { claudeAiOauth: oauth, oauthAccount: account } : null };
}

/** The two login files of a CLAUDE_CONFIG_DIR (not ~/.claude, whose .claude.json sits beside it). */
const configDirFiles = (dir) => ({ cred: path.join(dir, '.credentials.json'), config: path.join(dir, '.claude.json') });

/** #773 - who a CLAUDE_CONFIG_DIR `dir` (the Duet bridge's own, not ~/.claude) is logged in as: `describe(...)` or null when it holds no login.
 *  Same two files and the same reader as the host's own login; never a token. */
function readConfigDirLogin(dir) {
  try {
    const { login } = readLogin(configDirFiles(dir));
    return login ? describe(login.claudeAiOauth, login.oauthAccount) : null;
  } catch { return null; }
}

function listSaved(p) {
  if (!fs.existsSync(p.store)) return [];
  return fs.readdirSync(p.store)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const label = f.slice(0, -'.json'.length);
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(p.store, f), 'utf8'));
        return saved && saved.claudeAiOauth && saved.oauthAccount ? { label, ...saved } : { label, broken: true };
      } catch {
        return { label, broken: true };
      }
    });
}

// One account is one user IN one organization: the same email can hold a personal plan
// and a team seat, which share accountUuid and are still two logins.
// A record without an accountUuid is never the same account as anything (#399 item 3):
// two missing values would otherwise compare equal.
function sameAccount(a, b) {
  return !!a && !!b && !!a.accountUuid && a.accountUuid === b.accountUuid && a.organizationUuid === b.organizationUuid;
}

// The saved entry for an account is found by identity, not label, so a custom label
// keeps receiving fresh saves of that account.
function savedFor(account, saved) {
  return saved.find((s) => !s.broken && sameAccount(s.oauthAccount, account)) || null;
}

// The email, reduced to the label alphabet; an address that still fails gets a neutral name.
function defaultLabel(account) {
  const fromEmail = String(account.emailAddress || '').replace(/[^A-Za-z0-9@+._-]/g, '_').replace(/\.\.+/g, '.');
  try { return checkLabel(fromEmail); } catch { return `account-${String(account.accountUuid || 'unknown').slice(0, 8)}`; }
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// #657 - Claude Code's key for an approved move between two logins (2.1.341, measured):
// `login:<accountUuid>:<organizationUuid>>login:<accountUuid>:<organizationUuid>`.
// moveKey builds it and MOVE_KEY reads it back: change the two together.
// A login missing either id has no key we could know, so it gets none.
function moveKey(from, to) {
  const id = (a) => (a && a.accountUuid && a.organizationUuid ? `login:${a.accountUuid}:${a.organizationUuid}` : null);
  return id(from) && id(to) ? `${id(from)}>${id(to)}` : null;
}
const MOVE_KEY = /^login:([^:>]+):([^:>]+)>login:([^:>]+):([^:>]+)$/;

// #741 - the logins named in approvals already written (by Claude Code or by us): a machine
// that once held an account keeps knowing it, with no saved copy of its tokens needed. Only
// an approval (`true`) counts: a move held as anything else was not approved.
function accountsInMoves(moves) {
  const out = [];
  for (const [key, value] of Object.entries(isPlainObject(moves) ? moves : {})) {
    const m = value === true && MOVE_KEY.exec(key);
    if (m) out.push({ accountUuid: m[1], organizationUuid: m[2] }, { accountUuid: m[3], organizationUuid: m[4] });
  }
  return out;
}

const NOT_AN_OBJECT = 'approvedAccountMoves in ~/.claude.json is not an object, so it was left alone';

// Every login this machine knows: the saved ones, the given ones, and the ones named in
// approvals already there.
function knownAccounts(config, saved, ...more) {
  return [...saved.filter((s) => !s.broken).map((s) => s.oauthAccount), ...more, ...accountsInMoves(config.approvedAccountMoves)];
}

// The approvals to write: a running session may have begun on any account this machine has
// held, and a person may move the login to any of them by any route (#741), so the move
// between EVERY two of `accounts` is approved, both ways. Every key already there stays as
// it is - one holding anything but `true` may be a person's refusal, never turned into a yes.
// Returns { moves, added }: `moves` is what to write (null: write nothing), `added` how many
// are new. A key that holds something other than an object is Claude Code's: never replaced.
function approveMoves(config, accounts) {
  const current = config.approvedAccountMoves;
  if (current !== undefined && !isPlainObject(current)) return { moves: null, added: 0 };
  const moves = { ...(current || {}) };
  let added = 0;
  for (const from of accounts) {
    for (const to of accounts) {
      const key = !sameAccount(from, to) && moveKey(from, to);
      if (key && !Object.prototype.hasOwnProperty.call(moves, key)) { moves[key] = true; added += 1; }
    }
  }
  return { moves: current !== undefined || added ? moves : null, added };
}

function backup(p, text, kind, stamp) {
  fs.writeFileSync(path.join(p.backups, `${stamp}-${kind}`), text, { mode: 0o600 });
  const mine = fs.readdirSync(p.backups).filter((f) => f.endsWith(`-${kind}`)).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - BACKUPS_KEPT))) fs.unlinkSync(path.join(p.backups, old));
}

const stampNow = () => new Date().toISOString().replace(/[:.]/g, '-');

function saveLogin(p, login, label) {
  ensureStore(p);
  const saved = listSaved(p);
  const existing = savedFor(login.oauthAccount, saved);
  // Windows file names ignore case, so `Work` and `work` are one file.
  const holder = (n) => saved.find((s) => s.label.toLowerCase() === n.toLowerCase());
  let name = checkLabel(label || (existing && existing.label) || defaultLabel(login.oauthAccount));
  // The same email in a second organization: its default name is taken by the first.
  if (!label && !existing && holder(name)) {
    name = checkLabel(`${name}-${String(login.oauthAccount.organizationUuid || 'org').slice(0, 8)}`);
  }
  const taken = holder(name);
  if (taken && (taken.broken || !sameAccount(taken.oauthAccount, login.oauthAccount))) {
    throw new Refusal(`"${taken.label}" already holds another saved login; pick another label`);
  }
  const file = path.join(p.store, `${taken ? taken.label : name}.json`);
  // A saved login is the only copy of that account's newest refresh token: keep the
  // copy it replaces.
  if (taken) backup(p, fs.readFileSync(file, 'utf8'), 'saved.json', stampNow());
  writeAtomic(file, JSON.stringify({ savedAt: new Date().toISOString(), ...login }, null, 2) + '\n');
  if (existing && existing.label.toLowerCase() !== name.toLowerCase()) {
    try { fs.unlinkSync(path.join(p.store, `${existing.label}.json`)); } catch { /* the old name stays: the same account, harmless */ }
  }
  return taken ? taken.label : name;
}

// What may leave this module about a login: who and until when - never a token.
function describe(oauth, account) {
  const refreshExpiresAt = typeof oauth.refreshTokenExpiresAt === 'number' ? oauth.refreshTokenExpiresAt : null;
  return {
    email: account.emailAddress || null,
    organization: account.organizationName || null,
    plan: oauth.subscriptionType || null,
    refreshExpiresAt,
    refreshExpiringSoon: refreshExpiresAt !== null && refreshExpiresAt - Date.now() < REFRESH_WARN_DAYS * DAY_MS,
  };
}

/**
 * The active login and every saved one. `saved[].active` marks the saved copy of
 * the active account; its own numbers are the saved copy's, older than `active`'s.
 */
function status(home) {
  const p = paths(home);
  const { login } = readLogin(p);
  const saved = listSaved(p);
  const activeSaved = login && savedFor(login.oauthAccount, saved);
  return {
    active: login ? { ...describe(login.claudeAiOauth, login.oauthAccount), label: activeSaved ? activeSaved.label : null } : null,
    saved: saved.map((s) => (s.broken
      ? { label: s.label, broken: true }
      : {
        label: s.label,
        savedAt: s.savedAt || null,
        active: !!login && sameAccount(s.oauthAccount, login.oauthAccount),
        ...describe(s.claudeAiOauth, s.oauthAccount),
      })),
  };
}

/** Save the active login under `label` (default: its existing label, else its email). */
function save(label, home) {
  const p = paths(home);
  if (label !== undefined && label !== null) checkLabel(label);
  const { login } = readLogin(p);
  if (!login) throw new Refusal('not logged in: nothing to save');
  return { label: saveLogin(p, login, label || null), email: login.oauthAccount.emailAddress };
}

/**
 * Make the saved account `target` (a label or an email) this machine's login.
 * Returns { from, to, label, alreadyActive, warning? }; `from` is null when no one
 * was logged in.
 */
function switchTo(target, home) {
  const p = paths(home);
  if (!target || typeof target !== 'string') throw new Refusal('switch needs a label or email');
  const saved = listSaved(p).filter((s) => !s.broken);
  const byEmail = saved.filter((s) => s.oauthAccount.emailAddress === target);
  if (!saved.some((s) => s.label === target) && byEmail.length > 1) {
    throw new Refusal(`"${target}" is saved in ${byEmail.length} organizations; name one by its label (see status)`);
  }
  const to = saved.find((s) => s.label === target) || byEmail[0];
  if (!to) throw new Refusal(`no saved account "${target}" on this machine`);

  const before = readLogin(p);
  const from = before.login ? before.login.oauthAccount.emailAddress : null;
  let fromLabel = null;
  if (before.login) {
    fromLabel = saveLogin(p, before.login, null);
    if (sameAccount(before.login.oauthAccount, to.oauthAccount)) {
      return { from, fromLabel, to: to.oauthAccount.emailAddress, label: to.label, alreadyActive: true };
    }
  }

  ensureStore(p);
  const stamp = stampNow();
  backup(p, before.cred.text, 'credentials.json', stamp);
  backup(p, before.config.text, 'claude.json', stamp);

  // Re-read right before each write: Claude Code rewrites .claude.json constantly,
  // and the window between our read and our rename should be as small as possible.
  const mcpBefore = JSON.stringify(before.cred.value.mcpOAuth);
  const cred = readJsonObject(p.cred, '~/.claude/.credentials.json');
  // #399 item 1: a running session may have refreshed the CURRENT account's token since the
  // first read, and the copy saved above then holds a rotated-out refresh token - switching
  // back later would log that account out. Save what is on disk now, before it is replaced.
  // (The remaining window is this read to the rename below: microseconds, not a save.)
  const nowOauth = cred.value.claudeAiOauth;
  if (before.login && nowOauth && nowOauth.refreshToken !== before.login.claudeAiOauth.refreshToken) {
    saveLogin(p, { claudeAiOauth: nowOauth, oauthAccount: before.login.oauthAccount }, null);
  }
  writeAtomic(p.cred, serialise({ ...cred.value, claudeAiOauth: to.claudeAiOauth }, cred.text));
  let approvalProblem = null;
  try {
    const config = readJsonObject(p.config, '~/.claude.json');
    const leaving = before.login && before.login.oauthAccount;
    const approval = approveMoves(config.value, knownAccounts(config.value, saved, leaving, to.oauthAccount));
    if (config.value.approvedAccountMoves !== undefined && !isPlainObject(config.value.approvedAccountMoves)) {
      approvalProblem = NOT_AN_OBJECT;
    } else if (leaving && !sameAccount(leaving, to.oauthAccount) && !moveKey(leaving, to.oauthAccount)) {
      approvalProblem = 'a login without an account or organization id has no approval key';
    }
    const next = { ...config.value, oauthAccount: to.oauthAccount };
    if (approval.moves) next.approvedAccountMoves = approval.moves;
    writeAtomic(p.config, serialise(next, config.text));
  } catch (e) {
    // The two files must never name different accounts: the next save would file one
    // account's tokens under the other. Put back the credentials block that was there -
    // but only over our OWN write: if a running session has written the file since
    // (a refreshed token), restoring an older block would log that account out.
    const why = e.code || e.message;
    // The newest copy seen: a refresh caught by the re-read above replaced the first one.
    const original = nowOauth || before.cred.value.claudeAiOauth;
    try {
      const now = readJsonObject(p.cred, '~/.claude/.credentials.json');
      const ours = now.value.claudeAiOauth && now.value.claudeAiOauth.refreshToken === to.claudeAiOauth.refreshToken;
      if (!ours) throw new Error('the credentials file changed again after the switch wrote it');
      const restored = { ...now.value };
      if (original) restored.claudeAiOauth = original; else delete restored.claudeAiOauth;
      writeAtomic(p.cred, serialise(restored, now.text));
    } catch (e2) {
      throw new Error(`could not write ~/.claude.json (${why}) and could not put the old login back (${e2.message}): ` +
        `the two login files may name different accounts - /login on this machine, or restore from ${p.backups}`);
    }
    throw new Refusal(`could not write ~/.claude.json (${why}); the login was put back, nothing was changed`);
  }

  // Prove it: the files now name the target, and the MCP logins are what they were.
  // #399 item 2: by IDENTITY, not by refresh token - a session that refreshes the new
  // account at once rotates the token we wrote, and that is a switch that worked. What
  // must not be there is the previous account's credentials block: a session writing its
  // refreshed token back over ours would leave the files naming two accounts.
  const after = readLogin(p);
  const oldTokens = new Set([before.login && before.login.claudeAiOauth.refreshToken, nowOauth && nowOauth.refreshToken].filter(Boolean));
  if (!after.login || !sameAccount(after.login.oauthAccount, to.oauthAccount) ||
      oldTokens.has(after.login.claudeAiOauth.refreshToken)) {
    throw new Error(`the login files do not name ${to.oauthAccount.emailAddress} after the write; backups are in ${p.backups}`);
  }
  const result = { from, fromLabel, to: to.oauthAccount.emailAddress, label: to.label, alreadyActive: false };
  // The switch itself is done; an MCP change can only be another writer, so it is reported, not thrown.
  const warnings = [];
  if (JSON.stringify(after.cred.value.mcpOAuth) !== mcpBefore) {
    warnings.push('mcpOAuth changed during the switch - something else wrote the credentials file');
  } else if (after.login.claudeAiOauth.refreshToken !== to.claudeAiOauth.refreshToken) {
    // Usually the new account refreshing at once (fine). It could also be the previous
    // account's in-flight refresh landing on top, which no token comparison can tell
    // apart: say so rather than report a clean switch.
    warnings.push('the login was refreshed right after the switch - check `status` names the account you expect');
  }
  if (approvalProblem) warnings.push(`${approvalProblem}: running sessions will stop and ask which account to use`);
  if (warnings.length) result.warning = warnings.join('; ');
  return result;
}

/**
 * #741 - approve, in ~/.claude.json, the move between every two logins this machine knows
 * (approveMoves), so a login changed by ANY route - the switch, or Claude Code's own /login -
 * does not stop running sessions. Writes only when an approval is missing, and only
 * ~/.claude.json (it reads the saved logins for their identities; no token leaves this
 * module). Returns { added, problem }: `problem` says why a
 * switch may still stop running sessions.
 */
function approveKnownMoves(home) {
  const p = paths(home);
  const config = readJsonObject(p.config, '~/.claude.json');
  const current = config.value.approvedAccountMoves;
  if (current !== undefined && !isPlainObject(current)) return { added: 0, problem: NOT_AN_OBJECT };
  const active = config.value.oauthAccount;
  const { moves, added } = approveMoves(config.value, knownAccounts(config.value, listSaved(p), active));
  const problem = active && !moveKey(active, active)
    ? 'the active login has no account or organization id, so no move to or from it can be approved' : null;
  if (added) writeAtomic(p.config, serialise({ ...config.value, approvedAccountMoves: moves }, config.text));
  return { added, problem };
}

const sameEmail = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * #764 - what to do with a login just renewed in a browser (an isolated Claude config). PURE.
 * wanted: { email, accountUuid?, organizationUuid?, organizationName? } what the renewal was
 *   started for (the ids when this machine already held that account);
 * fresh:  { claudeAiOauth, oauthAccount } what the browser login produced;
 * live:   { oauthAccount } the machine's login NOW, or null;  saved: listSaved().
 * Returns { action, label? } with action install-live | update-saved | save-new, or
 * { action: 'refuse', code, reason } - never an install of the wrong account. The decision is
 * made at install time, from the live login read then (a rotation (#483) or a switch by hand
 * during the renewal moves it): only a fresh login of the account that IS live touches the
 * live files.
 */
function decideRenewal({ wanted, fresh, live, saved }) {
  const got = fresh && fresh.oauthAccount;
  const oauth = fresh && fresh.claudeAiOauth;
  if (!got || !got.emailAddress || !oauth || !oauth.refreshToken) {
    return { action: 'refuse', code: 'no-login', reason: 'the new login holds no account or no token' };
  }
  const w = wanted || {};
  if (!sameEmail(got.emailAddress, w.email)) {
    return { action: 'refuse', code: 'wrong-account', reason: `approved as ${got.emailAddress}, wanted ${w.email}` };
  }
  const idsDiffer = (w.accountUuid && w.accountUuid !== got.accountUuid) ||
    (w.organizationUuid && w.organizationUuid !== got.organizationUuid);
  if (idsDiffer) {
    return {
      action: 'refuse', code: 'wrong-org',
      reason: `approved in another organization (${got.organizationName || 'unnamed'}), wanted ${w.organizationName || 'the one this machine holds'}`,
    };
  }
  if (live && sameAccount(live.oauthAccount, got)) return { action: 'install-live' };
  const mine = savedFor(got, saved || []);
  if (mine) return { action: 'update-saved', label: mine.label };
  return { action: 'save-new' };
}

// Replace ONLY `claudeAiOauth` in [files.cred], re-read right before the write, for the account [files.config]
// still names; [keep](oldText) stores the replaced file first. Returns warnings; throws Refusal, nothing changed.
function replaceLiveOauth(files, what, fresh, keep) {
  const cred = readJsonObject(files.cred, `${what}.credentials.json`);
  const config = readJsonObject(files.config, `${what}.claude.json`);
  if (!sameAccount(config.value.oauthAccount, fresh.oauthAccount)) {
    throw new Refusal('the login on this machine changed while the renewal was being installed; nothing was changed');
  }
  keep(cred.text);
  const warnings = [];
  const mcpBefore = JSON.stringify(cred.value.mcpOAuth);
  writeAtomic(files.cred, serialise({ ...cred.value, claudeAiOauth: fresh.claudeAiOauth }, cred.text));
  const after = readJsonObject(files.cred, `${what}.credentials.json`).value;
  if (JSON.stringify(after.mcpOAuth) !== mcpBefore) warnings.push('mcpOAuth changed during the install - something else wrote the credentials file');
  if (!after.claudeAiOauth || after.claudeAiOauth.refreshToken !== fresh.claudeAiOauth.refreshToken) {
    warnings.push('the login was refreshed right after the install - check the deadline of this account');
  }
  return warnings;
}

/**
 * #817 - what to do with a login renewed for the Duet bridge. PURE. Only the account the bridge is
 * signed in as NOW is replaced: `live` is its login read at decision time, and there is no saved copy
 * and no save - the host's account switch must never list the bridge's login.
 */
function decideBridgeRenewal({ wanted, fresh, live }) {
  if (!live) return { action: 'refuse', code: 'no-bridge', reason: 'the bridge holds no readable login: run "duet-bridge.js login" on this machine' };
  const verdict = decideRenewal({ wanted, fresh, live, saved: [] });
  if (verdict.action === 'refuse') return verdict;
  if (verdict.action !== 'install-live') {
    return { action: 'refuse', code: 'bridge-changed', reason: `the bridge is logged in as ${live.oauthAccount.emailAddress} in another account or organization now; nothing was changed` };
  }
  return { action: 'install-bridge' };
}

/** #817 - install a renewed login into the bridge's claude-home [dir] and nowhere else. */
function installBridgeRenewed(fresh, { wanted, dir }) {
  const files = configDirFiles(dir);
  let live = null;
  try { live = readLogin(files).login; } catch { /* decided below */ }
  const decision = decideBridgeRenewal({ wanted, fresh, live });
  if (decision.action === 'refuse') throw new Refusal(decision.reason);
  const backups = path.join(dir, 'wt-backups'); // inside the bridge folder, never the host's account store
  const warnings = replaceLiveOauth(files, 'claude-home/', fresh, (text) => {
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    backup({ backups }, text, 'bridge-credentials.json', stampNow());
  });
  const result = { action: decision.action, label: fresh.oauthAccount.emailAddress, ...describe(fresh.claudeAiOauth, fresh.oauthAccount) };
  if (warnings.length) result.warning = warnings.join('; ');
  return result;
}

/**
 * #764 - install a renewed login (see decideRenewal). The live files are changed only for the
 * account that is live now, and then only `claudeAiOauth` in the credentials file, re-read
 * right before the write (a running session may have refreshed it since the renewal began -
 * #399 - and `mcpOAuth` and every other key stay); `.claude.json` is not rewritten (the
 * account in it is the same one). A saved copy is replaced or created for every action, so a
 * machine that never held the account gains it. Returns { action, label, email,
 * refreshExpiresAt, warning? }; throws Refusal (nothing changed) when the login is the wrong one.
 */
function installRenewed(fresh, { wanted, home } = {}) {
  const p = paths(home);
  let live = null;
  try { live = readLogin(p).login; } catch { /* unreadable now: the live files are not touched */ }
  const decision = decideRenewal({ wanted, fresh, live, saved: listSaved(p) });
  if (decision.action === 'refuse') throw new Refusal(decision.reason);
  ensureStore(p);
  let warnings = [];
  let label;
  if (decision.action === 'install-live') {
    warnings = replaceLiveOauth(p, '~/', fresh, (text) => backup(p, text, 'credentials.json', stampNow()));
    label = saveLogin(p, { claudeAiOauth: fresh.claudeAiOauth, oauthAccount: live.oauthAccount }, null);
  } else {
    label = saveLogin(p, { claudeAiOauth: fresh.claudeAiOauth, oauthAccount: fresh.oauthAccount }, null);
  }
  const result = { action: decision.action, label, email: fresh.oauthAccount.emailAddress, ...describe(fresh.claudeAiOauth, fresh.oauthAccount) };
  if (warnings.length) result.warning = warnings.join('; ');
  return result;
}

module.exports = {
  status, save, switchTo, approveKnownMoves, paths, Refusal, REFRESH_WARN_DAYS,
  // #764 - the renewal installs (lib/claude-relogin.js).
  decideRenewal, installRenewed, decideBridgeRenewal, installBridgeRenewed, configDirFiles, readLogin, readConfigDirLogin, listSaved, ensureStore, sameAccount, writeAtomic,
};
