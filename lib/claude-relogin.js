'use strict';
// #764 - renew this machine's Claude logins from a browser approval, without typing a password.
//
// Every Claude login has a FIXED deadline about 30 days out; using it does not extend it. A
// renewal is `claude auth login --claudeai --email <e>` approved ONCE in a browser (claude.ai
// blocks a scripted Authorize click, so that one click per machine and account stays with the
// owner). Everything else is this module's job, per machine:
//
//   start     run the login in an ISOLATED CLAUDE_CONFIG_DIR inside the ACL'd account store, with
//             BROWSER = Git bash and BASH_ENV = cap.sh, which writes the authorize URL to a file.
//             The URL on the login's stdout is the manual-code flow and is useless: only the
//             captured one returns to http://localhost:<PORT>/callback, a port the login itself
//             listens on. The port is read OUT of that URL.
//   deliver   GET that callback on this machine's loopback (a relay on the owner's PC forwards
//             the browser's redirect here for a machine other than the PC's own).
//   advance   when the isolated login is complete: refuse a wrong account, test the new login
//             with one real request, install it (lib/claude-account.js installRenewed - the
//             live-vs-saved decision is made THERE, at install time), approve the account moves.
//
// State lives in `<store>/relogin-<slug>/state.json` (no tokens; the authorize URL only while
// waiting) so a hot reload loses nothing: `sweep` (every 10 s, and at server start) resumes it.
// A process is killed only by the pid recorded at spawn, while its creation time still matches
// and its command line still reads `auth login` + the email - never by name.
//
// HOT-RELOAD ONLY: loaded by server.js, never by pty-worker.js.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFile, spawn: nodeSpawn } = require('child_process');
const claudeAccount = require('./claude-account');
const modelCli = require('./model-cli');
const leaseCleanup = require('./lease-cleanup');
const { isTransientApiError } = require('./api-error');

const { Refusal } = claudeAccount;
class BadInput extends Error {}

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY_MS = 24 * HOUR;
const CEILING_MS = 8 * HOUR;          // a login not approved by then is killed (edge 6)
const START_WAIT_MS = 90 * 1000;      // claude must show the login URL within this
const CREDS_GRACE_MS = 20 * 1000;     // complete files with the process still alive: stop it after this
const DELIVER_WAIT_MS = 5 * MIN;      // after the callback, the login must finish within this
const TEST_RETRIES = 3;               // a transient failure of the test request is retried 3 times...
const TEST_RETRY_GAP_MS = 60 * 1000;  // ...a minute apart
const STATE_KEEP_MS = 7 * DAY_MS;     // a finished state is removed after this
const TEST_PROMPT = 'Reply with the single word OK';
const TEST_TIMEOUT_MS = 100 * 1000;

const ACTIVE = new Set(['starting', 'waiting', 'delivered', 'verifying']);
// installed | wrong-account | failed | expired | refused | cancelled end a renewal.
const isActive = (st) => !!st && ACTIVE.has(st.phase);

// ---------------------------------------------------------------- pure rules

const sameEmail = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// #817 - a login is (machine, TARGET, email): the Duet bridge usually holds the same email as the host.
function checkTarget(target) {
  if (target === undefined || target === null || target === 'host') return 'host';
  if (target === 'bridge') return 'bridge';
  throw new BadInput('target must be host or bridge');
}

// An address is a command-line argument and a folder name: a closed alphabet, no shell text.
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
function checkEmail(email) {
  if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email)) throw new BadInput('email must be an account address');
  return email;
}

/** The folder name of one account's renewal: readable, and unique even when two addresses
 *  reduce to the same letters. */
function slugFor(email, target) {
  const hash = require('crypto').createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 8);
  return `relogin-${target === 'bridge' ? 'bridge-' : ''}${String(email).toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 60)}-${hash}`;
}

/** The authorize URL the login opened -> the loopback port it returns to. Refuses a URL that
 *  does not return to http://localhost:<port>/callback (Claude changed its flow: edge 19). */
function parseAuthorizeUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return { ok: false, reason: 'the login address is not a URL' }; }
  if (u.protocol !== 'https:' || u.username || u.password) return { ok: false, reason: 'the login address is not a plain https URL' };
  const m = /^http:\/\/localhost:(\d{1,5})\/callback$/.exec(u.searchParams.get('redirect_uri') || '');
  if (!m) return { ok: false, reason: 'the login page does not return to a localhost callback (redirect_uri)' };
  const port = Number(m[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, reason: 'the callback port is out of range' };
  return { ok: true, port };
}

const CALLBACK_CHARS = /^[A-Za-z0-9._~-]+$/;
/** The two values a browser returns from the login: a closed alphabet and length bounds, so
 *  nothing else can ride in a request this server makes (edge 11). */
