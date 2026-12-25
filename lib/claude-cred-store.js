'use strict';
// Where the text of a Claude Code login's credentials is kept (#885): the file
// ~/.claude/.credentials.json on Windows and Linux, the login keychain on macOS.
// lib/claude-account.js owns every rule about the login; this only reads and writes its text.
//
// read() answers null when there is PROVEN to be no login item or file, else a handle
// { text, what, blocked(next), write(next) } bound to the place the text came from, so a
// write and a rollback go back where the read was. A read that could not tell throws.
//
// macOS, measured on 27.2 with Claude Code 2.1.358 (2026-12-24):
//  - the item is a generic password, service "Claude Code-credentials", account = the user
//    name. A CLAUDE_CONFIG_DIR other than ~/.claude has its own suffixed item: never used here;
//  - Claude Code reads the item first, and the file only when there is no item;
//  - `security -i` (the command on stdin) cuts a line at 4096 bytes AND STORES THE CUT VALUE;
//    the `-w` password prompt keeps 128 bytes; an update through the Security framework from
//    another program moves the item's partition list off `apple-tool:`, after which `security`
//    (Claude Code's reader) asks for permission.
// So a login too large for one line is NOT written, unless this machine's config.json says
// `"claudeLoginOnCommandLine": true` (#960): `ps` then shows the token to every user of the Mac
// while `security` runs. Measured on 27.2: an argument of 40 KB is stored whole, and a later
// stdin write still works. The setting is the owner's to turn on, never a default.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SERVICE = 'Claude Code-credentials';
const NOT_FOUND = 44;
const TIMEOUT_MS = 5000;
const MAX_LINE = 4032; // of the 4096 bytes `security -i` reads
const FAILED_FOR_MS = 60 * 1000;
const FAILED_AT_MOST_MS = 30 * 60 * 1000;
const FILE_PATH = '~/.claude/.credentials.json';
// The words a person reads in the app: what it is, not where it lives.
const FILE_WHAT = 'the Claude login file';
const ITEM_WHAT = 'the Claude login in the keychain';

// Stable words: an automatic switch announces each distinct failure once.
const TOO_LARGE = 'this Mac\'s login is too large to write safely: macOS takes about 2 KB of it on stdin (a login with several ' +
  'MCP server sign-ins is larger), and this Mac does not allow it on a command line. Nothing was changed; use /login here to change account';
const CONFIG_FILE = () => process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.json');

/** #960 - does this machine accept a login on a command line? Read at each switch; anything but a readable `true` is no. */
function commandLineAllowed() {
  return parsed(readOr(CONFIG_FILE(), ''))?.claudeLoginOnCommandLine === true;
}
const readOr = (file, otherwise) => { try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return otherwise; } };

class Refusal extends Error {}

// A refusal for a file that could not be read; the system's code comes last, in passing.
const unreadable = (what, e) => new Refusal(e.code === 'ENOENT'
  ? `this machine has no ${what.replace(/^the /, '')}: run /login in a Claude session on it; nothing was changed`
  : `${what} could not be read; nothing was changed (${e.code || e.message})`);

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

const handle = (text, what, blocked, put) => ({
  text,
  what,
  blocked,
  write(next) {
    const why = blocked(next);
    if (why) throw new Refusal(why);
    put(next);
  },
});

const fileHandle = (file, text, what) => handle(text, what, () => null, (next) => writeAtomic(file, next));

function fileStore(file, what = FILE_WHAT) {
  return {
    read() {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (e) {
        throw unreadable(what, e);
      }
      return fileHandle(file, text, what);
    },
  };
}

