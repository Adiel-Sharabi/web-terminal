'use strict';
// --- #1046 The POST that fires a routine (lib/wake.js decides what; docs/WAKE.md) -------------
// The endpoint is NOT idempotent: every accepted POST starts a paid run. So only a failure that surely started
// nothing is tried again; a timeout or a cut connection is 'unknown' and is never re-sent.
// The token is read from a file outside every repo, per send, and goes into one header. It is never logged: an
// answer is reduced to a status and a short error type.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { TOKEN_FILE_RE, TRIGGER_RE } = require('./wake');

const BASE_URL = 'https://api.anthropic.com/v1/claude_code/routines';
const BETA = 'experimental-cc-routine-2026-04-01';
/** The waits before the second and the third try. */
const RETRY_WAITS_MS = Object.freeze([2000, 8000]);
const RETRY_AFTER_MAX_MS = 60 * 1000;
/** Nothing left this machine. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const tokenDir = (env = process.env) => env.WT_ROUTINE_TOKENS_DIR || path.join(os.homedir(), '.config', 'web-terminal', 'routine-tokens');

/** The token in [name], or null. */
function readToken(name, { dir = tokenDir() } = {}) {
  if (!TOKEN_FILE_RE.test(String(name))) return null;
  try {
    const t = fs.readFileSync(path.join(dir, name), 'utf8').trim();
    return t && !/\s/.test(t) ? t : null;
  } catch { return null; }
}

/** Save [token] as [name], readable by this user only (as the saved Claude logins are). */
function storeToken(name, token, { dir = tokenDir(), platform = process.platform } = {}) {
  if (!TOKEN_FILE_RE.test(String(name))) throw new Error('the name is letters, digits, dot, dash or underscore');
  const value = String(token || '').trim();
  if (!value || /\s/.test(value)) throw new Error('give one token, with no spaces');
  const created = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created && platform === 'win32') {
    try {
      execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`], { windowsHide: true, stdio: 'ignore' });
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error(`could not restrict the token folder to this user (${e.message})`);
    }
  }
  fs.writeFileSync(path.join(dir, name), `${value}\n`, { mode: 0o600 });
}

/** One try. `{outcome: 'sent'|'failed'|'unknown', status, why, again, waitMs, session}`. */
async function fireOnce({ url, token, text, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  let r;
  try {
    r = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': BETA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // A timeout is a DOMException, whose own `code` is a number: its name says what it was.
    const code = (e && ((typeof e.code === 'string' && e.code) || (e.cause && e.cause.code) || e.name)) || 'error';
    return NOT_SENT_CODES.has(code) ? { outcome: 'failed', why: String(code), again: true } : { outcome: 'unknown', why: String(code), again: false };
  }
  const body = await r.json().catch(() => null);
  const status = r.status;
  if (status >= 200 && status < 300) return { outcome: 'sent', status, again: false, session: (body && typeof body.claude_code_session_id === 'string') ? body.claude_code_session_id.slice(0, 80) : null };
  const type = body && body.error && typeof body.error.type === 'string' ? body.error.type.replace(/[^a-z_]/g, '').slice(0, 40) : null;
  const why = `HTTP ${status}${type ? ` ${type}` : ''}`;
  if (status === 429) {
    const after = Number(r.headers && r.headers.get && r.headers.get('retry-after')) * 1000;
    return { outcome: 'failed', status, why, again: !(after > RETRY_AFTER_MAX_MS), ...(after > 0 && after <= RETRY_AFTER_MAX_MS ? { waitMs: after } : {}) };
  }
  // "Not now": nothing was started.
  if (status === 503 || status === 529) return { outcome: 'failed', status, why, again: true };
  // Any other 5xx, or a timeout answer: it may have been passed on and started a run.
  if (status >= 500 || status === 408) return { outcome: 'unknown', status, why, again: false };
  // A redirect or another 4xx is a routine, token or request that a retry cannot mend.
  return { outcome: 'failed', status, why, again: false };
}

/** The send of one message to [project] (`{trigger, tokenFile}`): up to three tries. `{outcome, why?, tries, session?}`. */
async function fire(project, text, { env = process.env, fetchImpl, sleep = (ms) => new Promise((res) => setTimeout(res, ms)), dir, timeoutMs } = {}) {
  if (!TRIGGER_RE.test(String(project.trigger))) return { outcome: 'failed', why: 'no trigger id', tries: 0 };
  const token = readToken(project.tokenFile, { dir: dir || tokenDir(env) });
  if (!token) return { outcome: 'failed', why: 'no token file', tries: 0 };
  // The test seam only: a spec answers for the endpoint on loopback.
  const test = env.WT_TEST === '1' && /^http:\/\/127\.0\.0\.1:\d+$/.test(env.WT_WAKE_URL || '') ? env.WT_WAKE_URL : null;
  const url = `${test || BASE_URL}/${project.trigger}/fire`;
  // Under the suite nothing may reach the real endpoint.
  if (env.WT_TEST === '1' && !test && !fetchImpl) return { outcome: 'failed', why: 'no test endpoint', tries: 0 };
  let last;
  for (let i = 0; i <= RETRY_WAITS_MS.length; i++) {
    last = await fireOnce({ url, token, text, fetchImpl, timeoutMs });
    if (!last.again || i === RETRY_WAITS_MS.length) return { ...last, tries: i + 1 };
    await sleep(last.waitMs || RETRY_WAITS_MS[i]);
  }
  return last;
}

module.exports = { BASE_URL, BETA, RETRY_WAITS_MS, tokenDir, readToken, storeToken, fireOnce, fire };