function validateCallback({ code, state } = {}) {
  const bad = (reason) => ({ ok: false, reason });
  if (typeof code !== 'string' || typeof state !== 'string') return bad('code and state are required');
  if (code.length < 8 || code.length > 512 || !CALLBACK_CHARS.test(code)) return bad('code is not a valid login code');
  if (state.length < 8 || state.length > 256 || !CALLBACK_CHARS.test(state)) return bad('state is not a valid login state');
  return { ok: true, code, state };
}

/** `/callback?code=..&state=..` REBUILT from validated values - never a caller's raw query. */
function callbackPath(code, state) {
  const v = validateCallback({ code, state });
  if (!v.ok) throw new BadInput(v.reason);
  return `/callback?code=${encodeURIComponent(v.code)}&state=${encodeURIComponent(v.state)}`;
}

/** What a browser's redirect carried: the path `/callback` and exactly `code` and `state`. */
function parseCallbackUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl), 'http://localhost'); } catch { return { ok: false, reason: 'not a URL' }; }
  if (u.pathname !== '/callback') return { ok: false, reason: 'not the callback path' };
  const keys = [...u.searchParams.keys()];
  if (keys.length !== 2 || !keys.includes('code') || !keys.includes('state') || u.searchParams.getAll('code').length !== 1) {
    return { ok: false, reason: 'the callback must carry code and state only' };
  }
  return validateCallback({ code: u.searchParams.get('code'), state: u.searchParams.get('state') });
}

/** The environment of a process that must run under ONE login: every CLAUDE_ or ANTHROPIC_ variable
 *  dropped (a leaked CLAUDE_CODE_OAUTH_TOKEN would override the login under test) except where
 *  Claude finds Git bash, our own WT_* dropped, CLAUDE_CONFIG_DIR set. BROWSER and BASH_ENV
 *  are the login process's own and are set only when given. */
function loginEnv(base, { configDir, browser, bashEnv } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(base || {})) {
    const up = k.toUpperCase();
    if (up === 'BROWSER' || up === 'BASH_ENV') continue;
    if (up !== 'CLAUDE_CODE_GIT_BASH_PATH' && (up.startsWith('CLAUDE') || up.startsWith('ANTHROPIC') || up.startsWith('WT_'))) continue;
    out[k] = v;
  }
  out.CLAUDE_CONFIG_DIR = configDir;
  if (browser) out.BROWSER = browser;
  if (bashEnv) out.BASH_ENV = bashEnv;
  return out;
}

/**
 * The BASH_ENV script that Git bash runs first when Claude opens the login page with `bash <url>`:
 * it writes that call's command line (the authorize URL is its argument), one argument per line,
 * to [autoFile]. BUILTINS ONLY: the server runs in a service session whose PATH holds no Git
 * `usr/bin`, so the `tr` it once used was "command not found" there, its stderr went nowhere and
 * the file stayed empty (the first live proof, 2026-12-21). It APPENDS, so a later bash call
 * cannot erase a captured address, and its stderr goes to [errFile] (see captureNote).
 */
function captureScript(autoFile, errFile) {
  const u = (f) => f.replace(/\\/g, '/');
  return `exec 2>>"${u(errFile)}"\n`
    + `while IFS= read -r -d '' a || [ -n "$a" ]; do printf '%s\\n' "$a"; done < /proc/$$/cmdline >> "${u(autoFile)}"\n`
    + 'exit 0\n';
}

/** Why no login address was captured, from what the capture script left in [dir]: a failed start says so. */
function captureNote(dir) {
  let err;
  try { err = fs.readFileSync(path.join(dir, 'cap.err'), 'utf8'); } catch { return 'Git bash never ran the capture script'; }
  const line = err.split(/\r?\n/).find((l) => l.trim());
  if (!line) return 'Git bash ran the capture script but it saw no login address';
  // A bash error can name a file (a redirect that cannot open): the login folder and any other path stay out of the text.
  let said = line.replace(/^.*?cap\.sh: /, '');
  for (const form of [dir, dir.replace(/\\/g, '/')]) said = said.split(form).join('');
  said = said.replace(/(?:[A-Za-z]:)?[\\/][^\s:]*/g, '<path>');
  return `Git bash said: ${said.replace(/[^\x20-\x7e]/g, '?').slice(0, 160)}`;
}

// "resets" alone is no limit ("Connection reset by peer"): only the phrases a limit notice uses.
const LIMIT_RE = /usage limit|rate limit|hit your limit|limit reached|too many requests|\bresets? (?:at|in)\b/i;
/**
 * The test request on the NEW login -> { verdict, note }: pass | limited | retry | fail | frozen.
 * `claude -p --output-format json` says why on stdout, also when it exits non-zero. A usage limit
 * still proves the login (it answered, as that account) but ONLY as the API's own answer (a 429, or
 * a JSON error result that says so) and never over a rejection: a rejected login (401, 403,
 * no_credential) is never installed, whatever words the error carries. A transient failure, and a
 * run that printed nothing (claude mid-update, a spawn error), is retried (edge 10).
 */