function runSecurity(args, input) {
  const r = cp.spawnSync('/usr/bin/security', args, { input, encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
  // stderr is dropped on purpose: `security` quotes a line it rejects, token and all.
  return { status: r.status, stdout: r.stdout, error: r.error ? r.error.code : null };
}

function parsed(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
const tokenOf = (text) => parsed(text)?.claudeAiOauth?.refreshToken;
const holdsNoLogin = (text) => { const v = parsed(text); return !!v && !v.claudeAiOauth; };

const failures = new WeakMap(); // the runner -> its last failed read

/** The login keychain, with the credentials file as Claude Code's own fallback. */
function keychainStore({ file, user, run, polled, now, commandLine }) {
  const item = ['-a', user, '-s', SERVICE];

  function readItem() {
    const r = run(['find-generic-password', ...item, '-w']);
    if (r.status === NOT_FOUND) return null;
    if (r.status !== 0) {
      const timedOut = r.error === 'ETIMEDOUT';
      const why = timedOut ? 'no answer in time' : `security ${r.error || `exit ${r.status}`}`;
      throw Object.assign(new Refusal(`could not read the Mac's login keychain (${why}); is it unlocked? nothing was changed`), { timedOut });
    }
    const text = String(r.stdout || '').replace(/\n$/, '');
    // `-w` prints a value holding non-ASCII bytes as hex.
    if (!parsed(text) && /^(?:[0-9a-f]{2})+$/i.test(text)) {
      const decoded = Buffer.from(text, 'hex').toString('utf8');
      if (parsed(decoded)) return decoded;
    }
    return text;
  }
  const tryReadItem = () => { try { return readItem(); } catch { return undefined; } };

  function readFile() {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw unreadable(FILE_WHAT, e);
    }
  }

  const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
  const lineFor = (text) => `add-generic-password -U -a "${user}" -s "${SERVICE}" -X "${hex(text)}"\n`;
  const fits = (text) => Buffer.byteLength(lineFor(text)) <= MAX_LINE;
  // Asked once per store, so per switch: a setting changed meanwhile must not refuse the put-back.
  let answer;
  const allowed = () => (answer ??= commandLine());
  // stdin whenever it fits, also where the command line is allowed; blocked() is the gate.
  const send = (text) => (fits(text) ? run(['-i'], lineFor(text)) : run(['add-generic-password', '-U', ...item, '-X', hex(text)]));

  // Why [next] must not replace [prev]; [other] is the credentials file, or null. Both texts
  // must be writable: a write that cannot be undone is not started.
  function blocked(prev, next, other) {
    if (/["\\\r\n]/.test(user)) return 'this macOS user name cannot be given to `security`; nothing was changed';
    if (other !== null && !holdsNoLogin(other)) {
      return `this Mac also has a login file beside its keychain login (Claude Code uses the keychain): delete ${FILE_PATH} and try again; nothing was changed`;
    }
    return (fits(prev) && fits(next)) || allowed() ? null : TOO_LARGE;
  }

  // Read back and compare: a cut or damaged value must never stay. The old text goes back only
  // over a value SEEN to be damaged - never over one that could not be read, which may be a
  // session's refreshed token (#399), and never over a removed item (a logout).
  function writeItem(prev, next) {
    send(next);
    let back = tryReadItem();
    if (back === undefined) back = tryReadItem();
    if (back === next) return;
    if (back === undefined) {
      throw new Error('the new login was sent to the keychain, which now cannot be read to check it: run /login on this Mac before ' +
        'saving or switching (the saved accounts and their backups are kept)');
    }
    if (back === null) throw new Refusal('the login was removed from the keychain while it was being written (a logout?); nothing more was written');
    if (parsed(back)) {
      if (back === prev || tokenOf(back) === tokenOf(prev)) throw new Refusal('the keychain did not take the new login; nothing was changed');
      return; // a whole login that is neither: a session wrote after us; the caller's proof judges it
    }
    send(prev);
    if (tryReadItem() === prev) throw new Refusal('the keychain write did not come back whole; the old login was put back, nothing was changed');
    throw new Error('the keychain login could not be written whole or put back: run /login on this Mac');
  }

  return {
    read() {
      const failed = polled && failures.get(run);
      if (failed && now() - failed.at < failed.wait) throw new Refusal(failed.message);
      let text;
      try {
        text = readItem();
        failures.delete(run);
      } catch (e) {
        // A prompt nobody answers blocks this process for the whole time limit: the polled
        // status asks less and less often (1, 5, 25, 30 minutes).
        const last = e.timedOut && failures.get(run);
        const wait = !last ? FAILED_FOR_MS : polled ? Math.min(last.wait * 5, FAILED_AT_MOST_MS) : last.wait;
        failures.set(run, { at: now(), wait, message: e.message });
        throw e;
      }
      const other = readFile();
      if (text === null) return other === null ? null : fileHandle(file, other, FILE_WHAT);
      if (other !== null && tokenOf(other) !== undefined && tokenOf(other) !== tokenOf(text)) {
        throw new Refusal(`this Mac holds two different Claude logins, in the keychain and in a file (Claude Code uses the keychain): delete ${FILE_PATH} and try again; nothing was changed`);
      }
      return handle(text, ITEM_WHAT, (next) => blocked(text, next, other), (next) => writeItem(text, next));
    },
  };
}

/**
 * The store for the login of the home directory [home]. The keychain is used only on macOS and
 * only for the account's OWN home (from the password database, not $HOME), so a redirected home
 * (a test, the rig) stays in files; under WT_TEST the real `security` is never run at all.
 * [env] is a test's: { platform, userHome, user, run, polled, now, commandLine }.
 */
function credentialsStore(home, file, env = {}) {
  if ((env.platform || process.platform) !== 'darwin') return fileStore(file);
  const run = env.run || (process.env.WT_TEST ? null : runSecurity);
  if (!run || path.resolve(home) !== path.resolve(env.userHome || os.userInfo().homedir)) return fileStore(file);
  // os.userInfo(), never $USER: the server's environment has none under launchd.
  return keychainStore({ file, user: env.user || os.userInfo().username, run, polled: !!env.polled, now: env.now || Date.now, commandLine: env.commandLine || commandLineAllowed });
}

module.exports = { credentialsStore, commandLineAllowed, fileStore, writeAtomic, unreadable, Refusal, MAX_LINE };