function classifyTest({ ok, text, reason } = {}) {
  if (reason === 'usage-freeze') return { verdict: 'frozen', note: 'the usage freeze is on: no test request was made' };
  if (reason === 'timeout' || reason === 'busy') return { verdict: 'retry', note: reason === 'busy' ? 'the test runner was busy' : 'the test request timed out' };
  const raw = typeof text === 'string' ? text.trim() : '';
  let obj = null;
  try { const j = JSON.parse(raw); if (j && typeof j === 'object' && !Array.isArray(j)) obj = j; } catch { /* plain text */ }
  const result = obj && typeof obj.result === 'string' ? obj.result : '';
  const status = obj && Number.isInteger(obj.api_error_status) ? obj.api_error_status : null;
  if (ok && obj && obj.is_error !== true) return { verdict: 'pass', note: 'the test request was answered' };
  if (ok && !obj && /\bOK\b/.test(raw)) return { verdict: 'pass', note: 'the test request was answered' };
  const said = result || raw;
  if (obj && (obj.api_error === 'no_credential' || status === 401 || status === 403)) {
    return { verdict: 'fail', note: 'the new login was rejected' };
  }
  if (status === 429 || (obj && LIMIT_RE.test(result))) return { verdict: 'limited', note: 'a usage limit answered the test request: the login itself works' };
  if ((status !== null && (status >= 500 || status === 408)) || (said && isTransientApiError(said))) {
    return { verdict: 'retry', note: 'the API did not answer the test request' };
  }
  // A run that printed nothing proves nothing about the login: it is tried again, never discarded.
  if (!said && reason === 'error') return { verdict: 'retry', note: 'the test request printed nothing' };
  return { verdict: 'fail', note: said ? 'the test request failed' : 'the test request gave no answer' };
}

/** `claude auth status --json` of the isolated login (no spend), for a machine under a usage freeze. */
function classifyStatus(status, wanted) {
  if (!status || typeof status !== 'object') return { ok: false, note: 'claude auth status gave no answer' };
  if (status.loggedIn !== true) return { ok: false, note: 'claude auth status says the new login is not logged in' };
  if (!sameEmail(status.email, wanted && wanted.email)) return { ok: false, note: 'claude auth status names another account' };
  return { ok: true, note: 'verified by status only (usage freeze)' };
}

// ---------------------------------------------------------------- I/O defaults

function defaultInspect(pid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid < 5) return resolve(null);
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop; if ($p) { $p.CommandLine } else { 'NONE' }`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      const out = String(stdout || '').trim();
      if (err || !out || out === 'NONE') return resolve(null);
      resolve({ commandLine: out });
    });
  });
}

// GET the callback on this machine's loopback: IPv4 first, then IPv6, those two hosts only.
function defaultCallback(port, pathAndQuery) {
  const hosts = ['127.0.0.1', '::1'];
  const attempt = (i) => new Promise((resolve) => {
    const req = http.get({ host: hosts[i], port, path: pathAndQuery, headers: { host: `localhost:${port}` }, timeout: 8000 }, (r) => {
      r.resume();
      resolve({ ok: true, status: r.statusCode });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
  }).then((r) => (r.ok || i + 1 >= hosts.length ? r : attempt(i + 1)));
  return attempt(0);
}

function defaultAuthStatus({ cmd, configDir, env }) {
  return new Promise((resolve) => {
    execFile(cmd[0], [...cmd.slice(1), 'auth', 'status', '--json'], { env: loginEnv(env, { configDir }), windowsHide: true, timeout: 30000 }, (err, stdout) => {
      // A login that is not valid exits 1 and still prints its JSON.
      try { resolve(JSON.parse(String(stdout || ''))); } catch { resolve(null); }
    });
  });
}

function findGitBash(env, exists) {
  const configured = env.CLAUDE_CODE_GIT_BASH_PATH;
  if (configured && exists(configured)) return configured;
  return ['C:/Program Files/Git/usr/bin/bash.exe', 'C:/Program Files/Git/bin/bash.exe'].find((f) => exists(f)) || null;
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the per-machine owner

/**
 * @param {object} deps
 * @param {() => string} deps.home                the Claude home (the login files' parent)
 * @param {() => string[]|null} [deps.claudeCommand]  argv prefix of the claude CLI (null: not installed)
 * @param {() => string|null} [deps.bridgeHome]  #817: the Duet bridge's claude-home (null: none here)
 * @param {() => string|null} [deps.gitBash]
 * @param {Function} [deps.spawn]                 child_process.spawn
 * @param {Function} [deps.inspect]               pid -> { commandLine } | null
 * @param {Function} [deps.processStart]          pid -> { known, startMs }
 * @param {Function} [deps.killRecorded]          { pid, startMs } -> { result }
 * @param {Function} [deps.runTest]               ({ cmd, configDir, cwd }) -> { ok, text, reason }
 * @param {Function} [deps.authStatus]            ({ cmd, configDir }) -> status JSON | null
 * @param {Function} [deps.callback]              (port, pathAndQuery) -> { ok, status }
 */
function createRelogin(deps) {
  const now = deps.now || Date.now;
  const exists = deps.exists || fs.existsSync;
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const spawn = deps.spawn || nodeSpawn;
  const inspect = deps.inspect || defaultInspect;
  const processStart = deps.processStart || leaseCleanup.processStart;
  const killRecorded = deps.killRecorded || leaseCleanup.killRecorded;
  const callback = deps.callback || defaultCallback;
  const authStatus = deps.authStatus || defaultAuthStatus;
  const ceilingMs = deps.ceilingMs || CEILING_MS;
  const retryGapMs = deps.retryGapMs === undefined ? TEST_RETRY_GAP_MS : deps.retryGapMs;
  const startWaitMs = deps.startWaitMs || START_WAIT_MS;
  const credsGraceMs = deps.credsGraceMs === undefined ? CREDS_GRACE_MS : deps.credsGraceMs;
  const deliverWaitMs = deps.deliverWaitMs || DELIVER_WAIT_MS;
  const cleanupTries = deps.cleanupTries || 8;
  const cleanupDelayMs = deps.cleanupDelayMs === undefined ? 250 : deps.cleanupDelayMs;
  const sleep = deps.sleep || sleepMs;
  const log = deps.log || ((m) => console.log(`[claude-relogin] ${m}`));
  const claudeCommand = deps.claudeCommand || (() => modelCli.resolveCommand(null, env));
  const gitBash = deps.gitBash || (() => findGitBash(env, exists));
  const runners = new Set();

  const defaultRunTest = async ({ cmd, configDir, cwd }) => {
    // The same runner the other model calls use: it holds the usage freeze and kills only its own child.
    const runner = modelCli.createCliRunner({ scratchDir: () => cwd, env: loginEnv(env, { configDir }), limits: { maxRunning: 1, maxQueued: 1 } });
    runners.add(runner);
    const release = await runner.acquire();
    if (!release) return { ok: false, reason: 'busy' };
    try { return await runner.run([...cmd, ...modelCli.cliArgs('haiku')], TEST_PROMPT, TEST_TIMEOUT_MS); } finally { release(); runners.delete(runner); }
  };
  const runTest = deps.runTest || defaultRunTest;

  const accountPaths = () => claudeAccount.paths(deps.home());
  const dirOf = (email, target) => path.join(accountPaths().store, slugFor(email, target));
  const bridgeDir = () => (deps.bridgeHome ? deps.bridgeHome() : null);
  /** The bridge's login now, or null when it holds none. Files that are there but cannot be read THROW: absent is not unreadable (#264). */
  function bridgeLive(dir = bridgeDir()) {
    if (!dir) return null;
    const files = claudeAccount.configDirFiles(dir);
    if (!fs.existsSync(files.cred) || !fs.existsSync(files.config)) return null;
    return claudeAccount.readLogin(files).login;
  }
  const nameOf = (st) => (st.target === 'bridge' ? `${st.email} (bridge)` : st.email);
  const stateFile = (dir) => path.join(dir, 'state.json');

  // One operation per account at a time: advance (a timer), deliver (a request) and start (a
  // page) must never interleave on the same state.
  const chains = new Map();
  function locked(key, fn) {
    const prev = chains.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    chains.set(key, tail);
    tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  }

  function readState(dir) {
    try {
      const st = JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
      return st && typeof st === 'object' && !Array.isArray(st) && typeof st.email === 'string' ? st : null;
    } catch { return null; }
  }
  function writeState(dir, st) {
    claudeAccount.writeAtomic(stateFile(dir), JSON.stringify(st, null, 2) + '\n');
    return st;
  }
  // What may leave this module: never a pid, a path or a token; the authorize URL only while it is wanted.
  function pub(st) {
    if (!st) return null;
    const out = {
      email: st.email, phase: st.phase, attempt: st.attempt || 1, createdAt: st.createdAt, ceilingAt: st.ceilingAt,
      deliveredAt: st.deliveredAt || null, finishedAt: st.finishedAt || null,
    };
    if (st.phase === 'waiting') { out.url = st.url; out.port = st.port; }
    if (st.target === 'bridge') out.target = 'bridge';
    for (const k of ['error', 'note', 'code', 'result', 'cleanupNote', 'movesProblem']) if (st[k] !== undefined) out[k] = st[k];
    if (st.retryable) out.retryable = true;
    if (st.verify) out.verify = { tries: st.verify.tries || 0, note: st.verify.note || null };
    if (st.wanted) out.organization = st.wanted.organizationName || null;
    return out;
  }
  const to = (dir, st, phase, fields) => {
    log(`${nameOf(st)} -> ${phase}`);
    Object.assign(st, fields || {}, { phase });
    if (!ACTIVE.has(phase)) { delete st.url; st.finishedAt = now(); }
    return writeState(dir, st);
  };

  // ---- files inside the store: never outside it, never through a link
  function inStore(target) {
    const store = path.resolve(accountPaths().store);
    const rel = path.relative(store, path.resolve(target));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  }
  function isLink(target) {
    try { return fs.lstatSync(target).isSymbolicLink(); } catch { return false; }
  }
  /** Remove [target]: retried while Windows holds it (EBUSY - edge 17), then left and reported. */
  async function removeSafe(target) {
    if (!inStore(target) || isLink(target) || isLink(accountPaths().store)) return { ok: false, error: 'refused: not a plain folder inside the account store' };
    for (let i = 1; ; i++) {
      try { fs.rmSync(target, { recursive: true, force: true }); return { ok: true }; } catch (e) {
        if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(e.code)) return { ok: false, error: e.code || e.message };
        if (i >= cleanupTries) return { ok: false, error: `still in use (${e.code})` };
        await sleep(cleanupDelayMs);
      }
    }
  }
  async function scrub(dir, st) {
    const bad = [];
    for (const name of ['.claude', 'login.log', 'auto.txt', 'cap.sh', 'cap.err']) {
      const target = path.join(dir, name);
      if (!exists(target)) continue;
      const r = await removeSafe(target);
      if (!r.ok) bad.push(`${name}: ${r.error}`);
    }
    if (bad.length) { st.cleanupNote = `could not remove ${bad.join('; ')} - remove them by hand`; writeState(dir, st); }
  }

  // ---- processes: only the pid recorded at spawn
  async function liveness(st) {
    if (!st || !Number.isInteger(st.pid)) return 'dead';
    const r = await processStart(st.pid);
    if (!r || !r.known) return 'unknown';
    if (r.startMs === null) return 'dead';
    if (typeof st.startMs !== 'number') return 'unknown';
    return r.startMs === st.startMs ? 'alive' : 'dead'; // a different creation time is a recycled pid
  }
  /** Stop the login process this module recorded, and only while it still is that process. */
  async function stopLogin(st) {
    if (!st || !Number.isInteger(st.pid)) return 'none';
    if ((await liveness(st)) !== 'alive') return 'not-running';
    const seen = await inspect(st.pid);
    const line = seen && seen.commandLine ? String(seen.commandLine) : '';
    if (!/auth\s+login/.test(line) || !line.toLowerCase().includes(String(st.email).toLowerCase())) return 'not-ours';
    const r = await killRecorded({ pid: st.pid, startMs: st.startMs });
    if (r.result === 'killed') await sleep(cleanupDelayMs); // let Windows release the handles before the folder goes
    return r.result;
  }

  function readFresh(dir) {
    const cfg = path.join(dir, '.claude');
    try {
      const { login } = claudeAccount.readLogin({ cred: path.join(cfg, '.credentials.json'), config: path.join(cfg, '.claude.json') });
      return login && login.claudeAiOauth.refreshToken && login.oauthAccount.emailAddress ? login : null;
    } catch { return null; }
  }
  function authorizeUrlOf(dir) {
    let text;
    try { text = fs.readFileSync(path.join(dir, 'auto.txt'), 'utf8'); } catch { return null; }
    for (const line of text.split(/\r?\n/)) {
      const v = line.replace(/^"|"$/g, '');
      if (/^https:\/\//.test(v)) return v;
    }
    return null;
  }

  // ---- support
  /** { ok:true } or { ok:false, reason }: a machine that cannot renew says why (edge 18). */
  function support() {
    if (platform !== 'win32') return { ok: false, reason: 'renewing a login from here is Windows-only' };
    if (!claudeCommand()) return { ok: false, reason: 'the claude command was not found on this machine' };
    if (!gitBash()) return { ok: false, reason: 'Git bash was not found on this machine (Claude opens the login page through it)' };
    let store;
    try { store = accountPaths().store; } catch (e) { return { ok: false, reason: e.message }; }
    // The store path is written inside double quotes into cap.sh.
    if (/[$"`\r\n%]/.test(store)) return { ok: false, reason: 'the account folder name holds a character the login capture cannot carry' };
    return { ok: true };
  }

  function pickWanted(email, target) {
    const p = accountPaths();
    const idOf = (a) => ({ email: a.emailAddress, accountUuid: a.accountUuid, organizationUuid: a.organizationUuid, organizationName: a.organizationName });
    if (target === 'bridge') { // only the login the bridge holds now can be renewed
      const has = bridgeLive();
      if (!has) throw new Refusal('this machine has no Duet bridge login to renew');
      if (!sameEmail(has.oauthAccount.emailAddress, email)) throw new Refusal(`the bridge is logged in as ${has.oauthAccount.emailAddress}, not ${email}`);
      return idOf(has.oauthAccount);
    }
    let live = null;
    try { live = claudeAccount.readLogin(p).login; } catch { /* no live login */ }
    if (live && sameEmail(live.oauthAccount.emailAddress, email)) return idOf(live.oauthAccount);
    const mine = claudeAccount.listSaved(p).filter((s) => !s.broken && sameEmail(s.oauthAccount.emailAddress, email));
    if (mine.length > 1) throw new Refusal(`${email} is saved in ${mine.length} organizations on this machine and none is the active login; make the one to renew the active login first, then renew`);
    if (mine.length === 1) return idOf(mine[0].oauthAccount);
    return { email };
  }

  // ---- start
  async function _start(email, target, { restart = false } = {}) {
    checkEmail(email);
    const sup = support();
    if (!sup.ok) throw new Refusal(sup.reason);
    const dir = dirOf(email, target);
    let existing = readState(dir);
    if (existing && isActive(existing) && !restart) {
      await _advance(email, target); // a dead login is found out here, so it is not mistaken for a live one (edge 13)
      existing = readState(dir);
      if (existing && isActive(existing)) return pub(existing);
    } else if (existing && existing.phase === 'failed' && existing.retryable && !restart && readFresh(dir)) {
      // The test could not be completed but the login is held: try the test again, no new click.
      existing.verify = { tries: 0, note: null };
      to(dir, existing, 'verifying', { error: undefined, retryable: undefined, finishedAt: undefined });
      await _advance(email, target);
      return pub(readState(dir));
    }
    const wanted = pickWanted(email, target);
    const attempt = existing && isActive(existing) ? (existing.attempt || 1) + 1 : 1;
    if (existing) await stopLogin(existing);
    if (exists(dir)) {
      const r = await removeSafe(dir);
      if (!r.ok) throw new Refusal(`the old login folder could not be cleared (${r.error}); try again in a moment`);
    }
    const p = accountPaths();
    claudeAccount.ensureStore(p);
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    const autoFile = path.join(dir, 'auto.txt');
    const capFile = path.join(dir, 'cap.sh');
    fs.writeFileSync(capFile, captureScript(autoFile, path.join(dir, 'cap.err')));
    const cmd = claudeCommand();
    const created = now();
    const st = {
      v: 1, email, target, wanted, phase: 'starting', createdAt: created, ceilingAt: created + ceilingMs, attempt,
      verify: { tries: 0, note: null },
    };
    writeState(dir, st);
    const logFd = fs.openSync(path.join(dir, 'login.log'), 'a');
    let child;
    try {
      child = spawn(cmd[0], [...cmd.slice(1), 'auth', 'login', '--claudeai', '--email', email], {
        env: loginEnv(env, {
          configDir: path.join(dir, '.claude'), browser: gitBash(), bashEnv: capFile.replace(/\\/g, '/'),
        }),
        cwd: dir, detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd],
      });
    } catch (e) {
      to(dir, st, 'failed', { error: `could not start claude (${e.code || e.message})` });
      return pub(st);
    } finally {
      fs.closeSync(logFd);
    }
    child.on('error', (e) => {
      locked(slugFor(email, target), async () => {
        const cur = readState(dir);
        if (cur && cur.phase === 'starting') to(dir, cur, 'failed', { error: `could not start claude (${e.code || e.message})` });
      }).catch(() => {});
    });
    child.on('exit', () => { advance(email, target).catch(() => {}); });
    if (typeof child.unref === 'function') child.unref();
    if (child.pid) {
      st.pid = child.pid;
      let s = await processStart(child.pid);
      for (let i = 1; i < 3 && !(s && s.known); i++) { await sleep(cleanupDelayMs); s = await processStart(child.pid); }
      if (!(s && s.known)) {
        // Without its creation time this process could never be told from a recycled pid, so it could
        // never be stopped (cancel, the ceiling, a restart): stop it NOW through the handle we hold.
        try { child.kill(); } catch { /* already gone */ }
        to(dir, st, 'failed', { error: 'could not identify the login process (its start time was unreadable); try again in a moment' });
        await sleep(cleanupDelayMs);
        await scrub(dir, st);
        return pub(st);
      }
      st.startMs = typeof s.startMs === 'number' ? s.startMs : null;
      writeState(dir, st);
    }
    log(`${nameOf(st)} started (attempt ${attempt})`);
    return pub(st);
  }

  // ---- advance
  async function _advance(email, target) {
    const dir = dirOf(email, target);
    const st = readState(dir);
    if (!isActive(st)) return pub(st);
    const t = now();

    if (st.phase === 'verifying') {
      await _finalize(dir, st);
      return pub(readState(dir));
    }
    // starting / waiting / delivered: has the login produced its files?
    if (st.phase === 'starting' && !st.url) {
      const url = authorizeUrlOf(dir);
      if (url) {
        const parsed = parseAuthorizeUrl(url);
        if (!parsed.ok) {
          await stopLogin(st);
          to(dir, st, 'refused', { error: parsed.reason, code: 'no-callback' });
          await scrub(dir, st);
          return pub(st);
        }
        to(dir, st, 'waiting', { url, port: parsed.port });
      }
    }
    const fresh = readFresh(dir);
    const state = await liveness(st);
    if (fresh) {
      if (state === 'dead') { await _finalize(dir, to(dir, st, 'verifying', {})); return pub(readState(dir)); }
      if (state === 'alive' || state === 'unknown') { // unknown: a failed process read must not strand an approved login
        if (!st.credsSeenAt) { st.credsSeenAt = t; writeState(dir, st); }
        if (t - st.credsSeenAt >= credsGraceMs) {
          await stopLogin(st);
          await _finalize(dir, to(dir, st, 'verifying', {}));
          return pub(readState(dir));
        }
        return pub(st);
      }
    }
    if (state === 'dead') {
      if (st.phase === 'delivered') {
        // The approval was passed on, so this is no expiry: the login died before it wrote its files.
        to(dir, st, 'failed', { error: 'the login process ended after the approval was passed on, before it finished' });
      } else {
        const why = st.url ? 'the login process ended before it was approved' : `claude ended before it showed a login page (${captureNote(dir)})`;
        to(dir, st, st.url ? 'expired' : 'failed', { error: why });
      }
      await scrub(dir, st);
      return pub(st);
    }
    if (!st.url && st.phase === 'starting' && t - st.createdAt > startWaitMs) {
      await stopLogin(st);
      to(dir, st, 'failed', { error: `claude did not open a login page in time (${captureNote(dir)})` });
      await scrub(dir, st);
      return pub(st);
    }
    if (st.phase === 'delivered' && st.deliveredAt && t - st.deliveredAt > deliverWaitMs) {
      await stopLogin(st);
      to(dir, st, 'failed', { error: 'the login did not finish after the approval was passed on', retryable: false });
      await scrub(dir, st);
      return pub(st);
    }
    if ((st.phase === 'waiting' || st.phase === 'starting') && t >= st.ceilingAt) {
      const r = await stopLogin(st);
      to(dir, st, 'expired', { error: `not approved within ${Math.round(ceilingMs / HOUR)} h${r === 'not-ours' ? ' (the process was left: it is not the one recorded)' : ''}` });
      await scrub(dir, st);
    }
    return pub(readState(dir));
  }

  // The new login is complete in the isolated folder: refuse the wrong account, test it, install it.
  async function _finalize(dir, st) {
    const email = st.email;
    st.verify = st.verify || { tries: 0, note: null };
    if (st.verify.nextAt && now() < st.verify.nextAt) return;
    let fresh = readFresh(dir);
    if (!fresh) { to(dir, st, 'failed', { error: 'the new login files are incomplete' }); await scrub(dir, st); return; }
    const p = accountPaths();
    let live = null;
    try { live = claudeAccount.readLogin(p).login; } catch { /* nothing live */ }
    const bridge = st.target === 'bridge';
    const bdir = bridge ? bridgeDir() : null;
    let held = null;
    if (bridge) {
      // A file caught mid-write is not "no login": keep the approved one, it needs no new click.
      try { held = bridgeLive(bdir); } catch (e) { to(dir, st, 'failed', { error: `could not read the bridge login: ${e.message}`, retryable: true }); return; }
    }
    const verdict0 = bridge
      ? claudeAccount.decideBridgeRenewal({ wanted: st.wanted, fresh, live: held })
      : claudeAccount.decideRenewal({ wanted: st.wanted, fresh, live, saved: claudeAccount.listSaved(p) });
    if (verdict0.action === 'refuse') {
      // Nothing is installed and the browser's login is dropped at once (edges 1, 2).
      to(dir, st, verdict0.code === 'wrong-account' || verdict0.code === 'wrong-org' ? 'wrong-account' : 'failed', { error: verdict0.reason, code: verdict0.code });
      await scrub(dir, st);
      return;
    }
    const cmd = claudeCommand();
    if (!cmd) { to(dir, st, 'failed', { error: 'the claude command is gone', retryable: true }); return; }
    const configDir = path.join(dir, '.claude');
    let tested = classifyTest(await runTest({ cmd, configDir, cwd: dir }));
    if (tested.verdict === 'frozen') {
      const s = classifyStatus(await authStatus({ cmd, configDir, env }), st.wanted);
      tested = s.ok ? { verdict: 'pass', note: s.note } : { verdict: 'fail', note: s.note };
    }
    if (tested.verdict === 'retry') {
      st.verify.tries = (st.verify.tries || 0) + 1;
      st.verify.note = tested.note;
      if (st.verify.tries > TEST_RETRIES) {
        to(dir, st, 'failed', { error: `${tested.note} (${st.verify.tries} tries); the approved login is kept, try the test again`, retryable: true });
        return;
      }
      st.verify.nextAt = now() + retryGapMs;
      writeState(dir, st);
      return;
    }
    st.verify.note = tested.note;
    if (tested.verdict === 'fail') {
      to(dir, st, 'failed', { error: tested.note, retryable: false });
      await scrub(dir, st);
      return;
    }
    fresh = readFresh(dir) || fresh; // the test may have refreshed the token it was given
    let result;
    try {
      result = bridge
        ? claudeAccount.installBridgeRenewed(fresh, { wanted: st.wanted, dir: bdir })
        : claudeAccount.installRenewed(fresh, { wanted: st.wanted, home: deps.home() });
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      to(dir, st, 'failed', { error: e.message, retryable: true });
      return;
    }
    let movesProblem; // the move approvals are the host's ~/.claude.json: never written for a bridge renewal
    if (!bridge) { try { movesProblem = claudeAccount.approveKnownMoves(deps.home()).problem || null; } catch (e) { movesProblem = e.message; } }
    const outcome = { action: result.action, label: result.label, refreshExpiresAt: result.refreshExpiresAt };
    if (result.warning) outcome.warning = result.warning;
    to(dir, st, 'installed', { result: outcome, note: tested.note, movesProblem: movesProblem || undefined, error: undefined, retryable: undefined });
    await scrub(dir, st);
    log(`${nameOf(st)} installed (${result.action})`);
  }

  // ---- deliver
  async function _deliver(email, target, body) {
    checkEmail(email);
    const v = validateCallback(body || {});
    if (!v.ok) throw new BadInput(v.reason);
    const dir = dirOf(email, target);
    const st = readState(dir);
    if (!st) throw new Refusal('no login is in progress for that account on this machine');
    if (st.phase === 'delivered' || st.phase === 'verifying') return { ok: true, already: true, state: pub(st) };
    if (st.phase !== 'waiting') throw new Refusal(`the login is ${st.phase}: nothing waits for an approval`);
    // The port is the one RECORDED for this login, never one a caller names.
    const port = st.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Refusal('this login has no callback port');
    // Only an approval that carries the `state` this login's own authorize address asked for is passed on:
    // a bogus callback (a local program, a web page's image request) never reaches claude.
    let expected = null;
    try { expected = new URL(st.url).searchParams.get('state'); } catch { /* no address */ }
    if (!expected) throw new Refusal('this login recorded no state to check an approval against; start the renewal again');
    if (v.state !== expected) throw new Refusal('this approval does not belong to the login waiting on this machine');
    const r = await callback(port, callbackPath(v.code, v.state));
    if (!r.ok) throw new Refusal(`the login on this machine did not answer its callback port (${r.error || 'no answer'})`);
    if (r.status >= 400) throw new Refusal(`the login refused the approval (HTTP ${r.status}); start the renewal again`);
    to(dir, st, 'delivered', { deliveredAt: now() });
    setTimeout(() => { advance(email, target).catch(() => {}); }, 500).unref();
    return { ok: true, state: pub(st) };
  }

  // ---- cancel
  async function _cancel(email, target) {
    checkEmail(email);
    const dir = dirOf(email, target);
    const st = readState(dir);
    if (!st || !isActive(st)) return pub(st);
    await stopLogin(st);
    to(dir, st, 'cancelled', {});
    await scrub(dir, st);
    return pub(st);
  }

  // One lock per (target, email); async so a bad address or target rejects rather than throws.
  const run = async (email, target, fn) => { const t = checkTarget(target); return locked(slugFor(checkEmail(email), t), () => fn(t)); };
  const start = (email, opts = {}) => run(email, opts.target, (t) => _start(email, t, opts));
  const advance = (email, target) => run(email, target, (t) => _advance(email, t));
  const deliver = (email, body) => run(email, body && body.target, (t) => _deliver(email, t, body));
  const cancel = (email, target) => run(email, target, (t) => _cancel(email, t));

  function dirs() {
    const store = accountPaths().store;
    try {
      return fs.readdirSync(store, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('relogin-'))
        .map((d) => path.join(store, d.name));
    } catch { return []; }
  }
  function list() { return dirs().map((d) => pub(readState(d))).filter(Boolean); }
  function get(email, target) { return pub(readState(dirOf(checkEmail(email), checkTarget(target)))); }

  /** Resume every active renewal (a hot reload, the 10 s timer) and drop finished ones after 7 days. */
  async function sweep() {
    let n = 0;
    for (const dir of dirs()) {
      const st = readState(dir);
      try {
        if (isActive(st)) { await advance(st.email, st.target); n++; } else if (st && st.finishedAt && now() - st.finishedAt > STATE_KEEP_MS) await removeSafe(dir);
      } catch (e) { log(`sweep of ${path.basename(dir)}: ${e.message}`); }
    }
    return n;
  }

  /** Kill the test runs this module spawned (a server exit); login processes are detached on purpose. */
  function shutdown() { for (const r of runners) r.shutdown(); runners.clear(); }

  return { support, start, advance, deliver, cancel, get, list, sweep, shutdown };
}

module.exports = {
  createRelogin, BadInput,
  // pure rules, each unit-tested
  checkEmail, checkTarget, slugFor, parseAuthorizeUrl, validateCallback, callbackPath, parseCallbackUrl, loginEnv, captureScript, classifyTest, classifyStatus,
  ACTIVE, CEILING_MS, DAY_MS,
};
