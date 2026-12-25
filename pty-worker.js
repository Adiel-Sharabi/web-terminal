// pty-worker.js — stateful PTY process manager
//
// Owns: node-pty sessions, scrollback buffers, sessions.json / scrollback/*.json persistence.
// Communicates with web.js (server.js) over a named pipe (see lib/ipc.js for the protocol).
//
// Started by monitor.js before web.js. Survives web.js restarts so PTYs keep running
// even while the HTTP/WS layer is reloaded.

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const pty = require('node-pty');
const ipc = require('./lib/ipc');
const { resolveRestoreRunCommand } = require('./lib/restore-command');
const { autoCommandOf } = require('./lib/auto-command'); // refused over the limit, never cut
const { claudeProjectDirName } = require('./lib/transcript');
const usageFreeze = require('./lib/usage-freeze');
const { typedTextOf } = require('./lib/user-turn');
const agents = require('./lib/agents');
const sessionStore = require('./lib/session-store'); // #918 - sessions.json, read and written
const { splitTrailingCr, bracketLongBody, isEscapeKey, isTerminalReply, endsBracketedPaste } = require('./lib/submit-frames');
const { endsInAltScreen } = require('./lib/replay-sanitize');
const { scanOsc9 } = require('./lib/osc9-notify');
// #147 — the pure readiness latch; the marker itself is a lib/agents.js field.
const { createReadyDetector } = require('./lib/agent-ready');
const { createMenuDetector } = require('./lib/menu-state');
// #179 — the pure rules for verifying that a submit actually reached the agent.
const submitConfirm = require('./lib/submit-confirm');
const usageLimit = require('./lib/usage-limit');
// #190 — the pure rules for Claude's startup selector family; the strings it
// matches on are lib/agents.js fields.
const blockingPrompt = require('./lib/blocking-prompt');
// #228 — INSTRUMENTATION ONLY: what the PTY was showing when a session went
// cap-blocked by metrics with the detector below having never seen a thing.
const capSample = require('./lib/cap-sample');

const WORKER_STARTED_AT = Date.now();
const WORKER_VERSION = '0.13.0'; // 0.13.0: the saved session list survives a failed start, a failed restore and an unreadable file (#918); a rename waits for the agent (#922); the API-error replay stands down when someone types (#931); only a UUID after --resume is a conversation id (#924). 0.12.0: a rename keeps the conversation id the session's own hook gave (it took the newest in the folder, another session's when two share it). 0.11.0: a permission is answered only by the agent that asked (#833); the summary says whether the composer was seen (`composerUp`, #844). 0.10.0: usage freeze (lib/usage-freeze.js) - while the freeze file is present the worker types nothing that restarts spending: the 5h auto-resume `continue` is deferred (re-armed, never consumed), the API-error continue / compact and the compact replay are skipped. 0.9.0: #406 - the ping reply carries `pid` and `startedAt`, so the restart hold (lib/maintenance.js) can tell a new worker from the old one. 0.8.0: #316 - a Claude session whose composer is covered by a panel or menu (/status, /usage, /model, /config, Agent View) publishes `inMenu` (lib/menu-state.js, by the ORDER of the composer marker and a panel footer in the PTY stream). 0.7.0: #179 — a client submit that produces no agent activity within the provider's submitConfirm window is reported as `submitUnconfirmed`, so a prompt swallowed by a TUI that was not at its composer stops vanishing silently. Prior 0.6.2: a session restored from a scrollback that ends mid-alt-screen (Claude killed while in /tui fullscreen, so ?1049l never arrived) gets a corrective ?1049l appended, instead of stranding xterm in the alt buffer showing a frozen frame over a live shell. Prior 0.6.1: the submit gap is measured against the wire, not the frame.

// --- Optional latency instrumentation (opt-in via WT_LATENCY_DEBUG=1) -----
const _LATENCY_DEBUG = process.env.WT_LATENCY_DEBUG === '1';
if (_LATENCY_DEBUG) {
  let _lagLast = performance.now();
  const _lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = now - _lagLast - 10;
    if (lag > 50) {
      const mem = process.memoryUsage();
      console.log(`[latency-lag] ${new Date().toISOString()} stall=${lag.toFixed(0)}ms heap=${(mem.heapUsed / 1024 / 1024).toFixed(0)}MB`);
    }
    _lagLast = performance.now();
  }, 10);
  if (typeof _lagTimer.unref === 'function') _lagTimer.unref();
}
function _slowOpLog(name, dur) {
  if (dur > 30) console.log(`[slow-op] ${new Date().toISOString()} ${name} dur=${dur.toFixed(0)}ms`);
}
const STALE_STATUS_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_SCROLLBACK_SIZE = 2 * 1024 * 1024;

// Bracketed-paste mode (DECSET/DECRST 2004). Apps like Claude Code enable it
// once at startup with ESC[?2004h. xterm.js only wraps pastes in the
// ESC[200~ … ESC[201~ markers while that mode is on — without them a
// multi-line paste sends bare CRs, so each line submits and only the last one
// survives. The enable sequence scrolls out of the capped scrollback buffer on
// long sessions, so a freshly-opened browser tab (re-attach) never sees it. We
// track the mode per session from the PTY stream and re-assert it on attach.
const BP_ON = Buffer.from('\x1b[?2004h');
const BP_OFF = Buffer.from('\x1b[?2004l');
// Returns the resulting bracketed-paste state if `buf` contains a 2004 toggle,
// else null (leave the session's current state unchanged). Whichever marker
// appears last in the chunk wins.
function scanBracketedPaste(buf) {
  const on = buf.lastIndexOf(BP_ON);
  const off = buf.lastIndexOf(BP_OFF);
  if (on === -1 && off === -1) return null;
  return on > off;
}

// --- Config ----------------------------------------------------------------
// Pipe path — overrideable for tests
const PIPE_PATH = process.env.WT_WORKER_PIPE || (
  process.platform === 'win32'
    ? '\\\\.\\pipe\\web-terminal-pty'
    : '/tmp/web-terminal-pty.sock'
);

// Data dir — where sessions.json + scrollback/ live. Tests override this.
const DATA_DIR = process.env.WT_WORKER_DATA_DIR || __dirname;
const SESSIONS_FILE = process.env.WT_TEST && !process.env.WT_WORKER_DATA_DIR
  ? path.join(DATA_DIR, 'sessions.test.json')
  : path.join(DATA_DIR, 'sessions.json');
const SCROLLBACK_DIR = path.join(DATA_DIR, 'scrollback');
const CLAUDE_SESSION_NAMES_FILE = path.join(DATA_DIR, 'claude-session-names.json');
// `WT_CONFIG_FILE` — the SAME override `server.js` reads (~:72, where the rationale is
// written out), and `monitor.js` with it. It is honoured here so none of the three
// supervised processes can disagree about which file holds the live settings: an override
// one of them ignored would not isolate a test, it would split a live setting across the
// tree, which is worse than having no override.
const CONFIG_FILE = process.env.WT_CONFIG_FILE
  || (process.env.WT_TEST && !process.env.WT_WORKER_DATA_DIR
    ? path.join(__dirname, 'config.test.json')
    : path.join(__dirname, 'config.json'));
const DEFAULT_CONFIG_FILE = path.join(__dirname, 'config.default.json');

try { if (!fs.existsSync(SCROLLBACK_DIR)) fs.mkdirSync(SCROLLBACK_DIR, { recursive: true }); } catch {}

// --- Live config (re-read every 5s) ---------------------------------------
let _liveConfigCache = null;
let _liveConfigTime = 0;
const LIVE_CONFIG_TTL = 5000;

function _refreshLiveConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      _liveConfigCache = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } else if (fs.existsSync(DEFAULT_CONFIG_FILE)) {
      _liveConfigCache = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_FILE, 'utf8'));
    }
  } catch {}
  _liveConfigTime = Date.now();
}

function liveConfig(key, fallback) {
  if (!_liveConfigCache || Date.now() - _liveConfigTime > LIVE_CONFIG_TTL) _refreshLiveConfig();
  if (_liveConfigCache && _liveConfigCache[key] !== undefined) return _liveConfigCache[key];
  return fallback;
}

function getDefaultCwd() { return process.env.WT_CWD || liveConfig('defaultCwd', 'C:\\dev'); }

const SHELL = process.env.WT_SHELL || liveConfig('shell', process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash');
const PORT_HINT = parseInt(process.env.WT_PORT || liveConfig('port', '7681'));

// --- API-error detection + auto-continue ----------------------------------
// Claude Code prints "API Error: <code> <msg>" into the PTY stream when a
// request fails (no hook fires for it), so we sniff it out of the output path.
// On a transient/overload error we walk an escalation ladder: continue,
// continue, then /compact + replay the user's last prompt. Non-transient
// errors (400/401 — retrying won't help) only flag + notify.
const _apiErrFast = process.env.WT_API_ERROR_FAST === '1'; // tests: shrink timers
// Backoff before each auto action (overload often needs a breather to subside).
// Tests: the first backoff is long enough to land a hook inside it (#461's fire-time re-check).
const API_ERROR_BACKOFF_MS = _apiErrFast ? [300, 40, 40] : [5000, 15000, 30000];
const API_ERROR_MAX_ATTEMPTS = 3;     // total auto actions per episode
const API_ERROR_COMPACT_ATTEMPT = 3;  // the attempt that runs /compact + replay
// #461 - an episode ends only when a turn SUCCEEDS (a Stop that was not our /compact's),
// never on a clock: the ladder now waits for the agent's idle (~1 min after a cut), so the
// old 120 s window reset the count on almost every attempt and an outage would have been
// retried forever, each `continue` a full-context request.
const API_ERROR_COMPACT_MIN_WAIT_MS = _apiErrFast ? 10 : 1500;       // ignore the settle-idle right after /compact
const API_ERROR_COMPACT_FALLBACK_MS = _apiErrFast ? 300 : 45000;     // replay anyway if no idle hook arrives
const API_ERROR_NEEDLE = Buffer.from('API Error');

// #129 — how long a /compact can plausibly still be running before we conclude
// the end-of-compaction signal was LOST rather than late.
//
// MEASURED, not guessed. Across the 51 compactions recorded in this machine's
// own transcripts (`compact_boundary` lines, `compactMetadata.durationMs`):
//
//     min 94s · p50 138s · p75 143s · p90 156s · max 205s
//
// EVERY ONE of the 51 outran the 45s API_ERROR_COMPACT_FALLBACK_MS that this
// backstop used to borrow — 100%, with the shortest more than double it. So the
// timer that existed to catch a compaction which never settles was in fact
// firing during every normal compaction, clearing the one flag that exists to
// cover that window, mid-window, every single time. A backstop that fires on
// the happy path is not a backstop.
//
// It is its own constant because it is its own FACT: "how long a compaction can
// take" is not "how long to wait before replaying a prompt after an API error",
// and the two were sharing a value only because the code that needed the second
// was written first. 360s is ~1.8x the longest ever observed, so reaching it
// means the signal genuinely never came.
const COMPACTING_MAX_MS = _apiErrFast ? 300 : 360000;

// Gap between typing text and the CR that submits it. An agent TUI reads input in raw
// mode where Enter is CR (\r) — not LF (\n). How long the CR must trail the text is a
// property OF THE AGENT, so it lives in the provider registry (lib/agents.js), not here.
function submitGapMs(session) {
  if (_apiErrFast) return 10; // tests: shrink timers
  return agents.submitPolicy(sessionAgent(session)).gapMs;
}

function autoContinueEnabled() {
  // Ops/test override wins, then live config (default ON).
  if (process.env.WT_AUTO_CONTINUE_API_ERROR === '0') return false;
  if (process.env.WT_AUTO_CONTINUE_API_ERROR === '1') return true;
  return liveConfig('autoContinueOnApiError', true) === true;
}

// --- 5h usage-limit auto-resume (issues #69, #137, #138) ---------------------
// A session pinned on its account's 5-hour rate-limit window can only be revived
// once that window resets. Arm a ONE-SHOT timer that sends the SAME 'continue'
// the API-error ladder sends (via submitLine, below), AUTO_RESUME_DELAY_MS after
// the window turns over (a small buffer so the account-side counter has actually
// rolled before we retry).
//
// BOTH AGENTS REPORT THE RESET TIME (#139 corrected this comment). It was once
// true that only Codex did, and this block said so long after it stopped being
// true: Claude's status push carries `rate_limits.five_hour.resets_at` — the same
// epoch-seconds field, parsed by lib/metrics-claude.js and normalised by
// lib/metrics-common.js — so there is nothing agent-specific left here and no stub
// at POST /api/claude-status. A reader who believed the old text concluded this
// feature was dead for the majority of sessions.
//
// DEFAULT ON (#137), which is only defensible because of the gate below. #69 ran
// this OFF because it fired purely off a timestamp: "the reset elapsed and the
// session isn't `working`" cannot tell a capped session from one you finished
// with, so an idle session would be sent 'continue' and quota spent restarting
// work nobody asked for. Opt-in WAS that mitigation. Turning it on replaces it
// with a real signal rather than removing it —
//
// THE GATE: session.capBlocked, pushed by server.js (setFiveHResetAt RPC) from
// the SAME metrics both agents already publish — the 5h window's used-percentage
// at 100 with a still-future reset. The rule itself lives in lib/usage-limit.js
// so the worker's arming decision and the server's UI state cannot drift apart.
// ABSENT capBlocked means NOT blocked: an older server.js that never sends the
// field simply never arms, which is the safe direction to fail in.
// #69: resetAt + ~1 minute. The number itself lives in lib/usage-limit.js because
// server.js publishes the same instant to the UI as `resumeAt` — see the note there.
const AUTO_RESUME_DELAY_MS = usageLimit.autoResumeDelayMs(process.env);

// #147 x #138 — how long to wait before re-checking a booting agent, when the
// reset moment arrives while its composer is not up yet. See fireAutoResume for
// why that combination exists at all and why the wait is bounded.
const AUTO_RESUME_READY_RETRY_MS = process.env.WT_AUTO_RESUME_FAST === '1' ? 50 : 2000;
// Usage freeze: how often a due auto-resume looks again whether the freeze was resumed.
const AUTO_RESUME_FREEZE_RETRY_MS = process.env.WT_AUTO_RESUME_FAST === '1' ? 50 : 60000;

function autoResumeOnResetEnabled() {
  // Ops/test override wins, then live config (default ON — see docs/CONFIGURATION.md).
  // Per-SESSION opt-out is server-side (auto-resume-prefs.json): server.js expresses a
  // disabled session by pushing a null resetAt, which cancels here through the same
  // path a cleared window does. One less thing for this process to persist.
  if (process.env.WT_AUTO_RESUME_ON_RESET === '0') return false;
  if (process.env.WT_AUTO_RESUME_ON_RESET === '1') return true;
  return liveConfig('autoResumeOnReset', usageLimit.AUTO_RESUME_ON_RESET_DEFAULT) === true;
}

function isClaudeSession(session) {
  return !!(session.hookStatus
    || session.claudeSessionId
    || (session.autoCommand && /\bclaude\b/i.test(session.autoCommand)));
}

function stripAnsiForScan(s) {
  // CSI sequences (incl. SGR colour codes) wrap the error text; strip them so
  // the status code / phrase classification sees clean text.
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

// Retryable or not: the rule and the real lines it was measured on live in lib/api-error.js (#461).
const { isTransientApiError } = require('./lib/api-error');

// Declared above everything that runs while this file loads: the block below logs its failure (#920).
const log = (...args) => {
  if (process.env.WT_WORKER_QUIET) return;
  console.log(`[pty-worker ${new Date().toISOString()}]`, ...args);
};

// Write a minimal readline config that enables bracketed paste mode.
// Bash 4.4 ships with the setting available but OFF by default; this opts it
// back on without overriding the user's own .inputrc (we $include it first).
// Written once per worker process; sessions share the same file.
const _WT_INPUTRC_PATH = process.env.WT_INPUTRC_FILE || path.join(__dirname, '.wt_inputrc'); // the variable is for tests
(function _ensureInputrc() {
  try {
    const content = [
      '# Web-terminal generated — enables bracketed paste mode for this shell.',
      '# Your own ~/.inputrc is included first so your keybindings still apply.',
      '$include /etc/inputrc',
      '$include ~/.inputrc',
      'set enable-bracketed-paste on',
    ].join('\n') + '\n';
    fs.writeFileSync(_WT_INPUTRC_PATH, content, 'utf8');
  } catch (e) {
    log('warning: could not write .wt_inputrc:', e.message);
  }
})();

function buildSafeEnv() {
  if (liveConfig('passAllEnv', false)) return Object.assign({}, process.env, { TERM: 'xterm-256color', INPUTRC: _WT_INPUTRC_PATH });
  return {
    TERM: 'xterm-256color',
    INPUTRC: _WT_INPUTRC_PATH,
    HOME: process.env.USERPROFILE || os.homedir(),
    USERPROFILE: process.env.USERPROFILE,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SystemDrive: process.env.SystemDrive,
    COMSPEC: process.env.COMSPEC,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    LANG: process.env.LANG || 'en_US.UTF-8',
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    ProgramFiles: process.env.ProgramFiles,
    'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
    HOMEDRIVE: process.env.HOMEDRIVE,
    HOMEPATH: process.env.HOMEPATH,
  };
}

// --- Claude session helpers -----------------------------------------------
let _claudeHome = null;

function detectClaudeHome() {
  // Tests override via WT_CLAUDE_HOME to point at a temp dir.
  if (process.env.WT_CLAUDE_HOME) return process.env.WT_CLAUDE_HOME;
  const configured = liveConfig('claudeHome', '');
  if (configured) return configured;
  const profile = process.env.USERPROFILE || os.homedir();
  if (fs.existsSync(path.join(profile, '.claude'))) return profile;
  try {
    const usersDir = 'C:\\Users';
    for (const d of fs.readdirSync(usersDir)) {
      if (d === 'Public' || d === 'Default' || d === 'Default User' || d === 'All Users') continue;
      const candidate = path.join(usersDir, d);
      if (fs.existsSync(path.join(candidate, '.claude'))) return candidate;
    }
  } catch {}
  return profile;
}

function getClaudeProjectsDir() {
  if (!_claudeHome) _claudeHome = detectClaudeHome();
  return path.join(_claudeHome, '.claude', 'projects');
}

// Issue #16: cache per-cwd session-id detection.
//
// Before: every sessionSummary (i.e. every listSessions RPC and every event
// broadcast) called detectClaudeSessionIdFromDir, which did a full readdir +
// per-file statSync of `~/.claude/projects/<encoded-cwd>`. With dozens of
// accumulated Claude .jsonl session logs per project, cost grew linearly in
// history depth and the work was repeated on every tick.
//
// After: per-cwd cache keyed by the encoded project dir mtime. A single stat
// of the dir is cheap; when mtimeMs hasn't moved, we reuse the last answer.
// When Claude writes a new .jsonl or touches an existing one, the parent
// dir's mtime advances on all major filesystems (NTFS, ext4, APFS), so we
// invalidate naturally. Misses (dir absent) are also cached so repeated
// polls during session startup don't each stat a missing dir; the cached
// miss is invalidated the next time the dir appears (fs.statSync succeeds
// with a different mtime than the sentinel).
//
// The cache is a Map keyed by cwd (not by encoded dir) so we don't recompute
// the encoding string on every call.
//
// Test hook (WT_TEST only): __testClaudeDetectCounters RPC exposes hit/miss
// counters and can reset them. The counters wrap the readdir path so tests
// can assert "cache hit did NOT walk the dir".
const _claudeSessionIdCache = new Map(); // cwd -> { sessionId, dirMtime }
let _claudeDetectReaddirCount = 0;

// Newest .jsonl in the cwd's Claude project dir, WITH its mtime.
// Returns { sessionId, mtimeMs } or null. The mtime is what lets callers tell
// a conversation that predates a freshly-created session (a *previous* one)
// from one the session wrote itself — see ownClaudeSessionId (#23).
function detectClaudeSessionFromDir(cwd) {
  const _t0 = _LATENCY_DEBUG ? performance.now() : 0;
  const _res = _detectClaudeSessionFromDirInner(cwd);
  if (_LATENCY_DEBUG) {
    const dur = performance.now() - _t0;
    if (dur > 30) console.log(`[slow-op] ${new Date().toISOString()} detectClaudeSessionFromDir cwd=${cwd || ''} dur=${dur.toFixed(0)}ms`);
  }
  return _res;
}
// Back-compat: id only, regardless of when it was written. Callers that
// genuinely want the newest-on-disk id (e.g. rename, which tracks the forked
// jsonl Claude creates when resuming) use this.
function detectClaudeSessionIdFromDir(cwd) {
  const r = detectClaudeSessionFromDir(cwd);
  return r ? r.sessionId : null;
}
function _detectClaudeSessionFromDirInner(cwd) {
  if (!cwd) return null;
  let projectDir;
  try {
    projectDir = path.join(getClaudeProjectsDir(), claudeProjectDirName(cwd));
  } catch { return null; }

  let dirMtime;
  try {
    dirMtime = fs.statSync(projectDir).mtimeMs;
  } catch {
    // Dir doesn't exist (ENOENT) or is otherwise unreadable. Clear any stale
    // cached answer and return null. We intentionally do NOT cache the miss
    // — a single stat per call is cheap and guarantees we pick up the dir
    // the instant Claude creates it, without needing any cache-invalidation
    // signal from the spawn path.
    _claudeSessionIdCache.delete(cwd);
    return null;
  }

  const cached = _claudeSessionIdCache.get(cwd);
  if (cached && cached.dirMtime === dirMtime) {
    return cached.sessionId ? { sessionId: cached.sessionId, mtimeMs: cached.mtimeMs } : null;
  }

  // mtime changed (or first lookup) — do the full readdir.
  let sessionId = null, mtimeMs = 0;
  try {
    _claudeDetectReaddirCount++;
    const newest = fs.readdirSync(projectDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => ({ id: f.replace('.jsonl', ''), mtime: fs.statSync(path.join(projectDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)[0];
    if (newest) { sessionId = newest.id; mtimeMs = newest.mtime; }
  } catch {
    // Race: dir vanished between stat and readdir. Fall through; null is
    // a valid cacheable answer for this mtime snapshot.
  }
  _claudeSessionIdCache.set(cwd, { sessionId, mtimeMs, dirMtime });
  return sessionId ? { sessionId, mtimeMs } : null;
}

// The Claude conversation id we can PROVE belongs to THIS session:
//   1. an explicit `--resume <id>` the user put in its command, or
//   2. the newest .jsonl in the cwd — but ONLY if it was written at/after the
//      session started.
// #23 — a brand-new `claude` session opened in a folder that already holds
// older conversations must NOT adopt one of them. Before it has written its
// own .jsonl the newest file on disk is a *previous* conversation; adopting it
// made a fresh session come up "Resumed" (and auto-opened the Chat lens on the
// old transcript). Gating by the session's start time drops that pre-existing
// id, so an unknown session starts fresh; once the session's own claude writes
// its .jsonl (mtime after startedAt) detection succeeds again. Returns null
// when nothing is provably this session's own.
function ownClaudeSessionId(session) {
  const fromCmd = extractClaudeSessionIdFromCmd(session.autoCommand);
  if (fromCmd) return fromCmd;
  const found = detectClaudeSessionFromDir(session.cwd);
  if (found && found.mtimeMs >= (session.startedAt || 0)) return found.sessionId;
  return null;
}

// #924 - a whole UUID or nothing: after a bare `--resume` comes the next flag, or a prompt's next word.
const RESUME_ID_RE = /--resume\s+["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])/i;
function extractClaudeSessionIdFromCmd(cmd) {
  if (!cmd) return null;
  const match = cmd.match(RESUME_ID_RE);
  return match ? match[1] : null;
}

function loadClaudeSessionNames() {
  try { return JSON.parse(fs.readFileSync(CLAUDE_SESSION_NAMES_FILE, 'utf8')); } catch { return {}; }
}
function saveClaudeSessionNames(names) {
  const _t0 = _LATENCY_DEBUG ? performance.now() : 0;
  try { fs.writeFileSync(CLAUDE_SESSION_NAMES_FILE, JSON.stringify(names, null, 2)); } catch {}
  if (_LATENCY_DEBUG) {
    const dur = performance.now() - _t0;
    if (dur > 30) console.log(`[slow-op] ${new Date().toISOString()} saveClaudeSessionNames entries=${Object.keys(names).length} dur=${dur.toFixed(0)}ms`);
  }
}

// --- Scrollback chunk store ----------------------------------------------
// Issue #12: store scrollback as a list of chunks + running total byte length
// instead of joining to a single string on every append/read.
// Issue #13: chunks are now Buffers (bytes), not strings. See the term.onData
// handler in createSession — it normalizes PTY output to Buffer once before
// appending, and broadcastPtyOut uses the same Buffer directly (no per-
// destination Buffer.from copy).
//
// Before:
//   - scrollback: string[] plus a manually-maintained scrollbackSize int
//   - attachSession / getScrollback called scrollback.join('') on every call,
//     re-allocating the full ~1-2 MB buffer per reconnect. 5 sessions × 1 MB
//     × N reconnects is GB of alloc + GC pressure.
//
// After:
//   - scrollback: { chunks: Buffer[], totalLen: number }
//   - append is O(1) push + add; trim shifts/head-slices the oldest chunk.
//   - read does exactly one Buffer.concat + toString('utf8') per call.
//
// Note: MAX_SCROLLBACK_SIZE and .length arithmetic work identically for
// strings and Buffers (both report byte/char length; for ASCII-heavy
// terminal output they match, and for multi-byte UTF-8 the Buffer's
// byte length is the correct resource-limit metric anyway).
function newScrollback(initialChunks) {
  const sb = { chunks: [], totalLen: 0 };
  if (initialChunks && initialChunks.length) {
    for (const c of initialChunks) {
      if (c == null || c.length === 0) continue;
      // Defensive: normalize any strings (legacy on-disk format, hand-edited
      // files) to Buffers so the runtime invariant "chunks are Buffers" holds.
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8');
      sb.chunks.push(buf);
      sb.totalLen += buf.length;
    }
  }
  return sb;
}

function appendScrollback(sb, data) {
  if (data == null || data.length === 0) return;
  // Normalize strings to Buffers — term.onData already hands us Buffers, but
  // test-only __testInjectScrollback helpers and the restart banner pass
  // strings. Doing the conversion here keeps the chunk-list invariant
  // "all entries are Buffers" so concatScrollback can skip the per-chunk
  // type check on the hot read path.
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  sb.chunks.push(buf);
  sb.totalLen += buf.length;
}

function trimScrollback(sb, maxBytes) {
  while (sb.totalLen > maxBytes && sb.chunks.length > 0) {
    const head = sb.chunks[0];
    const overflow = sb.totalLen - maxBytes;
    if (head.length <= overflow) {
      // Drop the whole head chunk.
      sb.chunks.shift();
      sb.totalLen -= head.length;
    } else {
      // Head-slice: keep the tail of this chunk so totalLen lands at maxBytes.
      // Buffer.slice() returns a view (no copy) — cheap.
      sb.chunks[0] = head.slice(overflow);
      sb.totalLen -= overflow;
      break;
    }
  }
}

// Issue #13: chunks are Buffers — one Buffer.concat + UTF-8 decode per call.
// For the single-chunk case we skip the concat allocation.
function concatScrollback(sb) {
  if (sb.chunks.length === 0) return '';
  if (sb.chunks.length === 1) return sb.chunks[0].toString('utf8');
  return Buffer.concat(sb.chunks).toString('utf8');
}

// --- Persistence ----------------------------------------------------------
// #918 - the list is saved only once THIS process has read it and restored from it. Before that the
// map is empty or half full, and the `exit` handler of a worker that never got the pipe wrote that
// over the running worker's list.
let _sessionListOwned = false;
// The old list was still locked when this process gave up reading it. Each save first tries to put it
// aside; until that works nothing is saved, because the save would destroy the only copy.
let _sessionListBlocked = false;
// Records of sessions whose restore failed: kept in the file, tried again at the next start.
let _unrestored = [];

function loadSessionConfigs() {
  const { sessions: saved, safeToSave, problem } = sessionStore.loadSessionList(SESSIONS_FILE);
  if (problem) console.error(`[pty-worker] could not read sessions.json: ${problem}`);
  return { saved, safeToSave };
}

function saveSessionConfigs() {
  if (_sessionListBlocked) {
    const aside = sessionStore.putAside(SESSIONS_FILE);
    if (!aside && fs.existsSync(SESSIONS_FILE)) return;
    _sessionListBlocked = false;
    _sessionListOwned = true;
    console.error(`[pty-worker] saving sessions again; the unread list is kept as ${aside}`);
  }
  if (!_sessionListOwned) return;
  const configs = [];
  for (const [id, s] of sessions) {
    configs.push({
      id, name: s.name, cwd: s.cwd, autoCommand: s.autoCommand || '', agent: s.agent || null, claudeSessionId: s.claudeSessionId || null,
      // #69 — persisted so a cold restart re-arms the auto-resume timer from the
      // ABSOLUTE reset time (see restoreSessionsOnStartup) instead of losing it, and
      // so a window already handled before the restart is never re-fired.
      fiveHResetAt: s.fiveHResetAt || null,
      autoResumeFiredForResetAt: s.autoResumeFiredForResetAt || null,
    });
  }
  configs.push(..._unrestored.filter((c) => !sessions.has(c.id)));
  try { sessionStore.saveSessionList(SESSIONS_FILE, configs); }
  catch (e) { log('failed to save sessions.json:', e.message); }
}

// Persist scrollback to disk only when explicitly enabled in config. Off by
// default: scrollback captures everything typed into shells (including
// secrets, env dumps, SSH key paste, aws sts output, git config contents
// etc.) and plaintext-on-disk is a weak security posture. When disabled:
// - save/saveAll are no-ops
// - load returns []
// - delete is a no-op (nothing to clean)
// Existing scrollback files are left on disk — users can `rm -rf scrollback/`
// to clean them up after flipping the switch.
function _scrollbackPersistEnabled() {
  // Env var takes precedence (tests + ops override). Default: off.
  if (process.env.WT_PERSIST_SCROLLBACK === '1') return true;
  if (process.env.WT_PERSIST_SCROLLBACK === '0') return false;
  return liveConfig('persistScrollback', false) === true;
}

function saveScrollback(id, session, sync) {
  if (!_scrollbackPersistEnabled()) {
    if (session) session.dirty = false;
    return;
  }
  try {
    const file = path.join(SCROLLBACK_DIR, id + '.json');
    // Issue #12: serialize the concatenated scrollback as a single-element
    // JSON array so the on-disk format matches the legacy string[] shape
    // (loadScrollback returns an array that createSession spreads into chunks).
    // One concat per save is equivalent cost to the old string[] JSON.stringify.
    const joined = concatScrollback(session.scrollback);
    const data = JSON.stringify(joined.length > 0 ? [joined] : []);
    if (sync) fs.writeFileSync(file, data, 'utf8');
    else fs.writeFile(file, data, 'utf8', () => {});
    // Clear the dirty flag optimistically — a new chunk of PTY output
    // arriving between now and the next save will re-set it via term.onData.
    // Async write is fire-and-forget; if it fails, next tick's term.onData
    // either re-dirties the session or the data was truly empty.
    if (session) session.dirty = false;
  } catch {}
}

function loadScrollback(id) {
  if (!_scrollbackPersistEnabled()) return [];
  try {
    const file = path.join(SCROLLBACK_DIR, id + '.json');
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    // On-disk format is still a JSON array of UTF-8 strings (same shape as
    // every prior version). Issue #13 switched the in-memory chunk list to
    // Buffers; convert at load so the runtime invariant holds. Each string
    // becomes a single Buffer; the typical modern case is a one-element
    // array (per saveScrollback's single-concat write), but legacy multi-
    // chunk files still decode correctly.
    if (Array.isArray(parsed)) {
      const out = [];
      for (const entry of parsed) {
        if (typeof entry === 'string' && entry.length > 0) {
          out.push(Buffer.from(entry, 'utf8'));
        } else if (Buffer.isBuffer(entry) && entry.length > 0) {
          // Shouldn't happen via JSON.parse but tolerate.
          out.push(entry);
        }
      }
      return out;
    }
    // Defensive: if someone hand-edited the file to a bare string, accept it.
    if (typeof parsed === 'string' && parsed.length > 0) return [Buffer.from(parsed, 'utf8')];
  } catch {}
  return [];
}

function deleteScrollback(id) {
  if (!_scrollbackPersistEnabled()) return;
  try {
    const file = path.join(SCROLLBACK_DIR, id + '.json');
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {}
}

// Async save: yields to the event loop between sessions so JSON.stringify of
// large scrollbacks across many sessions doesn't block input/output/RPC.
// Used by the periodic timer, flushState RPC, and signal-based shutdown.
//
// Issue #10: when `force` is false (the periodic path), skip sessions whose
// scrollback is unchanged since their last save. When `force` is true
// (flushState, shutdown), save every session regardless — that matters for
// correctness on restart, because saveAllScrollbackSync in process.on('exit')
// needs to be able to write everything if a sync flush was somehow missed.
async function saveAllScrollback(sync, force) {
  if (!_scrollbackPersistEnabled()) return;
  const _t0 = _LATENCY_DEBUG ? performance.now() : 0;
  // Snapshot entries so concurrent session mutation during await points
  // doesn't trip the iterator. A session deleted mid-loop will still get
  // its stale scrollback written — harmless; the next tick overwrites or
  // deleteScrollback cleans up.
  const entries = Array.from(sessions);
  let writtenCount = 0;
  for (let i = 0; i < entries.length; i++) {
    const [id, session] = entries[i];
    if (force || session.dirty) {
      const _tSess = _LATENCY_DEBUG ? performance.now() : 0;
      saveScrollback(id, session, sync);
      writtenCount++;
      if (_LATENCY_DEBUG) {
        const d = performance.now() - _tSess;
        if (d > 30) console.log(`[slow-op] ${new Date().toISOString()} saveScrollback[${id.substring(0,8)}] sync=${!!sync} bytes=${session.scrollback.totalLen} dur=${d.toFixed(0)}ms`);
      }
    }
    // Yield after each session except the last to release the event loop.
    if (i < entries.length - 1) {
      await new Promise(r => setImmediate(r));
    }
  }
  if (_LATENCY_DEBUG) {
    const dur = performance.now() - _t0;
    if (dur > 30) console.log(`[slow-op] ${new Date().toISOString()} saveAllScrollback sync=${!!sync} force=${!!force} sessions=${entries.length} written=${writtenCount} dur=${dur.toFixed(0)}ms`);
  }
}

// Synchronous-only save — for the `process.on('exit')` handler, which runs
// after the event loop has stopped and cannot await. Normal shutdown paths
// already flushed via the async version; this is a last-resort safety net.
// Always saves every session (force=true semantics) — we can't risk losing
// scrollback on final exit.
function saveAllScrollbackSync() {
  if (!_scrollbackPersistEnabled()) return;
  for (const [id, session] of sessions) saveScrollback(id, session, true);
}

// --- Session map ----------------------------------------------------------
const sessions = new Map();
const attachedConnections = new Set(); // currently-connected web.js connections (for event push)

// Per-connection subscription map: conn -> Map<sessionId, refCount>
// refCount allows the same web.js connection to attach to the same session
// multiple times (one WS client per attach) and only stop forwarding when
// the last reference is detached.
const connSubs = new WeakMap();

function getSubs(conn) {
  let subs = connSubs.get(conn);
  if (!subs) { subs = new Map(); connSubs.set(conn, subs); }
  return subs;
}

function subscribeConn(conn, sessionId) {
  const subs = getSubs(conn);
  subs.set(sessionId, (subs.get(sessionId) || 0) + 1);
}

function unsubscribeConn(conn, sessionId) {
  const subs = connSubs.get(conn);
  if (!subs) return;
  const next = (subs.get(sessionId) || 0) - 1;
  if (next <= 0) subs.delete(sessionId);
  else subs.set(sessionId, next);
}

function broadcastEvent(event, params) {
  const frame = ipc.encodeJson({ event, params });
  for (const conn of attachedConnections) {
    try { conn.send(frame); } catch {}
  }
}

// --- API-error detection + auto-continue (see constants block up top) ------

// Per-PTY-chunk sniff. Hot path: a single Buffer.includes() memmem when not
// already flagged; the toString + regex only runs on the rare chunk that
// actually carries "API Error". Gated to Claude sessions so a logfile that
// happens to contain the phrase in a plain shell doesn't trip it.
function detectApiErrorInOutput(session, buf) {
  if (session.apiError) return;            // already flagged — wait for clear
  if (!isClaudeSession(session)) return;
  if (!buf.includes(API_ERROR_NEEDLE)) return;
  const text = stripAnsiForScan(buf.toString('utf8'));
  const m = /API Error[^\n\r]*/.exec(text);
  if (!m) return;
  markApiError(session, m[0].trim().slice(0, 200));
}

// --- The 5h cap PROMPT (#138) ----------------------------------------------
// Claude does not fall idle at the cap — it blocks on a selector offering "Stop and
// wait for limit to reset" / "Upgrade your plan". See lib/agents.js
// `usageLimitPrompt` for the captured render and why the answer is a digit.
//
// Two jobs, and the second is the one that makes this more than cosmetic:
//   1. It is the DEFINITIVE cap signal. A percentage lets us infer a block; this IS
//      one. session.limitPromptAt therefore arms the auto-resume timer on its own,
//      without waiting for server.js to agree from metrics.
//   2. Nobody is there to answer it. An unattended session would sit on that
//      question indefinitely — not capped-then-recovering, just stuck — so we pick
//      the option that means "wait", which is what the user wants and the only one
//      of the three that does not spend money.
//
// Cooldown, not a one-shot: the TUI repaints, so the same prompt can cross several
// chunks, and answering it three times would send stray digits into the composer
// once it closes. Long enough to cover a repaint storm, short enough that a genuine
// second cap event in the same session is still answered.
const LIMIT_PROMPT_COOLDOWN_MS = process.env.WT_API_ERROR_FAST === '1' ? 100 : 30000;

// Enough tail to hold the longest option line across a read boundary. The prompt is
// a menu, not a stream, so a few hundred bytes is generous.
const LIMIT_PROMPT_CARRY = 512;

function detectUsageLimitPromptInOutput(session, buf) {
  const cfg = agents.usageLimitPromptFor(sessionAgent(session));
  if (!cfg) return; // a plain shell / unknown agent never types on our behalf
  const now = Date.now();
  if (session._limitPromptAnsweredAt && now - session._limitPromptAnsweredAt < LIMIT_PROMPT_COOLDOWN_MS) return;
  // Carry a tail across chunks, like lib/osc9-notify.js does for its sequences. A PTY
  // read boundary falls wherever the kernel put it, so the option line can arrive
  // split in two; matching only within one chunk would miss it. Relying on the TUI to
  // repaint is an assumption, not a guarantee - and a missed cap prompt is a session
  // that hangs on a question nobody answers, which is the whole failure being fixed.
  const chunk = stripAnsiForScan(buf.toString('utf8'));
  const text = (session._limitPromptCarry || '') + chunk;
  session._limitPromptCarry = text.slice(-LIMIT_PROMPT_CARRY);
  // The whole rule is pure and lives in lib/usage-limit.js: the sentence must be a
  // rendered option line with a sibling option beside it, and the answer is the
  // number that line itself carries. A bare `cfg.pattern.test` here made THIS REPO'S
  // OWN SOURCE a trigger phrase — see matchUsageLimitPrompt for what that cost.
  const answer = usageLimit.matchUsageLimitPrompt(text, cfg);
  if (!answer) return;
  session._limitPromptCarry = ''; // consumed - never match the same bytes twice
  session._limitPromptAnsweredAt = now;
  // The cap is now OBSERVED, not inferred — this alone is enough to arm.
  session.limitPromptAt = now;
  log(`usage-limit: "${session.name}" (${session.id}) hit the 5h cap prompt — answering ${JSON.stringify(answer)} (stop and wait)`);
  try { termWrite(session, answer); }
  catch (e) { log(`usage-limit: answer write failed: ${e.message}`); }
  broadcastEvent('usageLimitPrompt', { id: session.id, name: session.name, answered: answer });
  armAutoResumeTimer(session);
}

// #228 — the detector above has NEVER matched in production. `usage-limit:` appears
// zero times in this fleet's worker log, which spans 2026-04-19 to 2026-09-11 and
// contains all three real 5h cap events; every arming came from the metrics route.
// Nobody knows whether the selector stopped being rendered, stopped surviving
// stripAnsiForScan, stopped satisfying MENU_OPTION_LINE's sibling rule, or was
// simply never drawn - and an absence cannot tell them apart.
//
// So write down what the terminal was showing at the one moment that state is
// entered. INSTRUMENTATION: no timer, no status, no broadcast, no keystroke; the
// rules and the reasoning are in lib/cap-sample.js and the matcher it runs is read
// and discarded. `matchUsageLimitPrompt` and `MENU_OPTION_LINE` are untouched -
// loosening them is the one fix #228 rules out, because a loosened matcher makes
// this repo's own source type a digit into a live composer.
//
// Gated on the agent DECLARING a cap selector, exactly as the detector is: an agent
// with no captured render has no absence to explain, and sampling a plain shell
// would be log volume and leak surface bought for nothing.
function logCapTailSample(session) {
  const cfg = agents.usageLimitPromptFor(sessionAgent(session));
  if (!cfg) return;
  const now = Date.now();
  if (!capSample.shouldSampleCapTail(session._capSampleAt, now)) return;
  session._capSampleAt = now;
  try {
    const raw = concatScrollback(session.scrollback).slice(-capSample.CAP_RAW_CHARS);
    const d = capSample.describeCapTail(raw, stripAnsiForScan(raw), cfg);
    log(`cap-sample: "${session.name}" (${session.id}) cap-blocked by metrics, no prompt sighting`
      + ` - scrollback=${session.scrollback.totalLen}b raw=${d.rawChars}c stripped=${d.strippedChars}c`
      + ` sentence(raw=${d.sentenceInRaw} stripped=${d.sentenceInStripped})`
      + ` optionLines=${d.optionLines} matcher=${JSON.stringify(d.matcherAnswer)}`
      + ` window=${d.anchored ? 'sentence' : 'tail'} lines=${d.lines.length}`);
    // One log call per line, each carrying the same prefix AND the session's id, so
    // a later grep for `cap-sample` returns the summary AND the sample rather than a
    // header whose body was split off by whatever the monitor does with embedded
    // newlines. The id is not decoration: an account's sessions all cap at the same
    // instant (three did on 2026-08-28), so bodies interleave, and an unattributable
    // body is a sample nobody can read. Short form, as _slowOpLog uses.
    // `opt` is MENU_OPTION_LINE's own verdict on that line, measured before the
    // redaction erased the caret and the box rules it would have been read from.
    const tag = session.id.slice(0, 8);
    for (const ln of d.lines) log(`cap-sample| ${tag} ${ln.opt ? 'OPT' : '   '} ${String(ln.len).padStart(4)} ${ln.text}`);
  } catch (e) {
    log(`cap-sample: "${session.name}" (${session.id}) failed: ${e.message}`);
  }
}

// #461 - did the error CUT the agent's turn? The sniff matches "API Error" anywhere in the
// PTY stream, so a line is only a sighting: a session echoing the phrase (a test file, an
// issue text, a redraw of an old error) prints it too. A turn the error really ended was
// running when the line appeared (status working) and has had no Stop since - Claude fires
// none for it, and goes idle on its Notification about a minute later. An Esc clears the
// mark (noteInterrupt), so a turn the user stopped is never one.
function apiErrorCutTurn(session) {
  return Boolean(session.apiError && session._apiErrorWhileWorking && Number.isFinite(session.lastApiErrorAt)
    && !(session.lastTurnEndAt >= session.lastApiErrorAt));
}

function markApiError(session, line) {
  const transient = isTransientApiError(line);
  session.apiError = true;
  session.apiErrorText = line;
  session.lastApiErrorAt = Date.now();
  session._apiErrorTransient = transient;
  session._apiErrorWhileWorking = session.status === 'working';
  log(`api-error: "${session.name}" (${session.id}) ${transient ? 'transient' : 'non-transient'}: ${line}`);
  broadcastEvent('apiError', { id: session.id, name: session.name, apiError: true, text: line, transient });
  // #461 - the ladder no longer starts here: it starts when the agent goes idle on the turn
  // the error cut (applyIdle). Started on the sighting, any 5 s gap between hooks typed
  // `continue` into a session that had only SHOWN the phrase while working.
}

// #461 - called from applyIdle: the agent stopped without a Stop. If a transient error cut
// the turn it just left, walk the ladder.
function maybeStartApiErrorLadder(session, event) {
  if (event === 'Stop' || !session._apiErrorTransient || !apiErrorCutTurn(session)) return;
  if (session._autoContinueTimer) return; // already walking
  scheduleAutoContinue(session);
}

// Clears the highlight (called when Claude next starts working — a retry, ours
// or the user's). Cancels a pending auto-continue timer but deliberately does
// NOT reset the attempt counter: a brief working blip between two overload
// errors must stay in the same episode, else the ladder loops forever. The
// counter only resets on a successful Stop (#461, scheduleAutoContinue).
function clearApiError(session) {
  if (session._autoContinueTimer) { clearTimeout(session._autoContinueTimer); session._autoContinueTimer = null; }
  if (!session.apiError) return false;
  session.apiError = false;
  session.apiErrorText = '';
  log(`api-error: "${session.name}" (${session.id}) cleared`);
  broadcastEvent('apiError', { id: session.id, name: session.name, apiError: false, text: '', cleared: true });
  return true;
}

function scheduleAutoContinue(session) {
  if (!autoContinueEnabled()) return;
  const now = Date.now();
  if (!session._lastAutoContinueAt || session._lastSuccessfulStopAt > session._lastAutoContinueAt) {
    session.autoContinueCount = 0; // fresh episode: a turn succeeded since our last action
  }
  const count = session.autoContinueCount || 0;
  if (count >= API_ERROR_MAX_ATTEMPTS) {
    log(`api-error: "${session.name}" exhausted ${API_ERROR_MAX_ATTEMPTS} auto-continue attempts; leaving highlighted`);
    return;
  }
  const attempt = count + 1;
  session.autoContinueCount = attempt;
  session._lastAutoContinueAt = now;
  const delay = API_ERROR_BACKOFF_MS[Math.min(attempt - 1, API_ERROR_BACKOFF_MS.length - 1)];
  if (session._autoContinueTimer) clearTimeout(session._autoContinueTimer);
  session._autoContinueTimer = setTimeout(() => {
    session._autoContinueTimer = null;
    const s = sessions.get(session.id);
    if (!s) return;
    // #461 - re-read at fire time: a Stop, a resumed turn or an Esc in the backoff means the
    // turn is no longer one the error cut, and nothing may be typed.
    if (s.status !== 'idle' || !apiErrorCutTurn(s)) {
      log(`api-error: "${s.name}" auto attempt ${attempt} skipped - the turn is no longer cut (status ${s.status})`);
      return;
    }
    // Usage freeze: a continue or a /compact restarts spending on a machine paused for it.
    // The error stays highlighted; after the resume the check-in's api-error reading (#461) asks it.
    if (usageFreeze.isFrozen()) {
      log(`api-error: "${s.name}" auto attempt ${attempt} skipped - usage freeze on this machine`);
      return;
    }
    if (attempt >= API_ERROR_COMPACT_ATTEMPT) {
      // Failed twice — shrink context with /compact, then replay the last
      // prompt once Claude settles (idle hook or fallback timer).
      try { submitLine(s, '/compact'); } catch (e) { log(`api-error: /compact write failed: ${e.message}`); return; }
      log(`api-error: "${s.name}" auto attempt ${attempt}/${API_ERROR_MAX_ATTEMPTS}: sent /compact`);
      armCompactReplay(s);
      s._awaitCompactStop = true; // #461 - its Stop is not a successful turn
      setCompacting(s, 'auto-recovery'); // #65 — same indicator as a user's own /compact
      broadcastEvent('apiError', { id: s.id, name: s.name, apiError: true, text: s.apiErrorText || '', transient: true, autoContinue: attempt, action: 'compact' });
    } else {
      try { submitLine(s, 'continue'); } catch (e) { log(`api-error: continue write failed: ${e.message}`); return; }
      log(`api-error: "${s.name}" auto attempt ${attempt}/${API_ERROR_MAX_ATTEMPTS}: sent continue`);
      broadcastEvent('apiError', { id: s.id, name: s.name, apiError: true, text: s.apiErrorText || '', transient: true, autoContinue: attempt, action: 'continue' });
    }
  }, delay);
  if (typeof session._autoContinueTimer.unref === 'function') session._autoContinueTimer.unref();
}

function armCompactReplay(session) {
  const text = (session.lastPrompt && session.lastPrompt.trim()) ? session.lastPrompt : 'continue';
  session._compactReplay = { text, setAt: Date.now() };
  if (session._compactReplayTimer) clearTimeout(session._compactReplayTimer);
  session._compactReplayTimer = setTimeout(() => doCompactReplay(session, 'timeout'), API_ERROR_COMPACT_FALLBACK_MS);
  if (typeof session._compactReplayTimer.unref === 'function') session._compactReplayTimer.unref();
}

// #931 - the person is back (a key, an Esc, a prompt of their own): the words we were about to send
// again would join their line, or repeat an order they have just replaced.
function cancelCompactReplay(session, why) {
  if (session._compactReplayTimer) { clearTimeout(session._compactReplayTimer); session._compactReplayTimer = null; }
  if (!session._compactReplay) return;
  session._compactReplay = null;
  log(`api-error: "${session.name}" compact-replay cancelled - ${why}`);
}

function doCompactReplay(session, reason) {
  const s = sessions.get(session.id);
  if (!s || !s._compactReplay) return;
  const { text } = s._compactReplay;
  s._compactReplay = null;
  if (s._compactReplayTimer) { clearTimeout(s._compactReplayTimer); s._compactReplayTimer = null; }
  if (usageFreeze.isFrozen()) { log(`api-error: "${s.name}" compact-replay (${reason}) skipped - usage freeze on this machine`); return; }
  writePromptToTerm(s, text);
  log(`api-error: "${s.name}" compact-replay (${reason}): ${text.slice(0, 80)}`);
  broadcastEvent('apiError', { id: s.id, name: s.name, apiError: !!s.apiError, text: s.apiErrorText || '', autoContinue: API_ERROR_COMPACT_ATTEMPT, action: 'replay-prompt', replayText: text.slice(0, 200) });
}

// --- 5h usage-limit auto-resume timer (issue #69) ---------------------------
// session.fiveHResetAt (ms-epoch | null) arrives via the setFiveHResetAt RPC —
// server.js calls it whenever sessionMetrics() learns a value (Codex transcript
// read today; Claude's stub always sends null, a no-op here). session.
// autoResumeFiredForResetAt is the LAST resetAt this session already acted on,
// so a window can only ever fire once — comparing against the current
// fiveHResetAt is what makes a genuinely NEW window (Codex reports a fresh
// resets_at once the old one passes) re-arm automatically. Both fields are
// persisted (saveSessionConfigs/restoreSessionsOnStartup) so a cold restart
// re-arms from the ABSOLUTE deadline instead of losing it.

// Cancel any armed timer without touching autoResumeFiredForResetAt — used on
// user activity / Esc / a new UserPromptSubmit (same call sites clearApiError
// uses, see handleHook and noteInterrupt): the user is back, so whatever we were
// about to say is now stale. This does NOT consume the window — if the session
// goes quiet again before it resets, a later setFiveHResetAt/restore can still
// re-arm it.
function cancelAutoResume(session) {
  if (session._autoResumeTimer) { clearTimeout(session._autoResumeTimer); session._autoResumeTimer = null; }
}

// #138 - the user is demonstrably back (Esc on a turn, a new prompt submitted), so a
// cap prompt we saw earlier is no longer evidence of anything: they have dealt with
// it, or moved on.
//
// This latch MUST be cleared here and not only when a resume fires. It is a
// STANDALONE arming reason, so leaving it set meant a later window - a NEW resetAt
// arriving hours afterwards, with the account no longer capped - re-armed on it and
// typed `continue` into a session the user had finished with. That is precisely the
// harm the gate exists to prevent, reintroduced by the gate's own memory. Metrics
// re-establish a genuine block within a poll if the session really is still capped.
function clearObservedCapBlock(session) {
  if (session.limitPromptAt) session.limitPromptAt = null;
  session._limitPromptAnsweredAt = 0; // a fresh prompt must be answerable at once
}

// (Re-)arm the one-shot reset timer from session.fiveHResetAt. Safe to call any
// time fiveHResetAt might have changed (the RPC handler, session restore) — a
// no-op when the feature is off, resetAt is unknown, or this window is already
// handled. Arms from the ABSOLUTE fireAt (resetAt + AUTO_RESUME_DELAY_MS): if
// that has already passed — e.g. the worker was down across the reset — this
// fires almost immediately on the next call rather than silently dropping the
// catch-up action.
function armAutoResumeTimer(session) {
  cancelAutoResume(session);
  if (!autoResumeOnResetEnabled()) return;
  // #138 — a reset time is a SCHEDULE, not a diagnosis. Arm only for a session
  // observed to be blocked on the cap. TWO independent sources, either sufficient:
  // the cap PROMPT this worker saw and answered itself (definitive), or server.js's
  // metrics derivation pushed with the timestamp (lib/usage-limit.js). Neither =>
  // not blocked, which is also what an older server.js that sends no flag yields.
  // #138 - only an agent whose capped state we have actually captured may arm.
  // Codex loads its usage metrics and shows the wait badge, but nothing types
  // into it until someone has seen what its own cap looks like.
  if (!agents.armsAutoResume(sessionAgent(session))) return;
  // #137 — the per-session opt-out, pushed as its own field by setFiveHResetAt.
  // Checked HERE rather than encoded as a null reset time: refusing to arm must not
  // cost the schedule, or re-enabling has nothing left to arm from.
  if (session.autoResumeEnabled === false) return;
  if (session.capBlocked !== true && !session.limitPromptAt) return;
  const resetAt = session.fiveHResetAt;
  if (typeof resetAt !== 'number' || !isFinite(resetAt) || resetAt <= 0) return;
  if (session.autoResumeFiredForResetAt === resetAt) return; // one-shot: already handled
  const fireAt = resetAt + AUTO_RESUME_DELAY_MS;
  const delay = Math.max(0, fireAt - Date.now());
  scheduleAutoResume(session, resetAt, fireAt, delay);
  log(`auto-resume: "${session.name}" (${session.id}) armed for ${new Date(fireAt).toISOString()} (in ${Math.round(delay / 1000)}s)`);
}

// The ONE place an auto-resume timer is created - the arm above and the boot deferral
// below both go through it. It hangs the fire function and its due time on the timer
// object itself, so they live and die with `session._autoResumeTimer` and need no
// cancel of their own: that is what lets the test-only `__testAutoResumeDue` RPC bring
// an armed timer due NOW (#268), instead of a spec betting a wall-clock window across
// two processes that the timer has, or has not yet, fired.
function scheduleAutoResume(session, resetAt, fireAt, delay) {
  const fire = () => fireAutoResume(session, resetAt);
  const timer = setTimeout(fire, delay);
  timer._wtFire = fire;
  timer._wtFireAt = fireAt;
  if (typeof timer.unref === 'function') timer.unref();
  session._autoResumeTimer = timer;
}

function fireAutoResume(session, resetAt) {
  session._autoResumeTimer = null;
  const s = sessions.get(session.id);
  if (!s) return;
  // Re-check at fire time, not just at arm time: this wait can be hours long, so
  // the config can flip, or a fresher resetAt can supersede this one, before it
  // elapses. A superseding resetAt already re-armed via armAutoResumeTimer, so
  // this stale timer (its closure still holds the OLD resetAt) must stand down.
  if (!autoResumeOnResetEnabled() || s.fiveHResetAt !== resetAt) return;
  // #147 — the agent has to EXIST before anything is typed at it. This is the one
  // worker-originated write that can land on a BOOTING session: armAutoResumeTimer
  // runs on the restore path with delay Math.max(0, fireAt - Date.now()), which is
  // ZERO for a window that turned over while the worker was down — so a cold
  // restart of a capped session re-arms and fires while `claude --resume <id>` is
  // still starting, and `claude --resume` boots SLOWER than a cold start. `continue`
  // would land on bash: #147 exactly, caused by the feature meant to rescue the
  // session. The `status === 'working'` guard below cannot cover it — a booting
  // session is not working.
  //
  // DEFER, never skip: the window is real and the session still needs its nudge, so
  // this re-arms instead of standing down. Checked BEFORE autoResumeFiredForResetAt
  // is consumed, because a consumed one-shot is exactly what armAutoResumeTimer
  // refuses to re-arm on. The wait is bounded by #147's own 45s ceiling
  // (armReadyFallback, armed for EVERY session at spawn), so this cannot spin
  // forever; and it rides session._autoResumeTimer, so a dead PTY or a user who
  // came back cancels it through cancelAutoResume like any other armed resume.
  if (s._ready && !s._ready.ready) {
    if (s._autoResumeDeferredFor !== resetAt) {
      s._autoResumeDeferredFor = resetAt;
      log(`auto-resume: "${s.name}" (${s.id}) reset window passed but the agent is still starting — waiting for its composer`);
    }
    scheduleAutoResume(s, resetAt, Date.now() + AUTO_RESUME_READY_RETRY_MS, AUTO_RESUME_READY_RETRY_MS);
    return;
  }
  // Usage freeze: likewise DEFER, never skip, and before the one-shot is consumed - the window
  // still needs its nudge once the freeze is resumed, and the timer still rides
  // session._autoResumeTimer, so a returning user or a dead PTY cancels it as before.
  if (usageFreeze.isFrozen()) {
    if (s._autoResumeFrozenFor !== resetAt) {
      s._autoResumeFrozenFor = resetAt;
      log(`auto-resume: "${s.name}" (${s.id}) reset window passed but this machine is under a usage freeze - waiting for resume`);
    }
    scheduleAutoResume(s, resetAt, Date.now() + AUTO_RESUME_FREEZE_RETRY_MS, AUTO_RESUME_FREEZE_RETRY_MS);
    return;
  }
  s._autoResumeFrozenFor = null;
  s._autoResumeDeferredFor = null;
  s.autoResumeFiredForResetAt = resetAt; // one-shot: consumed whether or not we act below
  saveSessionConfigs();
  // #138 — re-checked at FIRE time, not only at arm time. The wait is hours long,
  // and the block can lift on its own in that window (the user resumed the session
  // by hand, or the quota freed up early): server.js keeps pushing, so capBlocked
  // going false here means the reason we armed no longer holds.
  if (s.capBlocked !== true && !s.limitPromptAt) {
    log(`auto-resume: "${s.name}" (${s.id}) reset window passed but session is no longer cap-blocked — skipped`);
    return;
  }
  // Kept alongside the cap check, not replaced by it: they refuse for different
  // reasons. capBlocked says the quota was spent; this says the session is visibly
  // mid-turn right now, in which case it needs no nudge whatever the quota says.
  if (s.status === 'working') {
    log(`auto-resume: "${s.name}" (${s.id}) reset window passed but session is working — skipped`);
    return;
  }
  // #364 - the session already did something once its window turned over, so it HAS
  // been resumed - by Claude's own auto-continue, or by a human who came back inside
  // the settle minute - and `continue` now would be typed into an answered turn. Not
  // deferring to the native one in advance: whether it is enabled is not observable
  // from here, and this asks only what DID happen. Kept apart from the `working` check
  // above for the same reason that one is kept apart from the cap check: that one needs
  // the turn to be live right now, this one is true after it has ended.
  //
  // WHAT THIS DOES NOT COVER: #231's PRE-reset case (a 99.5% window that rounds to 100,
  // a prompt that ran normally BEFORE the reset). That work is older than the reset, so
  // it is indistinguishable here from a cap-refused prompt or a spent allowance, and
  // both of those still need the resume. It needs its own measurement.
  //
  // The one-shot is already consumed above, so a skip here is final for this window -
  // the same as the two skips before it.
  if (usageLimit.workedSinceReset({ lastWorkAt: s._lastWorkAt, resetAt })) {
    log(`auto-resume: "${s.name}" (${s.id}) reset window passed but the session already worked since the reset (${new Date(s._lastWorkAt).toISOString()}) — skipped`);
    return;
  }
  // Cleared only on the path that actually acts. It used to be cleared above the
  // `working` check, which threw the observation away on a fire that then declined
  // to type — and since the one-shot is already consumed by then, that window had
  // nothing left to re-arm on: the sighting AND the schedule were both spent for a
  // resume that never happened.
  s.limitPromptAt = null; // this window's observation is spent along with the one-shot
  try { submitLine(s, 'continue'); } catch (e) { log(`auto-resume: continue write failed: ${e.message}`); return; }
  log(`auto-resume: "${s.name}" (${s.id}) sent continue after 5h reset (${new Date(resetAt).toISOString()})`);
  broadcastEvent('autoResume', { id: s.id, name: s.name, resetAt });
}

// #65 — unified "compacting" indicator so the chat lens can show a
// "Compacting conversation…" state regardless of trigger: a user's own
// /compact (PreCompact hook, source 'hook') or our own auto-recovery /compact
// (source 'auto-recovery', above). ONE field (session.compacting), read by
// sessionSummary() and pushed live over the 'compacting' broadcast — no
// per-source duplicate state. Reuses the same fallback pattern/constant as
// armCompactReplay: a /compact that never settles (no idle hook arrives)
// still clears the indicator instead of sticking forever.
function setCompacting(session, source) {
  session.compacting = { since: Date.now(), source };
  if (session._compactingFallbackTimer) clearTimeout(session._compactingFallbackTimer);
  session._compactingFallbackTimer = setTimeout(() => clearCompacting(session, 'timeout'), COMPACTING_MAX_MS);
  if (typeof session._compactingFallbackTimer.unref === 'function') session._compactingFallbackTimer.unref();
  log(`compacting: "${session.name}" (${session.id}) started (${source})`);
  broadcastEvent('compacting', { id: session.id, compacting: true, since: session.compacting.since });
}

// Idempotent — clearing an already-clear session is a no-op (no broadcast).
function clearCompacting(session, reason) {
  if (session._compactingFallbackTimer) { clearTimeout(session._compactingFallbackTimer); session._compactingFallbackTimer = null; }
  if (!session.compacting) return;
  session.compacting = null;
  log(`compacting: "${session.name}" (${session.id}) cleared (${reason})`);
  broadcastEvent('compacting', { id: session.id, compacting: false, since: null });
}

// Low-level write to a session's PTY. Mirrors the write into a per-session
// buffer under WT_TEST so specs can assert the exact bytes we send to the agent
// (CR-vs-LF is the difference between "submitted" and "stuck in the box").
//
// `trackAs` overrides ONLY what the #179 line tracker is fed, never what is written.
// #213 wraps a long plain-text submit in bracketed paste, and the tracker DROPS paste
// bodies on purpose (a paste is normally a file PATH — the images-only submit). Here the
// paste IS the typing, so feeding it the raw text is the more accurate answer, not merely
// the backward-compatible one: without it a >512-char `/`-line arriving as one frame reads
// as an empty line, `isCommand` flips true -> false, and the submit watch ARMS on a slash
// command — the false-alarm direction shouldWatchSubmit's own gate exists to forbid.
// `_pasteClosedAt` deliberately still reads the REAL wire bytes: the TUI's burst detector
// sees what we actually wrote, so tracked state must match the wire, not the intent.
function termWrite(session, data, trackAs) {
  if (process.env.WT_TEST) (session._testWrites || (session._testWrites = [])).push(data);
  // The one place every byte destined for this PTY passes through, so the one place that
  // can know whether a paste is still open to a CR arriving behind it. Stamped here rather
  // than in deliver() because the TUI does not care WHO wrote the close — a worker-side
  // paste (a replayed prompt) shades a client's next CR exactly as a client paste does.
  session._pasteClosedAt = endsBracketedPaste(data) ? Date.now() : null;
  // #179 — and the one place that can accumulate the LINE the TUI is holding, which
  // decides whether a submit is a prompt or a slash command. Fed here rather than at
  // deliver() because a live `/`-line is streamed as you type and its submit frame can
  // be a bare CR: the frame alone cannot tell the two apart, the accumulated line can.
  if (session._submitLine) session._submitLine.push(trackAs === undefined ? data : trackAs);
  // #844 - a line entered, or Ctrl-C / Ctrl-D: with no hook to say what became of it, the agent may be
  // mid-turn, at a dialog, or gone. The session no longer counts as sitting at an untouched composer.
  if (session._ready && session._ready.ready && /[\r\n\x03\x04]/.test(String(data))) session._composerUsed = true;
  session.term.write(data);
}

// Is the last thing written to this PTY still able to swallow a lone submit CR? True only
// just after a bracketed-paste close: the agent's own gap is the window the registry
// already declares to be long enough for a CR to read as Enter, so anything older than
// that is, by that same measurement, safely separate.
function pasteStillOpenToCr(session) {
  if (!session._pasteClosedAt) return false;
  return Date.now() - session._pasteClosedAt < submitGapMs(session);
}

// Submit a single line to an agent's interactive TUI. The TUI reads its input box
// in raw mode where the Enter/submit key is CR (\r) — NOT LF (\n): sending \n
// just leaves the text sitting unsubmitted (the bug that silently broke
// auto-continue). Type the text, then send the CR on the agent's delay so the TUI
// has ingested the text — and doesn't treat the burst as a paste — before Enter.
function submitLine(session, text) {
  termWrite(session, text); // may throw → caller's try/catch decides
  const t = setTimeout(() => { try { termWrite(session, '\r'); } catch (e) { log(`api-error: submit CR failed: ${e.message}`); } }, submitGapMs(session));
  if (typeof t.unref === 'function') t.unref();
}

// Submit text to an agent's TUI. Multi-line prompts go through bracketed paste so
// embedded newlines don't submit early; a trailing CR then sends it. Single
// lines go through submitLine (text + CR).
//
// #213 — the SECOND home of the predicate that broke the compose bar, found by reading
// rather than by a report. `text.includes('\n')` was the whole test here too, so an
// api-error replay of a long DICTATED prompt (no newline) was written raw and lost its
// first 1024 characters exactly as a typed one did. Worse here, in fact: this fires
// automatically, with nobody watching, and the text it replays is the user's own last
// prompt. bracketLongBody is the one owner of "is this body long enough to declare" —
// it returns null for a multi-line body (which carries LF), so the branch below still
// owns that case and nothing is double-wrapped.
function writePromptToTerm(session, text) {
  try {
    const declared = bracketLongBody(text, agents.submitPolicy(sessionAgent(session)).bracketAbove);
    if (declared || text.includes('\n')) {
      termWrite(session, declared || ('\x1b[200~' + text + '\x1b[201~'));
      const t = setTimeout(() => { try { termWrite(session, '\r'); } catch {} }, submitGapMs(session));
      if (typeof t.unref === 'function') t.unref();
    } else {
      submitLine(session, text);
    }
  } catch (e) { log(`api-error: prompt replay write failed: ${e.message}`); }
}

// Deliver a keystroke frame from a client to the PTY.
//
// For an agent whose TUI folds a whole read into a paste (Codex — see
// lib/submit-frames.js), a frame like `hello\r` never submits: the CR becomes a newline
// in its composer. Hold the CR back and write it alone, submitGapMs later. Frames that
// arrive during that gap queue behind it, so input order is preserved.
//
// An agent whose TUI does NOT fold a read into a paste takes the untouched single
// write. Every agent we ship does fold one, so in practice every submit is split — see
// the measurements on `claude.submit` in lib/agents.js.
function writeUserInput(session, data) {
  // #461 - someone is typing: a pending auto-continue would be appended to their line. A terminal's
  // own replies are not typing: just looking at the session sends them (#931).
  const typed = !isTerminalReply(data);
  if (typed) cancelCompactReplay(session, 'input arrived');
  if (typed && session._autoContinueTimer) { clearTimeout(session._autoContinueTimer); session._autoContinueTimer = null; log(`api-error: "${session.name}" auto-continue cancelled - input arrived`); }
  queueInput(session, data);
}

// Write a frame now, or behind the submit whose CR is still being withheld.
function queueInput(session, data) {
  if (!agents.submitPolicy(sessionAgent(session)).crBurstsAsPaste) {
    deliver(session, data);
    return;
  }
  if (session._submitTimer) { (session._inputQueue || (session._inputQueue = [])).push(data); return; }
  _writeFrame(session, data);
}

// The ONE point where a frame from a CLIENT reaches the PTY — whether it went straight
// through or waited its turn in the queue. Status is read off the bytes here, at DELIVERY,
// never at arrival: a frame that lands mid-gap is held back (see writeUserInput), and
// reporting an interrupt the PTY has not been given yet would show idle for up to gapMs
// while the withheld CR was still about to submit. The worker's own writes (auto-command,
// api-error replay) go through termWrite directly and are never mistaken for a keypress.
function deliver(session, data, trackAs) {
  noteInterrupt(session, data);   // the REAL bytes — an interrupt is a byte on the wire
  termWrite(session, data, trackAs);
}

// #55 §6 — Esc ends the turn, and the worker is the only component that can know.
//
// Status here is otherwise driven entirely by Claude's hooks, and Claude fires NO hook on a
// user interrupt (Stop does not run when a turn is cancelled). So an interrupted session kept
// reporting "Claude is working" until correctStaleStatus flipped it — five minutes later, and
// only once BOTH the hook clock and the output clock had gone quiet — while the terminal lens
// plainly showed an idle agent.
//
// The signal was always here: the worker writes the Esc byte to the PTY itself. A lone 0x1b
// (never an arrow or a paste — see isEscapeKey) sent to a session that is *working* is an
// interrupt, so the turn is over. Gated on 'working' on purpose: Esc at a permission prompt
// ('waiting') REJECTS the tool and Claude carries on, and its next hook reports the truth.
// Which agents interrupt on Esc is the registry's call, never a branch in here.
function noteInterrupt(session, data) {
  if (!isEscapeKey(data)) return;
  if (!agents.interruptsOnEscape(sessionAgent(session))) return;
  // #179 — Esc ABANDONS whatever was just submitted, so any watch on it is moot.
  // Cancelled BEFORE the `working` gate below on purpose: the window that matters is
  // the second or so between a submit and the agent's first hook, and the session is
  // still `idle` throughout it — so the gate would skip exactly the case this covers.
  // Claude fires NO hook on an interrupt (#55 §6), so without this the watch runs to
  // its timeout and reports a prompt the user themselves cancelled. Found in review.
  cancelSubmitWatch(session);
  if (session.status !== 'working') return;
  session.status = 'idle';
  // Esc cancels the whole turn — subagents included. Their SubagentStop may never
  // arrive, so drop the tracking with the turn (#61). Cancel any armed idle flip
  // too: it would otherwise still fire, and applyIdle drives the API-error /compact
  // replay — re-submitting the very prompt the user just interrupted.
  cancelPendingIdle(session);
  resetSubagentTracking(session);
  // #69 — the user is at the keyboard interrupting a turn; a pending 5h-reset
  // auto-resume for this session is now stale (same reasoning as clearApiError).
  cancelAutoResume(session);
  clearObservedCapBlock(session); // #138 - and so is a cap prompt seen earlier
  // #461 - the user stopped this turn: an API error seen during it is no longer anyone's
  // to retry or ask about (this also cancels a pending auto-continue).
  clearApiError(session);
  log(`interrupt: "${session.name}" working → idle (Esc)`);
  // No notifyType: the user is at the keyboard — they just pressed Esc. Pushing "Claude is
  // done" to their phone for an interrupt they performed themselves would be noise.
  broadcastEvent('statusChanged', { id: sessionIdOf(session), status: session.status });
}

// Write one frame. If it ends in a submit CR, the CR is withheld and the gap is armed.
// A LONE CR is withheld too when it lands on a still-open paste — the images-only submit,
// where the frame before it was the image's `ESC[200~<path>ESC[201~` and there is no
// prompt text to carry the CR clear of it. `head` is empty in that case: there is nothing
// to write now, only the CR to write later.
function _writeFrame(session, data) {
  const split = splitTrailingCr(data, { afterPasteClose: pasteStillOpenToCr(session) });
  if (!split) { deliver(session, data); return; }
  // A long plain-text body is DECLARED a paste rather than left to the TUI to infer —
  // the other half of the split above, and the same measurement. Applied here, between
  // the split and the write, because it must see the body WITHOUT its submit CR: with
  // the CR still attached the body is not plain text and bracketLongBody would refuse
  // it, and wrapping the CR inside the paste would make it content instead of Enter.
  // Returns null for everything the measurement does not cover, which leaves the frame
  // byte-identical to what it was before this rule existed.
  const head = bracketLongBody(split.head, agents.submitPolicy(sessionAgent(session)).bracketAbove) || split.head;
  if (head.length) deliver(session, head, split.head);
  session._submitTimer = setTimeout(() => {
    session._submitTimer = null;
    // Read the line BEFORE the CR is written — the CR is what resets the tracker.
    const isCommand = session._submitLine ? session._submitLine.isCommand : false;
    // #922 - our own rename: it leaves the composer as untouched as it was (#844), and has no draft to give back.
    const ownRename = renameFrames.has(data);
    const composerUsed = session._composerUsed;
    let wrote = false;
    try { termWrite(session, split.cr); wrote = true; if (ownRename) session._composerUsed = composerUsed; } catch (e) { log(`submit CR failed: ${e.message}`); }
    // #179 — the submit is on the wire now; from here it either produces a turn or it
    // was swallowed. Armed HERE, at delivery, for the same reason status is read here:
    // arming at arrival would start the clock while the CR was still being withheld.
    //
    // Only on a CR that actually went out: a write that threw is a submit that
    // definitely did not land, and reporting it as "no agent activity" would blame the
    // agent for a dead PTY. And the drain runs EITHER WAY — found in review, an early
    // return here stranded `_inputQueue` with `_submitTimer` already null, so the next
    // frame was written ahead of the queued one and input order was silently lost.
    if (wrote && !ownRename) armSubmitWatch(session, isCommand);
    _drainInputQueue(session);
  }, submitGapMs(session));
  if (typeof session._submitTimer.unref === 'function') session._submitTimer.unref();
}

// Write queued frames in order. A queued frame that itself ends in CR re-arms the gap and
// stops the drain — the rest stay queued behind it.
function _drainInputQueue(session) {
  const q = session._inputQueue;
  while (q && q.length && !session._submitTimer) {
    const next = q.shift();
    try { _writeFrame(session, next); } catch (e) { log(`queued input write failed: ${e.message}`); }
  }
}

// --- #179: did that submit actually reach the agent? ------------------------
//
// The rules, the gates and the reason this is a VERIFIER rather than a detector all
// live in lib/submit-confirm.js. Here is only where they meet the PTY.
//
// The failure being reported is silence: a prompt written into a TUI that was not at
// its composer. So the worker starts a clock when the submit CR goes out and stops it
// on the first hook — any hook — because a session doing anything at all keeps firing
// them while one parked on `/usage` fires none. If the clock runs out the client is
// told, and the client is what gives the user their words back.
//
// WT_SUBMIT_CONFIRM_MS is test-only shortening, the same shape as WT_READY_FALLBACK_MS:
// the registry stays the SSOT of the real window, and a spec must not have to wait it
// out to prove the timeout fires.
const SUBMIT_CONFIRM_OVERRIDE_MS = Number(process.env.WT_SUBMIT_CONFIRM_MS || 0);

function armSubmitWatch(session, isCommand) {
  const policy = agents.submitConfirmPolicy(sessionAgent(session));
  if (!submitConfirm.shouldWatchSubmit(policy, {
    hookStatus: !!session.hookStatus,
    status: session.status,
    compacting: !!session.compacting,
    // _writeFrame is reached only from writeUserInput / _drainInputQueue, both of
    // which carry CLIENT frames. The worker's own submits (auto-resume's `continue`,
    // the API-error ladder's /compact) go through submitLine → termWrite and never land
    // here, and _writeFrame skips our own /rename: they have no draft to give back.
    fromClient: true,
    isCommand,
  })) return;
  cancelSubmitWatch(session);
  const at = Date.now();
  const timer = setTimeout(() => {
    session._submitWatch = null;
    log(`submit: "${session.name}" produced no agent activity in ${policy.timeoutMs}ms — reporting unconfirmed`);
    broadcastEvent('submitUnconfirmed', { id: sessionIdOf(session), at });
  }, SUBMIT_CONFIRM_OVERRIDE_MS > 0 ? SUBMIT_CONFIRM_OVERRIDE_MS : policy.timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  session._submitWatch = { at, timer };
}

/** Evidence that the agent took the prompt. Called from handleHook, for every event. */
function confirmSubmitWatch(session) {
  const w = session._submitWatch;
  if (!w) return;
  if (!submitConfirm.confirmsSubmit(w.at, Date.now())) return;
  clearTimeout(w.timer);
  session._submitWatch = null;
}

function cancelSubmitWatch(session) {
  if (!session._submitWatch) return;
  clearTimeout(session._submitWatch.timer);
  session._submitWatch = null;
}

// Per-chunk PTY output processing — shared by the real term.onData handler and
// the test-only __testInjectOutput RPC so both exercise the same path.
function processPtyOutput(session, buf) {
  // Track bracketed-paste mode so we can re-assert it on re-attach.
  const bp = scanBracketedPaste(buf);
  if (bp !== null) session.bracketedPaste = bp;
  appendScrollback(session.scrollback, buf);
  trimScrollback(session.scrollback, MAX_SCROLLBACK_SIZE);
  session.dirty = true;
  session.lastActivity = Date.now();
  detectApiErrorInOutput(session, buf);
  detectStatusNotificationInOutput(session, buf);
  detectBlockingPromptInOutput(session, buf);
  detectAgentReadyInOutput(session, buf);
  detectMenuStateInOutput(session, buf);
  detectUsageLimitPromptInOutput(session, buf);
  if (session.clientCount > 0) {
    broadcastPtyOut(session, buf);
  }
}

// --- #190: the startup selector family ---------------------------------------
//
// A dialog that parks a session BEFORE its composer exists and eats the first
// prompt sent to it - and whose default row is `No, exit`, so the submit's
// trailing CR does not merely get swallowed, it kills the agent.
//
// The rule is pure and lives in lib/blocking-prompt.js (the capture, the CHA
// problem, and why the shape cannot be produced by this repo's own source). Here
// is only where it meets a real PTY.
//
// SCANNED ONLY BEFORE READINESS LATCHES, which is three things at once:
//   * cost - one already-true boolean per chunk for the whole life of a session
//     after its first few seconds;
//   * scope - every measured member of this family is a STARTUP dialog, and the
//     one-way latch is exactly "we have not seen the composer yet";
//   * the clear rule, for free - answering the dialog draws the composer, the
//     latch flips, and announceAgentReady drops everything below. Nothing has to
//     guess when a static dialog stopped being on screen.
// The cost of that scoping is stated with the field below: a member of this family
// appearing MID-session is not covered. That is #147's recorded Gap 1, unchanged.

// Enough to hold a cursor row through its footer across a read boundary, with room
// for the SGR runs Claude wraps every word in. RAW bytes, never stripped: the
// escapes ARE the signal here, which is the opposite of the api-error sniff.
const BLOCK_PROMPT_CARRY = 4096;

function autoAnswerBlockingPromptEnabled() {
  // Ops/test override wins, then live config. DEFAULT OFF, and deliberately so:
  // trusting a folder is what gates the agent executing what is in it, so the
  // decision to automate that belongs to the owner of the folder and is recorded
  // in config rather than assumed here. See docs/CONFIGURATION.md.
  if (process.env.WT_AUTO_ANSWER_BLOCKING_PROMPT === '0') return false;
  if (process.env.WT_AUTO_ANSWER_BLOCKING_PROMPT === '1') return true;
  return liveConfig('autoAnswerBlockingPrompt',
    blockingPrompt.AUTO_ANSWER_BLOCKING_PROMPT_DEFAULT) === true;
}

// The caret's UTF-8 bytes (E2 9D AF). The hot-path gate: the overwhelming majority
// of chunks do not contain it, and one Buffer.includes is cheaper than a decode.
const BLOCK_CARET_BYTES = Buffer.from(blockingPrompt.CARET, 'utf8');

function detectBlockingPromptInOutput(session, buf) {
  const d = session._ready;
  // Past the composer: out of scope. `composerSeen`, not `ready` (#404): a session
  // waiting for startup to settle has already drawn the composer, so nothing is in
  // front of it, and a report raised now would hold the gate over an empty screen.
  if (!d || d.composerSeen) return;
  // NOTE it does NOT also wait for `_autoCommandSentAt`, the way
  // detectAgentReadyInOutput next door does. #147 has to wait because its marker is a
  // CARET, which is the default prompt glyph of starship, pure and several oh-my-posh
  // themes, so the shell would flip its latch before the agent existed. Nothing a
  // shell prompt prints can satisfy THESE gates (a caret with CHA hard against it, a
  // sibling row positioned to the same column, and a commit affordance below both), so
  // the reason for that wait does not apply and the check would only be ceremony.
  //
  // IT BUYS NOTHING EITHER, and the first draft of this comment claimed it did - that
  // dropping the wait would cover a session opened as a plain shell and launched into
  // `claude` by hand. IT DOES NOT: createSession gives a session with no autoCommand a
  // NULL readiness marker on purpose (#147 - gating it would block the very submit that
  // types `claude`), so such a session is ready from birth and the `d.ready` line above
  // has already returned. That case is out of scope here for the same reason it is out
  // of scope there, and saying otherwise was a comment asserting a mechanism the code
  // does not have.
  const cfg = agents.blockingPromptsFor(sessionAgent(session));
  if (!cfg) return;                             // Codex, a plain shell, anything unknown
  const carry = session._blockCarry;
  const carried = !!(carry && carry.length);
  if (!carried && !buf.includes(BLOCK_CARET_BYTES)) return;

  // Carried as BYTES and concatenated, like lib/agent-ready.js: the caret is three
  // bytes and a PTY read can split it, and a decode of a chunk ending mid-character
  // yields a replacement character that no pattern can match. COPIED rather than
  // sliced, for the same reason that file gives - a subarray keeps its whole parent
  // alive.
  const hay = carried ? Buffer.concat([carry, buf]) : buf;
  session._blockCarry = hay.length > BLOCK_PROMPT_CARRY
    ? Buffer.from(hay.subarray(hay.length - BLOCK_PROMPT_CARRY))
    : Buffer.from(hay);

  // #430 - the key just pressed has been answered by a redraw of the caret: only now
  // may the next key be decided. Bytes that arrive before it (a query, a title) are
  // not that answer, and deciding on them would read the screen from before the key.
  // Two bytes of the carry go with the chunk: a read can split the caret's three bytes.
  if (session._blockAwaitRedraw
    && hay.subarray(Math.max(0, hay.length - buf.length - 2)).includes(BLOCK_CARET_BYTES)) {
    session._blockAwaitRedraw = false;
  }

  const hit = blockingPrompt.matchBlockingPrompt(hay.toString('utf8'), cfg);
  if (!hit) return;
  applyBlockingPrompt(session, hit, cfg);
}

/**
 * Record the block, tell everyone, and - only if the owner asked for it and only
 * for a member whose answer is declared - arm the next key.
 *
 * Re-entered on every chunk while the dialog is in the carry, so it is idempotent on
 * the RECORD (same member, same options: nothing broadcast twice), and the WRITE is
 * one key per quiet period, decided when the period ends (#430).
 */
function applyBlockingPrompt(session, hit, cfg) {
  const now = Date.now();
  const sig = `${hit.id || ''}|${hit.options.join('|')}`;
  const first = !session.blockedPrompt || session.blockedPrompt.signature !== sig;
  session.blockedPrompt = {
    id: hit.id || null,
    options: hit.options,
    at: session.blockedPrompt && !first ? session.blockedPrompt.at : now,
    signature: sig,
  };
  if (first) {
    session.dirty = true;
    log(`blocking-prompt: "${session.name}" (${session.id}) is parked on a selector`
      + ` (${hit.id || 'unknown member'}) - options ${JSON.stringify(hit.options)}`);
    broadcastEvent('blockedPrompt', {
      id: sessionIdOf(session),
      blockedPrompt: publicBlockedPrompt(session),
    });
  }
  if (!hit.id || !autoAnswerBlockingPromptEnabled()) return;
  // #430 - wait for the screen to go QUIET, then press one key against what it shows.
  // Every chunk lands here while the dialog is in the carry, so every chunk pushes the
  // key back: a reset redraw (measured ~150 ms after a key sent inside Claude's startup
  // window) restarts the wait, and the key chosen when it fires is read off THAT redraw.
  armBlockingPromptAnswer(session, cfg);
}

/**
 * The most keys the worker will ever press into one session's startup dialogs (#430).
 * The measured run is four - Down and CR for folder trust, the same again for the
 * external-imports selector that can follow it - plus one arrow for each reset redraw.
 * Past this the dialog is not responding the way it was measured to, and it is left
 * on screen, reported, for a person.
 */
const BLOCK_ANSWER_MAX_KEYS = 8;

// Test-only shortening, the same shape as WT_READY_FALLBACK_MS: the worker specs must
// finish inside ConPTY's ~3 s startup hold (#418), after which the real shell prints.
// Clamped: setTimeout reads anything past 2^31-1 (Infinity included) as 1 ms, which
// would quietly bring the #430 race back.
const BLOCK_ANSWER_GAP_OVERRIDE_MS = (() => {
  const n = Number(process.env.WT_BLOCK_ANSWER_GAP_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 60000) : 0;
})();

function armBlockingPromptAnswer(session, cfg) {
  const gap = BLOCK_ANSWER_GAP_OVERRIDE_MS > 0 ? BLOCK_ANSWER_GAP_OVERRIDE_MS
    : (cfg && cfg.answerGapMs > 0) ? cfg.answerGapMs : 600;
  if (session._blockAnswerTimer) clearTimeout(session._blockAnswerTimer);
  session._blockAnswerTimer = setTimeout(() => answerBlockingPromptNow(session, cfg), gap);
  if (session._blockAnswerTimer.unref) session._blockAnswerTimer.unref();
}

/**
 * Press the ONE next key, decided against the screen as it is now (#430).
 *
 * Re-matched from the carry rather than remembered from the hit that armed the timer:
 * whatever arrived during the wait is what is on screen. Nothing is pressed unless the
 * dialog is still the last thing drawn (`live` - the agent may have exited to its shell)
 * and the highlight can be read; the CR only when it is ON the accepted row.
 *
 * NEVER two keys in one write. #55 is law here: every agent TUI folds one read into a
 * paste and swallows a trailing CR. One key per quiet period gives every key its own
 * read and its own redraw to be checked against.
 */
function answerBlockingPromptNow(session, cfg) {
  session._blockAnswerTimer = null;
  if (!sessions.has(sessionIdOf(session))) return;          // session went away
  const d = session._ready;
  if (!d || d.composerSeen || !session.blockedPrompt) return; // answered, or gone
  if (!autoAnswerBlockingPromptEnabled()) return;
  // The last key has not been redrawn yet. Nothing re-arms until a chunk carrying the
  // caret arrives, so a key the TUI swallowed leaves the dialog reported, not pressed.
  if (session._blockAwaitRedraw) return;
  const carry = session._blockCarry;
  if (!carry || !carry.length) return;
  const hit = blockingPrompt.matchBlockingPrompt(carry.toString('utf8'), cfg);
  if (!hit || !hit.id || !hit.key) {
    if (hit && hit.id && !hit.live && !session._blockStaleLogged) {
      session._blockStaleLogged = true;
      log(`blocking-prompt: "${session.name}" (${session.id}) not answering ${hit.id}`
        + ' - something printed after the dialog, or erased it, so it is no longer on screen');
    }
    return;
  }
  const n = session._blockAnswerKeys || 0;
  if (n >= BLOCK_ANSWER_MAX_KEYS) {
    if (n === BLOCK_ANSWER_MAX_KEYS) {
      session._blockAnswerKeys = n + 1;
      log(`blocking-prompt: "${session.name}" (${session.id}) giving up on ${hit.id}`
        + ` after ${n} keys - the selector stays on screen, reported`);
    }
    return;
  }
  session._blockAnswerKeys = n + 1;
  const what = hit.key === blockingPrompt.CR
    ? `confirming ${JSON.stringify(hit.options[hit.target])}`
    : `moving ${hit.key === blockingPrompt.DOWN ? 'down' : 'up'} (highlight on row ${hit.cursor}, want ${hit.target})`;
  log(`blocking-prompt: "${session.name}" (${session.id}) auto-answering ${hit.id} - ${what}`);
  session._blockAwaitRedraw = true;
  try { termWrite(session, hit.key); }
  catch (e) { log(`blocking-prompt: answer write failed: ${e.message}`); }
}

/** The wire shape - the internal `signature` is ours, not the client's. */
function publicBlockedPrompt(session) {
  const b = session.blockedPrompt;
  if (!b) return null;
  return { id: b.id, options: b.options, at: b.at };
}

/** Answered, or gone: the session is at its composer and nothing is blocking it. */
function clearBlockingPrompt(session) {
  if (session._blockAnswerTimer) { clearTimeout(session._blockAnswerTimer); session._blockAnswerTimer = null; }
  if (!session.blockedPrompt) return;
  session.blockedPrompt = null;
  session._blockCarry = null;
  session.dirty = true;
  broadcastEvent('blockedPrompt', { id: sessionIdOf(session), blockedPrompt: null });
}

// --- #147: agent readiness ---------------------------------------------------
//
// Only a session whose provider DECLARES a marker waits; everything else is ready
// the moment it exists (lib/agents.js readinessMarker). The detector is a one-way
// latch, so this costs one already-true check per chunk for the whole life of a
// session after the first few seconds.
// #316 - a panel or menu over the composer. Read only AFTER the composer has latched:
// before that the screen is the shell or a startup dialog (#190), whose own footer says
// "Esc to cancel" and is #190's to report. Display only - it never writes to the PTY.
function detectMenuStateInOutput(session, buf) {
  const d = session._menu;
  if (!d || session._menuSuspended || !session._ready || !session._ready.ready) return;
  if (d.push(buf)) {
    session.inMenu = d.inMenu;
    session.inMenuSince = d.since;
  }
}

// #316 review - once the agent has EXITED, the PTY is a shell again and nothing will
// redraw the composer, so a footer phrase that shell prints (a `cat` of our own source)
// would stick as "in a menu" until the session is killed. The readiness latch cannot
// say so (it is one-way, #147 Gap 1), so SessionEnd suspends the detector and the next
// hook - the agent is back - re-arms it with a clean slate.
function noteMenuHook(session, event) {
  if (!session._menu) return;
  if (event === 'SessionEnd') {
    session._menuSuspended = true;
    session._menu.reset();
    session.inMenu = false;
    session.inMenuSince = null;
  } else if (session._menuSuspended) {
    session._menuSuspended = false;
    session._menu.reset();
  }
}

function detectAgentReadyInOutput(session, buf) {
  const d = session._ready;
  if (!d || d.ready) return;
  // #147 F3 — do not look at a byte until the autoCommand has actually been
  // written. Before that the PTY is showing the SHELL, and `❯` is the default
  // prompt glyph of starship, pure and several oh-my-posh themes — on any box
  // whose shell prints one the latch would flip at ~3.3s, before the agent was
  // even launched, and the gate would silently no-op with nothing to show for
  // it. Waiting costs nothing: the marker cannot appear before the command that
  // produces it.
  if (!session._autoCommandSentAt) return;
  const composerBefore = d.composerSeen;
  if (d.push(buf)) {
    announceAgentReady(session, composerBefore ? 'startup settled after the composer' : 'composer marker');
    return;
  }
  // #404 — the composer is up but startup has not settled: a CR now would be lost.
  // The composer does prove one thing already: no startup selector is in front of it,
  // so a #190 report is cleared HERE rather than at ready, or it would outlive the
  // dialog for the whole settle wait.
  if (d.composerSeen && !composerBefore) {
    log(`ready: session "${session.name}" composer drawn; waiting for startup to settle`);
    clearBlockingPrompt(session);
    armReadySettleCeiling(session);
  }
}

// #404 — how long a session may sit between "composer drawn" and "startup settled"
// before it is declared ready anyway. A CEILING, like READY_FALLBACK_MS below, not a
// detector: the settle marker is the signal, measured 200-460 ms behind the composer
// on Home and past 3 s on a loaded Office box (a LOWER bound: the real gap there was
// not measured, so 10 s is a judgement, not a measurement). This only bounds a CLI release that
// stops sending it, so that the failure is "ready 10 s late" and a loud log line,
// never a session held at "starting" for the whole 45 s fallback.
const READY_SETTLE_CEILING_MS = Number.isFinite(Number(process.env.WT_READY_SETTLE_MS)) && Number(process.env.WT_READY_SETTLE_MS) > 0
  ? Number(process.env.WT_READY_SETTLE_MS) : 10000;
function armReadySettleCeiling(session) {
  if (session._readySettleTimer) return;
  session._readySettleTimer = setTimeout(() => {
    session._readySettleTimer = null;
    const d = session._ready;
    if (!d || d.ready) return;
    // No #190 hold here, unlike the fallback: this timer is armed only once the
    // composer has been drawn, which clears the report and ends selector detection.
    if (d.force()) announceAgentReady(session, 'composer marker; startup settle marker NEVER seen - ceiling');
  }, READY_SETTLE_CEILING_MS);
  if (session._readySettleTimer.unref) session._readySettleTimer.unref();
}

// #147 F4 — the backstop that keeps "degrades to ready LATE, never ready NEVER"
// true when the agent never starts at all.
//
// The four original escape routes all quietly assume the process came up: a
// marker, a hook, an agentless session, a missing field. None covers `claude:
// command not found` — which this repo has already seen, from a Session 0 task
// with a stale PATH — nor a crash on launch, nor Codex's update nag. In those
// the PTY sits at bash forever and the compose bar would say "starting" and
// refuse to send for the life of the session. That is the one state #147
// forbids.
//
// A CEILING, not a detector. The marker stays the signal; this only bounds how
// wrong the gate can be, and sits far above the measured 5-6s boot so it never
// races a slow-but-working start.
const READY_FALLBACK_MS = Number(process.env.WT_READY_FALLBACK_MS || 45000);
function armReadyFallback(session) {
  const d = session._ready;
  if (!d || d.ready) return;
  session._readyFallback = setTimeout(() => {
    session._readyFallback = null;
    // #404 - the composer is up and the settle wait is running: its own ceiling
    // decides. Forcing ready here would let a CR land before Claude's startup query.
    if (d.composerSeen) return;
    // #190 — THE CEILING IS FOR AN ABSENCE OF EVIDENCE, NOT AGAINST EVIDENCE.
    //
    // Everything the paragraph above lists — `command not found`, a crash on
    // launch, Codex's update nag — is "no marker ever arrived and we cannot say
    // why". Opening the gate there is right, because a session stuck on "starting"
    // with nothing on screen to act on is worse than the bug.
    //
    // A recognised startup selector is the opposite case: we know exactly what the
    // PTY is showing, and it is a screen whose default row is `No, exit`. Forcing
    // ready there publishes "this session can take a prompt" about a session where
    // the submit's trailing CR KILLS THE AGENT — so the gate stays shut and says
    // why. CLAUDE.md's own note on this dialog reaches the same place from the
    // design side: refuse-and-explain, not delay; a false refusal costs a message,
    // a false permit costs the agent.
    //
    // It cannot wedge, and each escape is a POSITIVE event rather than a timer:
    //   * the composer marker still arms (this session never latched), so the
    //     moment the dialog is answered the latch flips and clearBlockingPrompt
    //     runs from announceAgentReady;
    //   * any hook forces ready through markAgentReadyFromActivity;
    //   * the compose bar refuses SUBMIT only — typing is untouched, the words stay
    //     in the box, and the terminal lens is not gated at all, so the user can
    //     always answer the thing being reported.
    //
    // ONE CASE WHERE THE REPORT GOES STALE, recorded rather than engineered around:
    // answer the dialog with `No, exit` and the agent quits to its shell. The SHELL
    // survives, so the session does, and neither a composer marker nor a hook will
    // ever arrive — the block stays published and the bar keeps quoting options that
    // are no longer on screen. The GATE is still right there (a submit would reach
    // bash, which is #147's own Gap 1), only the wording is out of date, and the fix
    // for that is the same one #147 named for its gap: a marker for "the shell prompt
    // is back", which is exactly what neither file is willing to guess at.
    if (session.blockedPrompt) {
      log(`ready: session "${session.name}" held at NOT ready — a startup selector`
        + ` (${session.blockedPrompt.id || 'unknown member'}) is on screen`);
      session.dirty = true;
      return;
    }
    if (d.force()) announceAgentReady(session, 'fallback — no marker seen');
  }, READY_FALLBACK_MS);
  if (session._readyFallback.unref) session._readyFallback.unref();
}

// The single place readiness becomes true, so every route through it logs and
// broadcasts identically. `why` names the route, because "the marker never came
// but a hook did" is the case worth seeing in a log when a CLI changes its UI.
function announceAgentReady(session, why) {
  log(`ready: session "${session.name}" agent accepting input (${why})`);
  // Before the broadcast: a prompt a client sends on that news then queues behind the rename's CR.
  typePendingRename(session);
  session.dirty = true;
  if (session._readySettleTimer) { clearTimeout(session._readySettleTimer); session._readySettleTimer = null; }
  // #190 — the composer is up, so nothing is parked in front of it. This is the one
  // funnel every route to ready passes through, which is why the clear lives here
  // rather than being copied to each of them (the #239 lesson, in miniature).
  clearBlockingPrompt(session);
  broadcastEvent('agentReady', { id: sessionIdOf(session), agentReady: true });
}

// #922 - the name is mirrored into Claude as `/rename`. A rename during start-up is held until the agent
// is ready: typed earlier it reaches the shell, or a startup dialog whose default row is `No, exit`.
// The latest name wins. Ready without a composer seen (the fallback's guess, or a hook of a turn already
// running) drops it: later than this moment the person may have a draft in the box.
function typePendingRename(session) {
  const name = session._pendingRename;
  session._pendingRename = null;
  if (name && session._ready && session._ready.markerSeen) typeRename(session, name);
}

const renameFrames = new WeakSet(); // the frames typeRename made, known again when their CR goes out
function typeRename(session, name) {
  if (session.status !== 'idle' && session.status !== 'active') return;
  // Ready by the fallback alone proves nothing: the agent may never have started.
  if (!session.hookStatus && !(session._ready && session._ready.markerSeen)) return;
  // One frame ending in CR: queueInput sends the CR on its own, after the agent's gap. LF is not Enter.
  const frame = Buffer.from(`/rename ${name}\r`, 'utf8');
  renameFrames.add(frame);
  try { queueInput(session, frame); } catch (e) { log(`rename: write failed: ${e.message}`); }
}

// The SAFETY NET. An agent that fired a hook is self-evidently up, whatever its
// screen did — so a marker that changes in a future CLI release degrades to
// "ready late", never to "ready never". Called from handleHook, which every hook
// and every in-band status notification already funnels through.
function markAgentReadyFromActivity(session) {
  const d = session._ready;
  if (!d || d.ready) return;
  if (d.force()) announceAgentReady(session, 'agent activity');
}

// --- In-band status for agents without usable hooks (Codex) ----------------
//
// Codex writes its notifications into the PTY as OSC 9 (see lib/osc9-notify.js for the
// measurements and why its hooks are unusable unattended). The worker already reads
// every byte, so it can drive status from them exactly as Claude's hooks do.
//
// Hot path: the overwhelming majority of chunks contain no ESC at all, so the gate is a
// single Buffer.includes for 0x1b before anything is decoded or allocated. Only a
// session whose agent DECLARES the channel is scanned — a plain shell that prints an
// OSC 9 (vim, a build script) must never move a dot.
const ESC_BYTE = 0x1b;
function detectStatusNotificationInOutput(session, buf) {
  const agent = sessionAgent(session);
  if (!agents.readsStatusFromOutput(agent)) return;
  // A carry from the previous chunk must still be drained even if THIS chunk has no
  // ESC — the terminator may be all that is left to arrive.
  if (!buf.includes(ESC_BYTE) && !session._osc9Carry) return;

  const { bodies, carry } = scanOsc9(session._osc9Carry || '', buf.toString('utf8'));
  session._osc9Carry = carry;
  for (const body of bodies) applyOutputStatusNotification(session, agent, body);
}

function applyOutputStatusNotification(session, agent, body) {
  const kind = agents.classifyStatusNotification(agent, body);
  if (!kind) return;
  log(`osc9: session "${session.name}" ${kind} — ${JSON.stringify(body.slice(0, 120))}`);
  // Reuse the hook path rather than re-implementing status: an approval is a
  // PermissionRequest and a finished turn is a Stop, which is what they genuinely
  // ARE. That inherits the idle debounce, the held-stop rule and the push, and keeps
  // one status machine instead of two that drift. hookDriven:false is required — see
  // handleHook.
  handleHook(session, kind === 'approval' ? 'PermissionRequest' : 'Stop',
    null, null, null, { hookDriven: false });
}

// Route binary PTY output only to connections subscribed to that session.
// Issue #11: uses encodePtyOutFromBytes with the session's pre-computed
// idBytes buffer, avoiding a uuid hex parse + 16-byte Buffer alloc on every
// PTY output chunk (the hottest path in this worker).
// Issue #13: term.onData normalizes to Buffer once before appending to
// scrollback and calling this function, so `data` is always a Buffer. The
// previous per-broadcast Buffer.from(data) copy is gone — on Linux this is
// the original PTY byte Buffer (no decode), on Windows it's the Buffer
// produced once by the onData normalizer (not once per subscriber).
//
// Issue #15 — BACKPRESSURE:
//   If conn.send returns false, the underlying socket has buffered the write
//   in user-space. Without backpressure, subsequent frames keep piling into
//   that buffer, and a slow web.js (or a stalled web client behind it) can
//   drive the worker OOM — killing every PTY including all Claude sessions.
//
//   Fix: track an isDraining flag per connection. When we see false from
//   send(), flip the flag and DROP new PTY_OUT frames for that conn until
//   the conn's 'drain' event clears it. Dropping is correct here because
//   scrollback is persisted and replayed on re-attach — the gap heals
//   automatically as soon as the slow consumer catches up.
//
//   The even harder safety net (overflow → destroy conn) lives in lib/ipc.js
//   IpcConnection.send; we just listen for the 'overflow' event to log.
function broadcastPtyOut(session, data) {
  const _t0 = _LATENCY_DEBUG ? performance.now() : 0;
  const sessionId = session.id;
  let frame = null;
  // Issue #15 revisited: the original implementation tripped a frame-drop at
  // Node's default ~64 KB socket highWaterMark, which is trivially crossed on
  // a normal Claude Code redraw burst. Every drop corrupts an in-flight CSI
  // sequence and leaves the user's terminal rendering Claude's UI at wrong
  // rows until a full reconnect. The real OOM safety net is the 50 MB hard
  // cap in lib/ipc.js IpcConnection.send — that destroys a connection whose
  // peer is genuinely unable to drain. Between 64 KB and 50 MB we simply let
  // net.Socket buffer (that's what it's there for); server.js runs on the
  // same host and drains the pipe on its event loop, so normal bursts catch
  // up in a few ms. We still surface the send's boolean return in a
  // _wtBehind flag purely for diagnostics so the 'drain' event can log when
  // a connection was briefly behind.
  for (const conn of attachedConnections) {
    const subs = connSubs.get(conn);
    if (!subs || !subs.has(sessionId)) continue;
    if (conn._closed) continue;
    if (!frame) frame = ipc.encodePtyOutFromBytes(session.idBytes, data);
    let ok = false;
    try { ok = conn.send(frame); } catch { ok = false; }
    if (!ok && !conn._wtBehind) {
      conn._wtBehind = true;
      conn._wtBehindSince = Date.now();
      log(`conn behind — PTY_OUT user-space queue=${conn.writeQueueBytes} bytes (hard cap 50MB; not dropping)`);
    }
  }
  if (_LATENCY_DEBUG) {
    const dur = performance.now() - _t0;
    if (dur > 30) console.log(`[slow-op] ${new Date().toISOString()} broadcastPtyOut bytes=${data.length} dur=${dur.toFixed(0)}ms`);
  }
}

// #61 — subagent bookkeeping. Lives on the session and ONLY here, so status stays
// the worker's alone (no second status source, no client counting).
//
// Claude's hook payload says WHO fired each event, which is the whole ballgame:
// every event raised inside a subagent carries `agent_id` (+ `agent_type`), and no
// main-agent event does — verified against the real hook stream (SubagentStart /
// SubagentStop / a subagent's own PreToolUse+PostToolUse all carry it; Stop,
// UserPromptSubmit and the parent's PreToolUse/PostToolUse — including the `Agent`
// tool call itself — do not). So "is the main agent still working?" is not a guess.
//
// Tracked as a SET of agent ids, not a counter: a repeated SubagentStart cannot
// double-count and a SubagentStop for an id we never saw cannot drive it negative.
function subagentSet(session) {
  if (!(session.subagents instanceof Set)) session.subagents = new Set();
  return session.subagents;
}
// Called whenever the turn provably ended (new user prompt, Esc interrupt, stale
// correction). Without this a subagent that dies without firing SubagentStop would
// keep the set non-empty and the session could never reach idle again.
function resetSubagentTracking(session, { keepAskers = false } = {}) {
  subagentSet(session).clear();
  if (!keepAskers) permissionAskers(session).clear();
  session.heldStop = null;
}

// #833 - WHO is waiting for the user's permission: an agent_id, or MAIN_AGENT. Agents run
// beside each other, so a tool event answers only its own agent's request; any other one
// used to move the session off 'waiting' and take the approval's notification off the phone
// while the approval still stood (#236's rule for a question, applied to a permission).
// Only the PermissionRequest hook names the asker; the Notification that follows it never
// does, so it adds nobody: with no named asker any tool event answers, as before.
// Claude fires no hook when a permission is rejected and the turn ends there: the asker is
// then forgotten by the next prompt, an idle flip or its SubagentStop.
const MAIN_AGENT = 'main';
function permissionAskers(session) {
  if (!(session.permissionAskers instanceof Set)) session.permissionAskers = new Set();
  return session.permissionAskers;
}
const owesUser = (session) => !!session.questionPending || permissionAskers(session).size > 0;
// [agent] stopped with its request unanswered: the session waits only for what is left.
function dropPermissionAsker(session, agent) {
  if (permissionAskers(session).delete(agent) && session.status === 'waiting' && !owesUser(session)) session.status = 'working';
}

// --- The idle decision (#61) ------------------------------------------------
// Claude fires Stop between agentic turns too, so flipping to idle the instant it
// arrives flashes "stopped" milliseconds before the next turn starts. The flip is
// therefore debounced, and any working event cancels it.
//
// This debounce used to live in server.js — which is precisely why #61 bit. That
// layer cannot tell a SUBAGENT's PreToolUse from the main agent's: both post under
// the same session id. So while background subagents ran, their tool calls landed
// inside the parent's debounce window and cancelled the parent's REAL Stop before
// the worker ever saw it. The debounce belongs with the component that owns status
// and knows the subagent count — this one. Both halves of the decision are here:
//   Stop with subagents in flight → HELD (status unchanged, no notify)
//   last SubagentStop             → the held stop is released through the debounce
const HOOK_IDLE_DEBOUNCE_MS = parseInt(process.env.WT_HOOK_STOP_DEBOUNCE_MS, 10) || 750;

function cancelPendingIdle(session) {
  if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = null; }
}

// Arm the debounced flip to idle. `event` is the idle event being honoured — Stop
// ("Claude stopped") or an idle Notification ("done, waiting for input") — so a
// held Stop is delivered with its own wording, not the other one's.
function armIdle(session, event) {
  // #98/#239 - A SESSION THAT OWES THE USER AN ANSWER IS NOT DONE, whichever route the
  // idle event took to get here. Claude raises an idle Notification after ~60s of
  // waiting for input, which is precisely the state a pending AskUserQuestion produces,
  // so honouring it paints the calm green dot on the one session that owed an answer.
  // correctStaleStatus's #79 exemption cannot help: that rule only declines to CORRECT a
  // silent session, and this sets the status outright.
  //
  // The refusal lives HERE, at the funnel, rather than beside the Notification/Stop case
  // that used to hold it - because that case is only ONE of two callers. The other is
  // #61's held-stop release: with subagents in flight the idle event is parked as
  // session.heldStop and `break`s BEFORE the case's own check, then handed straight back
  // here by the last SubagentStop. So the guard was bypassed by the ordinary shape of a
  // session that had dispatched a subagent, and the SUBAGENT finishing idled a session
  // blocked on the MAIN agent's question (#239) - the same symptom #236 fixed one layer
  // up in server.js, reached by a second, independent path.
  //
  // Exactly one of the two events that can be held is dangerous, and it is the more
  // frequent kind of block. `Stop` never reaches this refusal in practice: server.js
  // classifies it as an event that RESOLVES a question and sends questionPending:false
  // with it, so the flag is already clear by the time a genuine end-of-turn arrives. A
  // `Notification` carries no opinion at all (#98's tri-state leaves the flag alone), so
  // it is still true when the hold is released.
  //
  // WHY AT ARM TIME rather than in applyIdle, where it would also catch a question that
  // arrived during the 750ms debounce: applyIdle runs the #129 compact replay ABOVE the
  // status flip, so returning early there would skip it. That ordering turns out to be
  // unreachable anyway - `questionPending: true` is only ever sent for PreToolUse +
  // AskUserQuestion (server.js), and the worker's PreToolUse case calls cancelPendingIdle,
  // so the very hook that raises the flag destroys any armed idle. An earlier draft of this
  // comment offered that window as a KNOWN GAP; review traced it and it cannot happen. The
  // reason to sit here is #129, not a gap.
  if (session.questionPending) {
    log(`hook: session "${session.name}" ${event} not idled - a question is still on screen`);
    return;
  }
  // #461 - a Stop still inside the debounce is never downgraded by a later Notification:
  // the Stop is the turn-end fact (lastTurnEndAt, the API-error ladder's "not cut" proof).
  const honoured = session.idleTimer && session._pendingIdleEvent === 'Stop' ? 'Stop' : event;
  cancelPendingIdle(session);
  session._pendingIdleEvent = honoured;
  session.idleTimer = setTimeout(() => {
    session.idleTimer = null;
    applyIdle(session, honoured);
  }, HOOK_IDLE_DEBOUNCE_MS);
  if (typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
}

// The ONE place a hook flips a session to idle.
function applyIdle(session, event) {
  // #359 - when the agent's turn last ENDED. Only a Stop: an idle Notification is not a
  // turn end, and an Esc interrupt never comes here. Claude's Stop hook and Codex's
  // finished-turn OSC 9 both arrive as 'Stop', so this is the one fact for every agent.
  if (event === 'Stop') session.lastTurnEndAt = Date.now();
  // #461 - a turn that SUCCEEDED ends the API-error episode. The Stop of our own /compact
  // (its replay still pending) is not one: the replay may fail the same way.
  if (event === 'Stop') {
    if (session._awaitCompactStop) session._awaitCompactStop = false;
    else if (!session._compactReplay) session._lastSuccessfulStopAt = session.lastTurnEndAt;
  }
  // The debounce outlives the session if it exited in the window — don't announce
  // a status for a PTY that is gone (killSession clears the timer; an exit races).
  if (!sessions.has(sessionIdOf(session))) return;
  const prevStatus = session.status;
  session.status = 'idle';
  permissionAskers(session).clear(); // #833
  // If a /compact recovery is in flight, Claude reaching idle means compact
  // finished — replay the captured prompt now (the fallback timer is a backstop).
  // Ignore the immediate settle-idle right after we sent it.
  if (session._compactReplay && (Date.now() - session._compactReplay.setAt) > API_ERROR_COMPACT_MIN_WAIT_MS) {
    doCompactReplay(session, 'idle-hook');
  }
  maybeStartApiErrorLadder(session, event); // #461 - after lastTurnEndAt is stamped above

  // #129 — idle does NOT mean the compaction settled, and this is where the
  // reported bug lived. `clearCompacting(session, 'idle')` used to run here on
  // the #65 assumption that "idle means whatever /compact was in flight has
  // settled" — but #115 had already disproved exactly that for `status`: the
  // turn that DISPATCHED /compact ends while the compaction itself runs on for
  // another two minutes, so its Stop hook arrives mid-compaction. Clearing here
  // meant the one flag that exists to cover that window was cleared during it,
  // by the very event the flag was introduced to survive.
  //
  // Nothing replaces it here. Compaction ends when work RESUMES (the
  // UserPromptSubmit / PreToolUse case below clears it), with COMPACTING_MAX_MS
  // as the genuine backstop for a compaction whose resume never comes.
  let notifyType = null, notifyMsg = null;
  if (prevStatus !== 'idle') {
    notifyType = 'idle';
    notifyMsg = event === 'Stop'
      ? `"${session.name}" — Claude stopped`
      : `"${session.name}" — Claude is done, waiting for input`;
    log(`hook: session "${session.name}" (${sessionIdOf(session)}) status ${prevStatus} → idle (${event})`);
  }
  if (prevStatus !== session.status || notifyType) {
    broadcastEvent('statusChanged', { id: sessionIdOf(session), status: session.status, notifyType, notifyMsg });
  }
}

function correctStaleStatus(session) {
  // #37 — a session running a build / background process / in-flight subagent
  // produces continuous PTY output (build logs, Claude's elapsed-time spinner
  // redraw) but fires NO Claude hook, so keying the stale-flip only on
  // lastHookActivity wrongly marked it idle-green after 5 min while it was still
  // busy. Require BOTH the hook clock AND the output clock (lastActivity, bumped
  // on every PTY chunk in processPtyOutput) to be stale before flipping. This is
  // self-bounding: a genuinely hung process emits nothing, so lastActivity also
  // goes stale and the session still corrects to idle after the timeout.
  //
  // 'waiting' is NOT subject to the 5-minute rule, because for it the heuristic is
  // inverted. 'working' going quiet suggests the work died. 'waiting' going quiet is
  // the state's DEFINITION — the session is blocked on the user and emits nothing,
  // by design, until they answer. Timing it out therefore fired on exactly the
  // sessions that most needed attention, and did so through one broadcast with three
  // effects: the red pulsing dot went calm green, statusClearsApproval() flipped the
  // attention record to cleared, and an FCM 'clear' auto-dismissed the notification
  // already delivered to the phone. The system retracted its own alarm for a question
  // still open. A 'waiting' session ends the way it reliably already does - the hook that
  // fires when the user answers. (That used to be followed by a carve-out for true
  // ABANDONMENT at a longer horizon; #230 below removed it, so the principle now runs
  // unqualified.)
  //
  // #79 — 'waiting' was only ever the half of that inversion this process could
  // SEE. A session blocked on an AskUserQuestion is just as silent, and for exactly
  // the same reason, but it is 'working': the question arrives as a PreToolUse,
  // which is a working event. So the 5-minute rule went on firing here and the dot
  // still went calm green on a session that owed an answer — the deeper half of #79,
  // under the visible one the chat lens fixed. The real predicate is "blocked on the
  // user", of which the status is only one signal; the other is questionPending,
  // handed down by server.js in handleHook.
  // #230 - A SESSION BLOCKED ON THE USER IS NOT TIMED OUT AT ALL. The paragraph above
  // states that principle, and the 12h backstop that used to sit here broke it at a
  // longer horizon. Measurement settled which one was right.
  //
  // MEASURED over every `waiting -> idle` stale correction in this machine's worker log,
  // asking of each whether a later hook arrived on that same session (which proves the
  // agent was alive to receive one): 72 corrections, and the agent was provably STILL
  // ALIVE afterwards in 71 of them. One was consistent with real abandonment. Median
  // wipe -> next hook was 0.5h; 59 were answered within six hours of being wiped. The
  // guard fired on a live agent 71 times out of 72.
  //
  // Those 71 were genuinely still blocked at wipe time BY CONSTRUCTION: this only ran on
  // a session whose status was STILL `waiting` and whose hook AND output clocks had both
  // been silent for the whole window. Had the question been answered first, the answering
  // hook would have moved the status and the corrector would never have run.
  //
  // NO HORIZON FIXES IT. The longest measured wipe -> next-hook gap is 99 hours, so 24h or
  // 48h only moves the cliff somewhere less often crossed - and keeps it precisely for the
  // longest, most-forgotten questions, which are the ones the alarm exists for. "Asked in
  // the evening, answered in the morning" was the wrong model of the working pattern: a
  // 26-hour answer delay is ordinary here.
  //
  // AND THE RETRACTION IS NOT MERELY A DULL DOT - it is the same three effects the
  // paragraph above names: the red pulsing dot goes calm green, statusClearsApproval()
  // flips the attention record to cleared, and an FCM 'clear' auto-dismisses the
  // notification ALREADY DELIVERED to the phone. A user correctly alerted has the alert
  // taken away.
  //
  // WHAT THIS TRADES, named rather than discovered later: the 1-in-72 case - an agent that
  // died mid-question without ever firing a resolving hook - now leaves a row flagged until
  // someone looks at it. That is the CHEAP error. A stuck red row is noticed and dismissed
  // in seconds; a cancelled alarm on a live question is invisible by construction and cost
  // 14 hours in the report that opened this. The state still ends the way it reliably does
  // (the hook that fires when the user answers - 71 of 72 did exactly that), ANY hook at
  // all clears it, and a dead SHELL has its own path: term.onExit DELETES the session, so
  // a dead PTY leaves no row at all. NOT a dead AGENT, though, and review caught this
  // being claimed: term.onExit fires when the SHELL exits, and a session with an
  // autoCommand whose agent died drops back to a bash prompt with the PTY alive (#147
  // Gap 1). That is precisely the 1-in-72 case, and it is NOT rescued here - the row stays
  // flagged until someone looks at it or types into it. Still the cheap error, but the
  // escape hatch is narrower than first written.
  //
  // `questionPending` is consequently cleared only by the hooks that RESOLVE a question,
  // never here. The old branch cleared it alongside the status so a later turn would not
  // inherit the 12h limit; with no such limit left, that assignment is unreachable anyway
  // - this returns above it on every session that carries the flag.
  if (session.status === 'waiting' || session.questionPending) return session.status;

  const now = Date.now();
  if (session.status === 'working' &&
      session.lastHookActivity && (now - session.lastHookActivity) > STALE_STATUS_TIMEOUT_MS &&
      (now - (session.lastActivity || 0)) > STALE_STATUS_TIMEOUT_MS) {
    const prev = session.status;
    session.status = 'idle';
    // The safety net for #61 too: a subagent that crashed without firing SubagentStop
    // leaves the count above zero, which would otherwise pin this session non-idle
    // forever. Both clocks are stale - nothing is running.
    resetSubagentTracking(session);
    log(`stale correction: "${session.name}" ${prev} -> idle`);
    broadcastEvent('statusChanged', { id: sessionIdOf(session), status: session.status });
  }
  return session.status;
}

function sessionIdOf(session) {
  // Issue #9: the session object caches its own id at creation time
  // (see createSession), so this is O(1) instead of O(N).
  return session ? session.id : null;
}

// The AI agent this session runs: the explicit choice made at create time, else
// inferred from the launch command, else null for a plain shell. Never throws — an
// unknown value degrades to inference, so a session written by a newer server loads.
// The rule itself lives in lib/agents.js because `POST /api/sessions` owes the same
// answer about the same session and once gave a different one (#119).
function sessionAgent(s) {
  return agents.resolveAgent(s && s.agent, (s && s.autoCommand) || '');
}

function sessionSummary(id, s) {
  const agent = sessionAgent(s);
  let claudeSessionId = s.claudeSessionId || null;
  // Claude records its conversation id in the cwd's project dir; other agents do not.
  // Gate on the command actually launching Claude — identical to the old inline
  // `/\bclaude\b/` grep, but the program-name test now lives in lib/agents.js.
  if (!claudeSessionId && agent === 'claude' && agents.commandLaunches('claude', s.autoCommand)) {
    // #23: only adopt an id provably written by THIS session — never a
    // pre-existing conversation left in the cwd by an earlier session.
    claudeSessionId = ownClaudeSessionId(s);
    if (claudeSessionId) s.claudeSessionId = claudeSessionId;
  }
  correctStaleStatus(s);
  return {
    id,
    name: s.name,
    cwd: s.cwd,
    pid: s.term.pid,
    status: s.status,
    lastActivity: s.lastActivity,
    clients: s.clientCount || 0,
    autoCommand: s.autoCommand || '',
    agent,
    claudeSessionId,
    hookStatus: !!s.hookStatus,
    apiError: !!s.apiError,
    apiErrorText: s.apiError ? (s.apiErrorText || '') : '',
    // #461 - when the standing error was seen, so the check-in can tell an error the
    // auto-continue still owns from one nobody retried. The worker's clock, never a guess.
    apiErrorAt: s.apiError && Number.isFinite(s.lastApiErrorAt) ? s.lastApiErrorAt : null,
    compacting: !!(s.compacting),
    compactingSince: s.compacting ? s.compacting.since : null,
    // #69 — the 5h reset time both agents report, via setFiveHResetAt. #137 renders
    // the wait period from the server's derived `usageLimit` instead of this raw
    // field, but it stays on the wire: it is what the WORKER actually believes, so a
    // disagreement with the server's view is visible rather than silent.
    fiveHResetAt: s.fiveHResetAt || null,
    // #147 — can this session receive a prompt yet? A session whose agent declares
    // no marker (a plain shell, an unknown agent) is ready from birth, and a missing
    // detector reads as ready too: the gate must fail OPEN, because a client that
    // wrongly believes a live session is starting can never submit to it again.
    agentReady: s._ready ? s._ready.ready : true,
    // #844 - its composer was seen in the output (never the fallback's guess) and nothing was entered since.
    composerUp: !!(s._ready && s._ready.markerSeen) && !s._composerUsed,
    // #359 - how many subagents are live, so "working" can say what it is waiting on,
    // and when the agent's turn last ended (applyIdle), so a restart hold can tell that a
    // session answered its wrap-up prompt whatever channel reports its turns.
    subagents: s.subagents ? s.subagents.size : 0,
    lastTurnEndAt: s.lastTurnEndAt || null,
    // #190 — WHY it is not ready, when we can say. A recognised startup selector is
    // on screen: the session is blocked on a question, not booting. Null is the
    // normal answer and means "nothing recognised", never "nothing is wrong" — the
    // shape gate covers a family, not every possible screen, so an unrecognised
    // block still reads as a plain boot and still ends at the 45s ceiling.
    //
    // SCOPED TO PRE-READINESS: the scan stops once the composer has been seen, so a
    // member of this family appearing MID-session is not reported. That is #147's
    // recorded Gap 1 (the latch is one-way and does not reset when the agent exits
    // back to its shell), unchanged here rather than quietly widened.
    blockedPrompt: publicBlockedPrompt(s),
    // #316 - a panel or menu is covering the composer (a prompt sent now goes nowhere).
    inMenu: s.inMenu === true,
    inMenuSince: s.inMenu === true ? (s.inMenuSince || null) : null,
    // #138 — the observed cap-block this session's timer is (or is not) armed on.
    capBlocked: s.capBlocked === true,
    autoResumeArmed: !!s._autoResumeTimer,
    // #138 — when this worker SAW (and answered) the cap prompt. Published because
    // it is the stronger of the two block signals and server.js cannot observe it:
    // the UI would otherwise show a plain idle row for a session the worker knows
    // is capped, until the metrics caught up.
    limitPromptAt: s.limitPromptAt || null,
  };
}

// A freshly spawned shell can swallow the FIRST byte written to it once it finishes
// setting up its terminal input (Windows ConPTY + MSYS bash re-arms the tty as it
// enters readline, discarding whatever is mid-flight). Seen after a COLD restart,
// where every session restores at once and the shell is slow to settle: the restore
// typed `claude --resume <id>` and the shell received `laude --resume <id>` →
// "bash: laude: command not found", so the session came up dead.
//
// Two guards, because a bare delay is only ever a bet on how slow the machine is:
//  1. wait [AUTO_CMD_SETTLE_MS] after the prompt appears (was 100ms — too short
//     under a restart storm), then
//  2. send a throwaway PRIME first. `' '` + DEL(0x7f) is typed and immediately
//     erased by readline, so it leaves the input line clean and prints no extra
//     prompt — but it is the byte that gets eaten, if one does. The real command
//     then lands whole.
const AUTO_CMD_SETTLE_MS = 250; // after the prompt is seen, before we type anything
const AUTO_CMD_PRIME_MS = 120;  // between the prime and the real command
const AUTO_CMD_PRIME = ' \x7f'; // space + DEL: types, erases, leaves no trace

function sendAutoCommand(session, id, cmdToRun, how) {
  termWrite(session, AUTO_CMD_PRIME);
  setTimeout(() => {
    try {
      termWrite(session, cmdToRun + '\n');
      // #147 — from here on, output can plausibly be the AGENT's rather than the
      // shell's, so the readiness scan may start looking (detectAgentReadyInOutput).
      session._autoCommandSentAt = Date.now();
      log(`session ${id} auto-command${how}: ${cmdToRun}`);
    } catch (e) {
      log(`session ${id} auto-command write failed: ${e.message}`);
    }
  }, AUTO_CMD_PRIME_MS);
}

// runCommand (optional): the command actually typed at the shell prompt.
// Defaults to autoCommand. Restore uses this to send `claude --resume <id>`
// while keeping the user-facing autoCommand (e.g. "claude --continue") intact
// in sessions.json — so the UI doesn't suddenly show a derived --resume form.
function createSession(id, cwd, name, autoCommand, savedScrollback, claudeSessionId, runCommand, agent) {
  const sessionEnv = buildSafeEnv();
  sessionEnv.WT_SESSION_ID = id;
  sessionEnv.WT_SESSION_PORT = String(PORT_HINT);
  // H1: expose the per-process hook token to spawned shells so Claude's
  // HTTP-type hook configs can authenticate. Read from the same file server.js
  // writes on startup.
  try {
    const hookTokenFile = path.join(__dirname, '.hook-token');
    if (fs.existsSync(hookTokenFile)) {
      sessionEnv.WT_HOOK_TOKEN = fs.readFileSync(hookTokenFile, 'utf8').trim();
    }
  } catch {}
  const spawnShell = SHELL.replace(/\\/g, '/');
  const spawnCwd = (cwd || getDefaultCwd()).replace(/\\/g, '/');
  // Issue #13: ask node-pty for binary output (Buffers) instead of UTF-8
  // decoded strings. On Linux this means onData emits the raw PTY bytes with
  // no intermediate UTF-8 decode — correct for TUIs that emit non-UTF-8 byte
  // sequences, and one fewer string→Buffer allocation on the hot path.
  //
  // NOTE — Windows: node-pty hardcodes _outSocket.setEncoding('utf8') in
  // windowsPtyAgent.js regardless of the `encoding` option. The option is
  // silently ignored, so onData still yields strings on Windows. The
  // term.onData handler below normalizes string→Buffer once so the rest of
  // the worker (scrollback chunks, broadcastPtyOut) sees Buffers uniformly.
  // This is a node-pty limitation; we keep `encoding: null` so that if/when
  // upstream fixes Windows, we pick up the correct behavior automatically.
  const term = pty.spawn(spawnShell, [], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: spawnCwd,
    env: sessionEnv,
    encoding: null,
    useConptyDll: liveConfig('useConptyDll', true),
  });

  // Issue #12: scrollback is now { chunks, totalLen } — see newScrollback.
  const scrollback = newScrollback(savedScrollback);
  if (scrollback.chunks.length > 0) {
    appendScrollback(scrollback, '\r\n\x1b[33m--- server restarted ---\x1b[0m\r\n\r\n');
  }

  const session = {
    id,
    // Issue #11: precompute the 16-byte UUID buffer once at session creation
    // so broadcastPtyOut can reuse it on every PTY output chunk (skips the
    // replace + Buffer.from(hex) allocation on the hot path).
    idBytes: ipc.uuidToBytes(id),
    term,
    // Issue #12: scrollback is { chunks: (string|Buffer)[], totalLen: number }.
    scrollback,
    name: name || `Session ${id}`,
    cwd: cwd || getDefaultCwd(),
    idleTimer: null,
    lastActivity: Date.now(),
    // Immutable spawn time (lastActivity mutates on every PTY output). Used by
    // ownClaudeSessionId (#23) to reject a cwd's pre-existing conversations —
    // only a .jsonl written at/after this instant can be this session's own.
    startedAt: Date.now(),
    lastUserInput: 0,
    status: 'active',
    hookStatus: false,
    lastHookActivity: 0,
    // #61 — the agent_ids of the subagents running right now, and the MAIN agent's
    // Stop parked until they finish (null when none is held). In-memory only: a
    // restarted worker knows of no live subagent, which is the safe default —
    // Stop then behaves exactly as it did before this existed.
    subagents: new Set(),
    heldStop: null,
    autoCommand: autoCommand || '',
    // Which AI agent this session runs. An explicit choice (the new-session picker)
    // is authoritative and persisted; null means "infer from the command", which is
    // what every session created before this field existed does.
    agent: agents.isKnownAgent(agent) ? agent : null,
    claudeSessionId: claudeSessionId || null,
    clientCount: 0,
    // Bracketed-paste mode (ESC[?2004h/l), tracked from PTY output and
    // re-asserted on attach. Seed from any carry-over/restored scrollback.
    bracketedPaste: scanBracketedPaste(concatScrollback(scrollback)) === true,
    // Issue #10: set to true whenever scrollback is mutated (term.onData,
    // test injection). Cleared by saveScrollback on successful save. The
    // periodic saveAllScrollback(sync=false, force=false) skips sessions
    // with !dirty to avoid writing ~MB of unchanged data every 30s.
    // Initialize to true if we have carry-over scrollback from restore
    // (the "--- server restarted ---" banner needs to be persisted so a
    // second restart-without-output doesn't silently drop it).
    dirty: (scrollback.chunks.length > 0),
  };
  sessions.set(id, session);

  // #147 — a freshly spawned agent cannot receive a prompt until its composer
  // exists; until then the PTY is still sitting at the shell, and anything sent
  // is handed to bash.
  //
  // This ONCE seeded the latch from restored scrollback, on the belief that a
  // restored session's agent "has been running for hours and will not reprint
  // the marker". That was wrong, and wrong in the most damaging direction:
  // restore does not reattach anything — restoreSessionsOnStartup spawns a
  // FRESH bash and re-runs `claude --resume <id>`, which boots SLOWER than a
  // cold start. The old scrollback still holds the previous life's marker, so
  // seeding marked every restored session ready at t=0 and left the gate open
  // on every session after a cold restart — including the cold restart this
  // very change needs in order to deploy. Found in review of PR #150.
  // Gated on there BEING an autoCommand. A session with none is a plain shell
  // until the user launches something — and gating it would block the very
  // compose-bar submit that types `claude`, which is the opposite of the point.
  const readyMarker = autoCommand ? agents.readinessMarker(sessionAgent(session)) : null;
  // #404 — and, where the provider declares one, the marker that says startup is over.
  session._ready = createReadyDetector(readyMarker, readyMarker ? agents.readinessSettledMarker(sessionAgent(session)) : null);
  armReadyFallback(session);
  // #316 - is a panel or menu covering the composer right now? Only for an agent that
  // declares both markers (Claude); fed only once the composer has latched, below.
  session._menu = readyMarker ? createMenuDetector(readyMarker, agents.panelFooterMarker(sessionAgent(session))) : null;
  // #179 — what the TUI's input line currently holds, so a submit can be told apart
  // from a slash command. Created for EVERY session, agent or shell: the tracker is fed
  // from termWrite, and one that started half-populated would answer wrongly the first
  // time a plain shell did acquire an agent.
  session._submitLine = submitConfirm.createSubmitLineTracker();

  term.onData((data) => {
    // Issue #13: normalize PTY output to Buffer once here so the rest of the
    // worker (scrollback chunks, broadcastPtyOut) operates on Buffers.
    // - Linux: `data` is already a Buffer (encoding: null honored).
    // - Windows: `data` is a UTF-8 string — node-pty forces setEncoding('utf8')
    //   on the outSocket and ignores the `encoding` option (see createSession
    //   comment). We pay one string→Buffer alloc per PTY chunk on Windows,
    //   but it's still a strict win over the old code, which did one Buffer
    //   allocation per BROADCAST DESTINATION (N subscribers = N allocs).
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    // Issue #12/#10: append+trim scrollback, mark dirty, track bracketed paste,
    // sniff for API errors, and fan out to subscribers. Shared with the
    // test-only __testInjectOutput RPC via processPtyOutput().
    processPtyOutput(session, buf);
  });

  term.onExit(() => {
    log(`session ${id} shell exited`);
    // Drop any pending API-error recovery timers so they don't fire at a dead PTY.
    if (session._autoContinueTimer) { clearTimeout(session._autoContinueTimer); session._autoContinueTimer = null; }
    if (session._compactReplayTimer) { clearTimeout(session._compactReplayTimer); session._compactReplayTimer = null; }
    session._compactReplay = null;
    if (session._submitTimer) { clearTimeout(session._submitTimer); session._submitTimer = null; }
    if (session._readyFallback) { clearTimeout(session._readyFallback); session._readyFallback = null; }
    if (session._readySettleTimer) { clearTimeout(session._readySettleTimer); session._readySettleTimer = null; }
    cancelSubmitWatch(session); // #179 — a dead PTY cannot confirm anything
    cancelAutoResume(session); // #69 — same reasoning, a dead PTY has nothing to resume
    session._inputQueue = null; // a withheld CR dies with its PTY
    if (session.autoCommand && /\bclaude\b/i.test(session.autoCommand)) {
      // #23: at exit, only attribute a conversation this session provably owns.
      const claudeId = session.claudeSessionId || ownClaudeSessionId(session);
      if (claudeId) {
        session.claudeSessionId = claudeId;
        const names = loadClaudeSessionNames();
        if (!names[claudeId]) { names[claudeId] = session.name; saveClaudeSessionNames(names); }
      }
    }
    sessions.delete(id);
    deleteScrollback(id);
    saveSessionConfigs();
    broadcastEvent('sessionExited', { id, claudeSessionId: session.claudeSessionId });
  });

  // Track write from server.js (force client count reset) — not needed here;
  // server.js will call detachSession on WS close.

  // Auto-command — runCommand is what we type at the prompt; autoCommand is
  // what we persist to sessions.json (so the UI keeps showing the user's
  // original input even after restore rewrites --continue → --resume <id>).
  const cmdToRun = runCommand || autoCommand;
  if (cmdToRun) {
    let autoFired = false;
    const autoListener = term.onData((data) => {
      if (autoFired) return;
      // Issue #13: `data` may be a Buffer (Linux, encoding: null honored) or
      // a string (Windows, encoding option ignored by node-pty). Normalize
      // to string for the prompt-detection regex.
      const str = Buffer.isBuffer(data) ? data.toString('utf8') : data;
      if (/[$#>]\s*$/.test(str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, ''))) {
        autoFired = true;
        autoListener.dispose();
        setTimeout(() => sendAutoCommand(session, id, cmdToRun, ''), AUTO_CMD_SETTLE_MS);
      }
    });
    setTimeout(() => {
      if (!autoFired) {
        autoFired = true;
        autoListener.dispose();
        sendAutoCommand(session, id, cmdToRun, ' (fallback)');
      }
    }, 5000);
  }

  // Claude session ID detection
  if (cmdToRun && /\bclaude\b/i.test(cmdToRun)) {
    const cmdClaudeId = extractClaudeSessionIdFromCmd(cmdToRun);
    if (cmdClaudeId && !session.claudeSessionId) {
      session.claudeSessionId = cmdClaudeId;
    } else if (!cmdClaudeId) {
      setTimeout(() => {
        if (!session.claudeSessionId) {
          // #23: gate on start time so we don't adopt a pre-existing jsonl.
          const detected = ownClaudeSessionId(session);
          if (detected) {
            session.claudeSessionId = detected;
            log(`session ${id} detected Claude session: ${detected}`);
            saveSessionConfigs();
          }
        }
      }, 15000);
    }
  }

  log(`session ${id} created (pid ${term.pid}, cwd ${session.cwd}${cmdToRun ? ', cmd ' + cmdToRun : ''})`);
  saveSessionConfigs();
  return session;
}

// --- Hook handling --------------------------------------------------------
// `agentId` is Claude's `agent_id`: present iff the event was raised INSIDE a
// subagent. It is what lets this function tell "the main agent is working again"
// from "a subagent is calling a tool" — see subagentSet above.
// `opts.hookDriven === false` applies an event that did NOT come from a hook — today,
// a Codex OSC 9 notification (applyOutputStatusNotification). Everything downstream is
// identical on purpose: the same status transitions, the same idle debounce, the same
// broadcast. Only the `hookStatus` flag is withheld, and that is not cosmetic —
// isClaudeSession() treats it as proof the session is Claude, which gates the API-error
// sniff and its auto-recovery. Setting it for a Codex session would arm Claude's
// recovery on it, and that recovery TYPES: it sends "continue", then "/compact" and
// replays the last prompt. Wrong agent, real damage.
function handleHook(session, event, claudeSessionId, prompt, agentId, opts) {
  if (!event) throw new Error('event required');
  // #147 — a hook arriving is proof the agent is up, and it arrives whether or not
  // its composer ever printed the marker we watch for. This is what stops a
  // readiness gate from ever becoming a session that cannot submit.
  markAgentReadyFromActivity(session);
  noteMenuHook(session, event);
  // #179 — and proof that the prompt written a moment ago was actually taken. Any
  // event will do: what is being distinguished is "the agent is doing something" from
  // "the TUI swallowed the keystrokes", and a blocked TUI fires nothing at all.
  confirmSubmitWatch(session);
  const prevStatus = session.status;
  const fromSubagent = !!agentId;
  let notifyType = null, notifyMsg = null;
  if (!opts || opts.hookDriven !== false) session.hookStatus = true;

  // #79 — record whether a question is on screen, as told by server.js (the only
  // layer that sees the AskUserQuestion payload). Set BEFORE the switch so the
  // status this event produces and the flag agree for the broadcast below.
  // An ABSENT value leaves the flag alone rather than clearing it: OSC 9's
  // synthetic hooks (applyOutputStatusNotification) carry no opinion about
  // questions, and neither does an older server.js talking to this worker across
  // a hot reload — clearing on no evidence would quietly re-open this bug.
  if (opts && typeof opts.questionPending === 'boolean') {
    session.questionPending = opts.questionPending;
  }

  // Remember the PERSON's last real prompt so the API-error /compact escalation
  // can replay it. Skip our own auto-sends ("continue") and slash commands so
  // a recovery action doesn't overwrite the genuine task prompt.
  //
  // #620 - what nobody typed (a check-in, a freeze notice, a hand-off, a task
  // notification) arrives by this same hook and is never the replay; which is which
  // is lib/user-turn.js's rule. When such a prompt BEGINS a turn, the person's
  // earlier one is dropped too, so a cut there replays "continue" and never re-sends
  // an order that was already carried out. Queued into a running turn it changes nothing.
  // `working` alone does not say a turn runs: it outlives one for the idle debounce after a
  // Stop, and while a Stop is held for a subagent. Both are still readable here.
  if (event === 'UserPromptSubmit' && typeof prompt === 'string') {
    const p = prompt.trim();
    const turnRunning = prevStatus === 'working' && !session.idleTimer && !session.heldStop;
    if (p && p !== 'continue' && !p.startsWith('/')) {
      if (typedTextOf(prompt)) { session.lastPrompt = prompt.slice(0, 8000); cancelCompactReplay(session, 'a new prompt was submitted'); }
      else if (!turnRunning) session.lastPrompt = null;
    }
  }

  // Pin the authoritative Claude session UUID reported by Claude itself.
  // Why: filesystem-mtime detection (detectClaudeSessionIdFromDir) returns the
  // newest .jsonl in the project dir, which collides when two web-terminal
  // sessions share a cwd — both end up with the same UUID and after a server
  // restart both --resume the same Claude session, losing the original.
  // The hook payload is the only source that is per-run authoritative.
  if (claudeSessionId && UUID_RE.test(claudeSessionId) &&
      session.claudeSessionId !== claudeSessionId) {
    session.claudeSessionId = claudeSessionId;
    session.claudeSessionIdFromHook = true;
    saveSessionConfigs();
  } else if (claudeSessionId && UUID_RE.test(claudeSessionId)) {
    // Same value — just mark it as hook-confirmed so later detection paths
    // (rename, exit) don't replace it with a possibly-stale dir scan.
    session.claudeSessionIdFromHook = true;
  }

  switch (event) {
    case 'UserPromptSubmit':
      // A new user turn ends the previous one, so any subagent that never
      // reported SubagentStop died with it. Reset here (and only here): this is
      // the one event that provably comes from the MAIN agent, so it cannot be a
      // subagent's own tool call clearing the parent's deferred Stop.
      // #833 - a prompt nobody typed (a background task's notification) starts a turn while another agent's
      // permission is still on screen; a person can only type one once no dialog is.
      resetSubagentTracking(session, { keepAskers: typeof prompt === 'string' && !!prompt.trim() && !typedTextOf(prompt) });
      // #461 - once the compact replay is written, a new turn is the replay's (or the user's):
      // its Stop is a real turn end, even if our /compact's own Stop never arrived.
      if (session._awaitCompactStop && !session._compactReplay) session._awaitCompactStop = false;
      // falls through
    case 'PreToolUse':
    case 'PostToolUse':
    case 'SubagentStart':
      if (event === 'SubagentStart' && fromSubagent) subagentSet(session).add(agentId);
      // #112 — a session that owes an ANSWER is not working, it is waiting.
      //
      // An AskUserQuestion arrives as a PreToolUse, so this line used to mark the
      // one session blocked on the user as busy: orange dot, "Working", and
      // `waitingFor` (which requires status 'waiting') silently returning null, so
      // the chat lens named nothing either. Every consumer reads the status; only
      // this process knew about `questionPending`, and it kept the two apart.
      //
      // The concept already existed one function up — `blockedOnUser` is
      // `status === 'waiting' || questionPending` — which is the tell: a fact that
      // has to be OR-ed back in at each use is a fact the status should have
      // carried. Folding it in here makes the dot, the banner and the abandonment
      // backstop agree by construction instead of by three copies of one rule.
      //
      // Narrow by construction: server.js sends an explicit questionPending:false
      // with every event that RESOLVES a question — the MAIN agent's next PreToolUse,
      // PostToolUse of AskUserQuestion, UserPromptSubmit, Stop — so the flag is
      // already clear by the time any of those reach this line. A SUBAGENT's PreToolUse
      // is deliberately NOT one of them (#236): it runs BESIDE the question rather than
      // after it, so it arrives with no opinion at all, the flag survives, and this line
      // then reads 'waiting' — which is the whole point of the ternary. This is #79/#98's
      // third and last polarity: green was fixed, idle was fixed, working was not.
      //
      // #833 - and a permission another agent is still waiting for keeps it 'waiting' too.
      permissionAskers(session).delete(agentId || MAIN_AGENT);
      session.status = owesUser(session) ? 'waiting' : 'working';
      // Something is running, so a debounced idle flip was a false alarm.
      cancelPendingIdle(session);
      // Only the MAIN agent working again invalidates a held stop: it proves the
      // parent resumed, so the stop we parked is stale and a fresh one will follow
      // at the end of this turn. A SUBAGENT's tool call says nothing about the
      // parent — treating it as "the parent is alive" is exactly how the first cut
      // of this fix lost the stop it was supposed to hold.
      if (!fromSubagent) session.heldStop = null;
      // Claude resumed (a retry — ours or the user's): drop the API-error mark.
      clearApiError(session);
      // #129 — and the same signal ends a compaction. This is the honest one:
      // a prompt being submitted or a tool running PROVES the conversation is no
      // longer blocked in /compact, where a Stop only proves the dispatching turn
      // ended (see applyIdle). Claude fires no PostCompact, so "work resumed" is
      // the nearest thing to it that a hook can tell us.
      //
      // Deliberately NOT gated on `!fromSubagent`, unlike heldStop above: that
      // guard exists because a subagent's tool call says nothing about whether
      // the PARENT turn resumed. Here the question is different — nothing at all
      // runs while the conversation is compacting, so a subagent's own event is
      // equally good proof that it finished.
      clearCompacting(session, 'resumed');
      // #364 - WHEN work last started, whatever kind. fireAutoResume compares it with
      // the reset (usageLimit.workedSinceReset): a session that reported work once its
      // window had turned over - Claude's own auto-continue, a human who came back - has
      // already been resumed, and typing `continue` after it is the duplicate #231 names.
      // Stamped on a prompt as well as on a tool: a prompt cancels and re-arms (below),
      // but a prompt submitted after the reset RAN. Memory-only, like the timer.
      session._lastWorkAt = Date.now();
      // #69 — same signal: the user (or a retry) is back, so a pending 5h-reset
      // auto-resume for this session is now stale. Does not consume the window —
      // see cancelAutoResume. (#227 narrowed what "stale" means here; read on.)
      //
      // #364 - UNDER THE WRAP-UP ALLOWANCE A TOOL EVENT NO LONGER *PROVES* THE CAP IS
      // LIFTED: a capped Claude keeps running tools to finish its task. CANCELLING IS STILL
      // RIGHT, and this was weighed and kept: a wrap-up that FINISHED must not be
      // continued (unattended, that restarts done work on fresh quota), and one that was
      // cut off is EXPECTED to be resumed by Claude's own auto-continue (default-on, but its
      // behaviour here is unmeasured). A main-agent `Stop` cancel is the
      // better discriminator - UNMEASURED, so deliberately not implemented here.
      cancelAutoResume(session);
      clearObservedCapBlock(session); // #138 - and so is a cap prompt seen earlier
      // #227 - ...BUT BEING BACK IS NOT BEING UNBLOCKED, and that distinction is the
      // whole bug. A submitted prompt proves the user is PRESENT; it proves nothing
      // about the quota, and while the account is capped that prompt cannot run. So
      // the cancel above threw away the rescue for a session that still needed it,
      // and nothing re-armed: armAutoResumeTimer is re-entered only on a CHANGED
      // setFiveHResetAt push, and server.js de-dupes on exactly the three fields that
      // did not change. Measured against a controlled pair inside ONE worker process,
      // same build, both armed for the SAME reset instant 08:51:00 (2026-09-04): the
      // session that was prompted after arming produced no log line of any kind at
      // 08:51; the session that was not fired at 08:51:00.020 and started a turn 236 ms
      // later. Not the ONLY difference between them - A also saw a held Notification and
      // a stale correction in that window - but the only one that can REACH the timer:
      // correctStaleStatus never cancels a resume, and the 08-31 control carried both
      // after arming and fired anyway.
      //
      // The signal is not "is the user back" but WHAT THEY ASKED FOR, which is why
      // this is one event and not the whole block. Esc says STOP (noteInterrupt, and
      // it only fires from `working`, so a turn really was running). A tool event says
      // WORK IS RUNNING, which genuinely proves the cap is not in force. Only a
      // prompt says GO - a request the cap is still refusing.
      //
      // Deliberately AFTER clearObservedCapBlock, not before: this re-arms on
      // session.capBlocked alone - the server's live metrics reading, which expires on
      // its own (lib/usage-limit.js CAP_BLOCK_GRACE_MS) - and never resurrects the
      // sighting the user has just responded to. #138's rule stands untouched. That is
      // also exactly what the measured failure needed: `usage-limit:` has never been
      // logged in production, so the block was known from metrics, not from a sighting.
      //
      // A no-op when the block is gone (armAutoResumeTimer returns early on every one
      // of its gates), so this adds no rule - it stops one being silently discarded.
      if (event === 'UserPromptSubmit') armAutoResumeTimer(session);
      break;
    case 'SubagentStop': {
      // #61 — the last subagent finishing is what actually ends a turn whose main
      // agent already stopped. Until then the session is NOT idle: it has work in
      // flight, the dot must stay amber and no "Claude is done" push may fire.
      const live = subagentSet(session);
      if (fromSubagent) live.delete(agentId);
      else live.clear(); // no id to match (shouldn't happen) — don't strand the session
      if (fromSubagent) dropPermissionAsker(session, agentId);
      if (live.size === 0 && session.heldStop) {
        const held = session.heldStop;
        session.heldStop = null;
        armIdle(session, held);
      }
      break;
    }
    case 'Notification':
    case 'Stop': {
      // #61 — the main agent ending its turn does NOT mean the session is done
      // when subagents are still running. Measured against the real hook stream, a
      // backgrounded Task returns its PostToolUse to the parent at once and the
      // parent's Stop lands SECONDS before the subagent's SubagentStop — so the
      // "done" fired while two agents were still working. Hold the stop; the last
      // SubagentStop above releases it through the same debounce.
      const live = subagentSet(session);
      if (event === 'Stop' && !fromSubagent) dropPermissionAsker(session, MAIN_AGENT);
      if (live.size > 0) {
        // #461 - a held Stop is the turn-end fact: a later idle Notification never replaces it.
        if (session.heldStop !== 'Stop') session.heldStop = event;
        log(`hook: session "${session.name}" ${event} held — ${live.size} subagent(s) in flight`);
        break;
      }
      // #98/#239 - an idle event raised while a question is still on screen does not
      // mean "the turn ended", it means "I am blocked on you". The refusal itself now
      // lives in armIdle, the funnel BOTH idle routes pass through: it used to sit
      // here, and the held-stop release above went round it. See the note there.
      armIdle(session, event);
      break;
    }
    case 'PermissionRequest':
      session.status = 'waiting';
      cancelPendingIdle(session);
      if (opts && opts.askNamed) {
        permissionAskers(session).add(agentId || MAIN_AGENT);
        session._askAnnounced = !agents.announcesPermission(sessionAgent(session));
        if (!session._askAnnounced) break; // its own Notification follows and alerts
      } else if (session._askAnnounced && permissionAskers(session).size) break; // already alerted
      else session._askAnnounced = true;
      notifyType = 'approval_needed';
      // The agent's own label from the registry — this event now reaches the phone for
      // Codex too, and a Codex approval that says "Claude needs your approval" sends
      // the user to the wrong session.
      notifyMsg = `"${session.name}" — ${agents.getAdapter(sessionAgent(session)).label} needs your approval`;
      break;
    case 'PreCompact':
      // #65 — a /compact is starting: the user's own (this hook) or ours via
      // API-error auto-recovery (scheduleAutoContinue, source 'auto-recovery').
      // Surfaces the "Compacting conversation…" indicator; status itself is
      // untouched — /compact doesn't end the turn. Cleared when work RESUMES
      // (the UserPromptSubmit/PreToolUse case above), NOT by the next idle hook:
      // #129 measured that idle arrives mid-compaction every time. The
      // COMPACTING_MAX_MS timer inside setCompacting is the stuck-guard for a
      // compaction whose resume never comes.
      setCompacting(session, 'hook');
      break;
  }

  const id = sessionIdOf(session);
  if (prevStatus !== session.status) {
    log(`hook: session "${session.name}" (${id}) status ${prevStatus} → ${session.status} (${event})`);
  }

  if (prevStatus !== session.status || notifyType) {
    broadcastEvent('statusChanged', { id, status: session.status, notifyType, notifyMsg });
  }

  session.lastActivity = Date.now();
  session.lastHookActivity = Date.now();
  return { status: session.status };
}

// --- RPC handlers ---------------------------------------------------------
// Defense-in-depth: any session id received from IPC is used as a filesystem
// key (scrollback file name). Reject non-UUIDs so a malicious IPC peer can't
// smuggle "../" into a path via params.id. Throw "session not found" so the
// server.js error mapping returns 404 (matches behavior pre-validation).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function requireUuid(id) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new Error('session not found');
  return id;
}

const rpcHandlers = {
  ping: async () => ({ ok: true, version: WORKER_VERSION, pid: process.pid, startedAt: WORKER_STARTED_AT }),

  listSessions: async () => {
    const list = [];
    for (const [id, s] of sessions) list.push(sessionSummary(id, s));
    return { sessions: list };
  },

  // Reorder the in-memory sessions Map (and persist) to match the requested
  // id order. Unknown ids are ignored; live sessions not present in the input
  // are appended in their existing order so a stale client list can't drop
  // a session that was just created elsewhere.
  reorderSessions: async (params) => {
    const orderedIds = Array.isArray(params?.orderedIds) ? params.orderedIds : null;
    if (!orderedIds) throw new Error('orderedIds must be an array');
    const snapshot = new Map(sessions);
    sessions.clear();
    for (const id of orderedIds) {
      if (typeof id === 'string' && snapshot.has(id)) sessions.set(id, snapshot.get(id));
    }
    for (const [id, s] of snapshot) {
      if (!sessions.has(id)) sessions.set(id, s);
    }
    saveSessionConfigs();
    return { ok: true, count: sessions.size };
  },

  createSession: async (params) => {
    const id = params.id ? requireUuid(params.id) : crypto.randomUUID();
    const cwd = String(params.cwd || getDefaultCwd()).substring(0, 260);
    const name = String(params.name || `Session ${sessions.size + 1}`).substring(0, 100).replace(/[\x00-\x1f]/g, '');
    const { cmd: autoCommand, error: tooLong } = autoCommandOf(params.autoCommand);
    if (tooLong) throw new Error(tooLong);
    // Explicit agent choice from the new-session picker; unknown/absent → inferred.
    const agent = agents.isKnownAgent(params.agent) ? params.agent : null;
    createSession(id, cwd, name, autoCommand, null, null, undefined, agent);
    broadcastEvent('sessionCreated', { id, name, cwd, autoCommand, agent });
    // #147 — readiness travels with the creation answer. The client BUILDS the
    // session it opens from this response, so a field missing here becomes that
    // field's default on the client, and `agentReady` defaults to true: without
    // this the submit gate was open for the whole boot window of a brand-new
    // session, the exact flow #147 reports. Read off the live session rather
    // than hardcoded false — a plain shell and any agent with no declared
    // marker really are ready the moment they exist.
    const born = sessions.get(id);
    return { id, name, agent, agentReady: born && born._ready ? born._ready.ready : true };
  },

  renameSession: async (params) => {
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const newName = String(params.name || '').substring(0, 100).replace(/[\x00-\x1f]/g, '');
    if (!newName) throw new Error('name required');
    session.name = newName;
    if (session.autoCommand && /\bclaude\b/i.test(session.autoCommand)) {
      // Mid-turn it is not typed, now or later: at the next idle a person may have a draft in the box.
      const typedName = newName.replace(/[`$"\\]/g, '');
      if (session._ready && !session._ready.ready) session._pendingRename = typedName;
      else typeRename(session, typedName);
    }
    if (session.autoCommand && /\bclaude\b/i.test(session.autoCommand)) {
      // Claude Code forks a resumed conversation into a NEW jsonl (new UUID) on disk.
      // Save the rename under BOTH the --resume id and the newest-on-disk id so the
      // "old sessions" list reflects the rename on whichever entry is shown.
      const fromCmd = session.claudeSessionId || extractClaudeSessionIdFromCmd(session.autoCommand);
      // An id its own hook gave is the session's: the newest file in the folder may be another session's there.
      const fromDir = session.claudeSessionIdFromHook ? null : detectClaudeSessionIdFromDir(session.cwd);
      const claudeIds = new Set([fromCmd, fromDir].filter(Boolean));
      if (claudeIds.size > 0) {
        // Track the newest-on-disk id as the canonical one for subsequent saves/exits.
        if (fromDir) session.claudeSessionId = fromDir;
        else if (fromCmd) session.claudeSessionId = fromCmd;
        const names = loadClaudeSessionNames();
        for (const cid of claudeIds) names[cid] = newName;
        saveClaudeSessionNames(names);
      }
    }
    saveSessionConfigs();
    return { ok: true, name: session.name };
  },

  updateSessionAutoCommand: async (params) => {
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const launch = autoCommandOf(params.autoCommand);
    if (launch.error) throw new Error(launch.error);
    session.autoCommand = launch.cmd;
    saveSessionConfigs();
    return { autoCommand: session.autoCommand };
  },

  killSession: async (params) => {
    const id = requireUuid(params.id);
    const session = sessions.get(id);
    if (!session) return { ok: true }; // already gone
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session._submitTimer) { clearTimeout(session._submitTimer); session._submitTimer = null; }
    if (session._readyFallback) { clearTimeout(session._readyFallback); session._readyFallback = null; }
    if (session._readySettleTimer) { clearTimeout(session._readySettleTimer); session._readySettleTimer = null; }
    session._inputQueue = null; // a withheld CR dies with its PTY
    cancelSubmitWatch(session); // #179
    cancelAutoResume(session); // #69
    try { session.term.kill(); } catch {}
    // Eagerly remove from the map so immediate follow-up RPCs see it as gone
    // (matches legacy server.js behavior). The onExit handler still fires later
    // for cleanup (delete scrollback, save configs, broadcast event) but it's
    // idempotent via sessions.delete.
    sessions.delete(id);
    deleteScrollback(id);
    saveSessionConfigs();
    return { ok: true };
  },

  getSession: async (params) => {
    const id = requireUuid(params.id);
    const session = sessions.get(id);
    if (!session) throw new Error('session not found');
    return sessionSummary(id, session);
  },

  getScrollback: async (params) => {
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const limit = parseInt(params.limit) || 1048576;
    // Issue #12: one concat per call instead of re-joining on every access.
    let full = concatScrollback(session.scrollback);
    if (full.length > limit) full = full.slice(-limit);
    return { data: full };
  },

  hookEvent: async (params) => {
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    return handleHook(session, params.event, params.claudeSessionId, params.prompt, params.agentId,
      { questionPending: params.questionPending, askNamed: params.askNamed === true });
  },

  // #69 — server.js calls this whenever sessionMetrics() learns (or loses) this
  // session's 5h-reset timestamp: Codex's transcript read today, Claude's stub
  // (always null) once a real signal exists. This is the ONE path fiveHResetAt
  // reaches the worker — the process that owns the PTY and can survive server.js
  // restarting. A no-op when the value is unchanged; (re-)arms the auto-resume
  // timer (armAutoResumeTimer) when it moves, including to null (which cancels).
  setFiveHResetAt: async (params) => {
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    // EVERY field here is OPTIONAL, and an omitted one means "I am saying nothing
    // about this", never "reset it".
    //
    // #137 — the per-session opt-out used to be expressed as a null fiveHResetAt,
    // because null is the one cancel signal every worker version already understood.
    // It cancelled by DESTROYING the schedule: setFiveHResetAt persisted the null, so
    // a row reading "resumes 14:32" that was toggled off and straight back on came
    // back with no reset time at all — and the re-push that would restore it is gated
    // on the metrics still speaking, which for a capped Claude session (it stops
    // pushing its status line) is false past the 4h TTL. The session then sat on
    // "on hold" forever and never resumed: precisely the loss that gate exists to
    // prevent, caused by the cancel. `enabled` says the user's choice in its own
    // field, so refusing to arm no longer costs the timestamp.
    const hasReset = Object.prototype.hasOwnProperty.call(params, 'fiveHResetAt');
    const raw = params.fiveHResetAt;
    const val = (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) ? Math.round(raw) : null;
    // #138 — capBlocked rides ALONGSIDE the timestamp rather than replacing it,
    // because they answer different questions and both are needed: the timestamp
    // says WHEN, this says WHETHER. Strict `=== true` so an older server.js that
    // omits the field never sets it, and nothing arms. NOT persisted, on purpose:
    // it is a live reading of the account's quota, and a stale one restored from
    // disk hours later would be exactly the unfounded arming #138 exists to stop —
    // server.js re-pushes within a poll of the worker coming back.
    const hasBlocked = Object.prototype.hasOwnProperty.call(params, 'capBlocked');
    const blocked = params.capBlocked === true;
    // Absent => unchanged, and the default is ON: an older server.js that never sends
    // it leaves every session armable exactly as before.
    const hasEnabled = Object.prototype.hasOwnProperty.call(params, 'enabled');
    const enabled = params.enabled !== false;
    const changed = hasReset && session.fiveHResetAt !== val;
    if (changed) {
      session.fiveHResetAt = val;
      saveSessionConfigs();
    }
    const blockedChanged = hasBlocked && session.capBlocked !== blocked;
    if (blockedChanged) session.capBlocked = blocked;
    // #228 — THIS IS THE MOMENT. A transition INTO blocked means the metrics route
    // has just decided the 5h window is spent; `!session.limitPromptAt` means the
    // PTY detector has not seen the selector that would have said so definitively,
    // which is the state that has now occurred at all three real cap events. It is
    // a transition rather than a push because server.js de-dupes unchanged pushes
    // (_pushResetState) and this handler no-ops an unchanged value, so `blocked`
    // alone would fire on every re-push after a reconnect. Reading only; the line
    // below is unchanged and decides everything that actually happens.
    if (blockedChanged && blocked === true && !session.limitPromptAt) logCapTailSample(session);
    const enabledChanged = hasEnabled && (session.autoResumeEnabled !== false) !== enabled;
    if (enabledChanged) session.autoResumeEnabled = enabled;
    if (changed || blockedChanged || enabledChanged) armAutoResumeTimer(session);
    return {
      ok: true,
      fiveHResetAt: session.fiveHResetAt,
      capBlocked: session.capBlocked === true,
      enabled: session.autoResumeEnabled !== false,
    };
  },

  resizeSession: async (params) => {
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const cols = Math.max(1, Math.min(500, parseInt(params.cols) || 80));
    const rows = Math.max(1, Math.min(200, parseInt(params.rows) || 24));
    try { session.term.resize(cols, rows); } catch {}
    session.lastUserInput = Date.now();
    return { ok: true };
  },

  // Subscribe server.js (the calling connection) to PTY output for this session
  // and return scrollback replay. Server.js tracks WS clients separately and
  // fans out PTY_OUT frames to them.
  // Each attachSession call increments the client count by 1 AND adds a
  // per-connection subscription so PTY_OUT frames are routed to this conn.
  attachSession: async (params, conn) => {
    const id = requireUuid(params.id);
    const session = sessions.get(id);
    if (!session) throw new Error('session not found');
    session.clientCount = (session.clientCount || 0) + 1;
    if (conn) subscribeConn(conn, id);
    const limit = parseInt(params.scrollbackLimit) || 1048576;
    // Issue #12: one concat per attach — the hot reconnect path. Underlying
    // chunks array is preserved across attaches, so repeated reconnects no
    // longer re-allocate-and-free the full scrollback per call.
    let full = concatScrollback(session.scrollback);
    if (full.length > limit) full = full.slice(-limit);
    // Re-assert bracketed-paste mode for the freshly-attached terminal. If the
    // app turned it on but the enable sequence has scrolled out of `full`, the
    // new xterm would otherwise default to off and break multi-line paste.
    // Prepending is safe: any 2004 toggles inside the replay still apply in
    // order, so the final state matches what the app actually wants.
    // (concatScrollback returns a UTF-8 string; the marker is pure ASCII.)
    if (session.bracketedPaste) full = '\x1b[?2004h' + full;
    return { clients: session.clientCount, scrollback: full };
  },

  detachSession: async (params, conn) => {
    const id = requireUuid(params.id);
    const session = sessions.get(id);
    if (conn) unsubscribeConn(conn, id);
    if (!session) return { ok: true };
    session.clientCount = Math.max(0, (session.clientCount || 0) - 1);
    return { clients: session.clientCount };
  },

  // Flush sessions.json + scrollback files to disk synchronously.
  // Used by server.js on graceful shutdown and by tests before worker restart.
  // force=true so we write every session regardless of dirty flag — shutdown
  // must not lose scrollback.
  flushState: async () => {
    saveSessionConfigs();
    await saveAllScrollback(true, true);
    return { ok: true };
  },

  // Test-only: artificially age lastActivity/lastHookActivity.
  ageSession: async (params) => {
    const session = sessions.get(params.id);
    if (!session) throw new Error('session not found');
    if (params.lastActivity !== undefined) session.lastActivity = params.lastActivity;
    if (params.lastHookActivity !== undefined) session.lastHookActivity = params.lastHookActivity;
    return { ok: true };
  },

  // Test-only: inject a scrollback payload of roughly `bytes` size so tests
  // can exercise the periodic-save path with realistic payloads without
  // having to coax the PTY into producing megabytes of output.
  // Test-only: feed bytes through the exact PTY-output path real term.onData
  // uses (scrollback append/trim, dirty, bracketed-paste, API-error sniff,
  // fan-out). Lets tests exercise API-error detection without a real Claude.
  __testInjectOutput: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    processPtyOutput(session, Buffer.from(String(params.data || ''), 'utf8'));
    return { ok: true, apiError: !!session.apiError };
  },

  // #268 - bring this session's armed auto-resume timer due NOW and run it, exactly as
  // its setTimeout would have: same function, same captured resetAt, synchronously
  // inside this call. `{ armed: false }` when nothing is armed, which is the answer a
  // cancel test needs - and if a cancel under test were removed, the timer it should
  // have destroyed would fire right here, so "nothing fired" is a decision rather than
  // a window that had not elapsed yet. `peek: true` reports the due time (the worker's
  // own resetAt + delay arithmetic) without firing.
  __testAutoResumeDue: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const timer = session._autoResumeTimer;
    if (!timer) return { armed: false };
    const fireAt = timer._wtFireAt;
    if (params.peek) return { armed: true, fireAt };
    clearTimeout(timer);
    timer._wtFire();
    return { armed: true, fireAt };
  },

  // Returns the exact byte-strings written to the PTY via termWrite (the
  // auto-recovery submit path). Lets specs verify Enter is sent as CR, not LF.
  __testGetWrites: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    return { writes: (session._testWrites || []).slice() };
  },

  __testInjectScrollback: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const bytes = Math.max(0, parseInt(params.bytes) || 0);
    const skipTrim = !!params.skipTrim; // test-only: let test #10 inject beyond cap
    if (bytes > 0) {
      const chunk = 'x'.repeat(1024);
      let written = 0;
      while (written < bytes) {
        const take = Math.min(chunk.length, bytes - written);
        const piece = take === chunk.length ? chunk : chunk.slice(0, take);
        appendScrollback(session.scrollback, piece);
        written += take;
      }
      if (!skipTrim) trimScrollback(session.scrollback, MAX_SCROLLBACK_SIZE);
      // Issue #10: mimic term.onData's dirty marking so tests exercise the
      // same code path real PTY output takes.
      session.dirty = true;
    }
    return { size: session.scrollback.totalLen, chunks: session.scrollback.chunks.length };
  },

  // Test-only (Issue #12): inject a specific chunk into scrollback without
  // trimming, and optionally read it back. Exposes the chunked layout for
  // tests that verify reads don't clobber the underlying chunks array.
  __testInjectScrollbackChunk: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const data = String(params.data || '');
    if (data.length > 0) {
      appendScrollback(session.scrollback, data);
      trimScrollback(session.scrollback, MAX_SCROLLBACK_SIZE);
      session.dirty = true;
    }
    return {
      totalLen: session.scrollback.totalLen,
      numChunks: session.scrollback.chunks.length,
    };
  },

  // Test-only (Issue #13): inject a Buffer chunk from hex-encoded bytes. The
  // IPC JSON envelope can't round-trip arbitrary binary bytes in a string
  // (non-UTF-8 sequences get replacement-char'd), so tests pass the bytes
  // as a hex string and we decode here.
  __testInjectScrollbackBytes: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    const hex = String(params.hex || '');
    if (hex.length > 0) {
      if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
        throw new Error('hex must be an even-length hex string');
      }
      const buf = Buffer.from(hex, 'hex');
      // Mimic term.onData: track bracketed-paste mode from the injected bytes.
      const bp = scanBracketedPaste(buf);
      if (bp !== null) session.bracketedPaste = bp;
      appendScrollback(session.scrollback, buf);
      trimScrollback(session.scrollback, MAX_SCROLLBACK_SIZE);
      session.dirty = true;
    }
    return {
      totalLen: session.scrollback.totalLen,
      numChunks: session.scrollback.chunks.length,
    };
  },

  // Test-only (Issue #13): return the concatenated scrollback bytes as a
  // hex-encoded string so tests can verify exact byte-level content
  // (including non-UTF-8 sequences) without the JSON-IPC UTF-8 round-trip
  // that getScrollback does.
  __testScrollbackBytesHex: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    if (session.scrollback.chunks.length === 0) return { hex: '' };
    const buf = session.scrollback.chunks.length === 1
      ? session.scrollback.chunks[0]
      : Buffer.concat(session.scrollback.chunks);
    return { hex: buf.toString('hex') };
  },

  // Test-only (Issue #13): assert that the scrollback chunk list is all
  // Buffers — exposes the runtime invariant so tests can check it directly.
  __testScrollbackChunkTypes: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    let allBuffers = true;
    let firstNonBufferIdx = -1;
    for (let i = 0; i < session.scrollback.chunks.length; i++) {
      if (!Buffer.isBuffer(session.scrollback.chunks[i])) {
        allBuffers = false;
        firstNonBufferIdx = i;
        break;
      }
    }
    return { allBuffers, firstNonBufferIdx, numChunks: session.scrollback.chunks.length };
  },

  // Test-only (Issue #12): read scrollback chunk metadata for assertions
  // about the internal layout (number of chunks, totalLen). Doesn't return
  // the raw chunks themselves to keep the IPC payload small.
  __testScrollbackMeta: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const session = sessions.get(requireUuid(params.id));
    if (!session) throw new Error('session not found');
    return {
      totalLen: session.scrollback.totalLen,
      numChunks: session.scrollback.chunks.length,
    };
  },

  // Test-only: explicitly trigger periodic-style save path (async, non-sync
  // writes). Resolves after the async loop and its inter-session yields.
  // `force` defaults to false to match the periodic timer's semantics — tests
  // that want to exercise the shutdown path pass force=true.
  __testSaveAllScrollback: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const sync = !!params.sync;
    const force = !!params.force;
    await saveAllScrollback(sync, force);
    return { ok: true };
  },

  // Test-only (Issue #16): inspect / reset the Claude session-id detection
  // cache counters. Returns { readdirCount, cacheSize } and optionally resets
  // the readdir counter (params.reset === true). Tests use readdirCount to
  // assert that a sequence of detection calls hit the cache instead of
  // walking the dir.
  __testClaudeDetectCounters: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const before = _claudeDetectReaddirCount;
    if (params && params.reset) _claudeDetectReaddirCount = 0;
    if (params && params.clearCache) _claudeSessionIdCache.clear();
    return { readdirCount: before, cacheSize: _claudeSessionIdCache.size };
  },

  // Test-only (Issue #16): invoke detectClaudeSessionIdFromDir directly for
  // a given cwd. Returns { sessionId } — null if no .jsonl found. This
  // decouples the test from the full createSession path (which would spawn
  // a real shell), letting us exercise the cache in isolation.
  __testDetectClaudeSessionId: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const cwd = String(params.cwd || '');
    return { sessionId: detectClaudeSessionIdFromDir(cwd) };
  },

  // Test-only (#23): exercise ownClaudeSessionId's start-time gate with a
  // synthetic session (cwd + autoCommand + startedAt), without spawning a
  // real shell. Proves a new session in a used folder starts fresh.
  __testOwnClaudeSessionId: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    return {
      sessionId: ownClaudeSessionId({
        cwd: String(params.cwd || ''),
        autoCommand: String(params.autoCommand || ''),
        startedAt: Number(params.startedAt) || 0,
      }),
    };
  },

  // Test-only (Issue #15): flood the calling conn with JSON frames of the
  // given size on the NEXT tick, then emit a `__testFloodResult` event frame
  // reporting counts. Returns immediately so the RPC reply can be sent
  // BEFORE the flood starts (otherwise a paused reader would never see the
  // RPC reply because the flood fills the write buffer).
  //
  // Callers use this pattern:
  //   1. await RPC reply (confirms worker received the request)
  //   2. pause reads
  //   3. the worker's flood runs on the next tick; backpressure trips
  //   4. caller resumes reads later and collects the __testFloodResult event
  //      to confirm what happened
  __testFloodConn: async (params, conn) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const frames = Math.max(1, parseInt(params.frames) || 1);
    const bytes = Math.max(1, parseInt(params.bytes) || 1024);
    const delayMs = Math.max(0, parseInt(params.delayMs) || 0);
    const payload = Buffer.alloc(bytes, 0x41);
    const frame = ipc.encodeFrame(ipc.TYPE_JSON, payload);
    const doFlood = () => {
      let sent = 0, falseReturns = 0;
      for (let i = 0; i < frames; i++) {
        if (conn._closed) break;
        let ok = false;
        try { ok = conn.send(frame); } catch { ok = false; break; }
        sent++;
        if (!ok) {
          falseReturns++;
          if (!conn._wtBehind) {
            conn._wtBehind = true;
            conn._wtBehindSince = Date.now();
          }
          break;
        }
      }
      // Emit a result event. When the peer eventually drains and reads it,
      // they can assert on the recorded state.
      try {
        conn.send(ipc.encodeJson({
          event: '__testFloodResult',
          params: {
            sent, falseReturns,
            isBehind: !!conn._wtBehind,
            closed: !!conn._closed,
            writeQueueBytes: conn.writeQueueBytes,
          },
        }));
      } catch {}
    };
    setTimeout(doFlood, delayMs);
    return { ok: true };
  },

  // Test-only: measure the worker's event-loop block time during a save.
  // Starts a setImmediate probe loop, runs saveAllScrollback, and reports
  // the longest gap between probe ticks. A non-yielding (blocking) save
  // produces one huge gap equal to the save's total duration; a yielding
  // save produces many small gaps because setImmediate fires between
  // per-session iterations.
  __testMeasureSaveBlock: async (params) => {
    if (!process.env.WT_TEST) throw new Error('test-only RPC');
    const sync = !!params.sync;
    // Default to force=true so the measurement is meaningful even if
    // sessions aren't dirty — tests want to measure the save itself,
    // not whether the dirty-skip short-circuits.
    const force = params.force === undefined ? true : !!params.force;
    const gaps = [];
    let last = Date.now();
    let probing = true;
    function probe() {
      const now = Date.now();
      gaps.push(now - last);
      last = now;
      if (probing) setImmediate(probe);
    }
    setImmediate(probe);
    const start = Date.now();
    await saveAllScrollback(sync, force);
    const duration = Date.now() - start;
    probing = false;
    // Wait one tick so the probe stops cleanly.
    await new Promise(r => setImmediate(r));
    let maxGap = 0;
    for (const g of gaps) if (g > maxGap) maxGap = g;
    return { duration, maxGap, ticks: gaps.length };
  },
};

async function handleRpc(conn, msg) {
  const _t0 = _LATENCY_DEBUG ? performance.now() : 0;
  const handler = rpcHandlers[msg.method];
  if (!handler) {
    conn.send(ipc.encodeJson({ id: msg.id, error: `unknown method: ${msg.method}` }));
    return;
  }
  try {
    const result = await handler(msg.params || {}, conn);
    conn.send(ipc.encodeJson({ id: msg.id, result }));
  } catch (e) {
    conn.send(ipc.encodeJson({ id: msg.id, error: e.message || String(e) }));
  }
  if (_LATENCY_DEBUG) {
    const dur = performance.now() - _t0;
    if (dur > 30) console.log(`[slow-op] ${new Date().toISOString()} rpc:${msg.method} dur=${dur.toFixed(0)}ms`);
  }
}

// --- Startup: restore sessions from disk ----------------------------------
function restoreSessionsOnStartup() {
  const { saved, safeToSave } = loadSessionConfigs();
  restoreSessions(saved);
  // Only now is the map this process's own answer to "which sessions exist" (#918).
  _sessionListOwned = safeToSave;
  _sessionListBlocked = !safeToSave;
  saveSessionConfigs();
}

function restoreSessions(saved) {
  if (saved.length === 0) {
    // Match legacy behavior: create a default session so the server has at least one.
    // Tests rely on getSessions() returning a non-empty list by default.
    if (!process.env.WT_WORKER_NO_DEFAULT) {
      try {
        createSession(crypto.randomUUID(), getDefaultCwd(), 'Default', '', null, null);
        log('created default session');
      } catch (e) {
        log(`failed to create default session: ${e.message}`);
      }
    }
    return;
  }
  log(`restoring ${saved.length} session(s) from ${SESSIONS_FILE}`);
  for (const cfg of saved) {
    try {
      // #924 - an id an older worker read out of a flag or a word is not a conversation.
      if (cfg.claudeSessionId && !UUID_RE.test(cfg.claudeSessionId)) cfg.claudeSessionId = null;
      const original = cfg.autoCommand || '';
      // Resolve the command to actually run at the restored prompt. Known Claude
      // conversations reattach with `--resume <id>`; an unknown-id claude session
      // starts fresh (NO implicit `--continue`, which would hijack the last
      // conversation in the cwd — #23). See lib/restore-command.js for rationale.
      const runCmd = resolveRestoreRunCommand(cfg);
      let savedScrollback = loadScrollback(cfg.id);
      // The restored session gets a FRESH shell in the NORMAL screen buffer. If the
      // saved scrollback ends mid-alt-screen (Claude killed in fullscreen, so it never
      // emitted ?1049l), replaying it as-is strands xterm in the alt buffer — a frozen
      // stale frame sitting over a live normal-mode shell, which reads to the user as
      // "I can't type". Append a corrective ?1049l so the replay lands back in the
      // normal buffer; a resumed Claude that re-enters fullscreen re-emits ?1049h itself.
      if (savedScrollback.length && endsInAltScreen(Buffer.concat(savedScrollback).toString('latin1'))) {
        savedScrollback = savedScrollback.concat(Buffer.from('\x1b[?1049l', 'latin1'));
      }
      // cfg.agent is absent for sessions persisted before the field existed; null
      // there means "infer from the command", preserving their behaviour on restore.
      const session = createSession(cfg.id, cfg.cwd, cfg.name, original, savedScrollback, cfg.claudeSessionId || null, runCmd, cfg.agent || null);
      // #69 — restore the ABSOLUTE reset deadline (and which window is already
      // handled) so a cold restart re-arms the same wall-clock timer rather than
      // losing track of it; armAutoResumeTimer fires almost immediately (catch-up)
      // if that deadline already passed while the worker was down.
      if (cfg.fiveHResetAt) {
        session.fiveHResetAt = cfg.fiveHResetAt;
        session.autoResumeFiredForResetAt = cfg.autoResumeFiredForResetAt || null;
        armAutoResumeTimer(session);
      }
    } catch (e) {
      const kept = sessionStore.unrestoredRecord(cfg || {});
      if (kept && kept.id) _unrestored.push(kept);
      console.error(`[pty-worker] could not restore session ${cfg && cfg.id}: ${e.message} - ${kept ? 'its record is kept for the next start' : 'dropped, it has failed for 30 days'}`);
    }
  }
}

// --- Main ------------------------------------------------------------------
const server = ipc.createServer(PIPE_PATH);
server.listening().then(() => {
  log(`listening on ${PIPE_PATH}`);
  // Restore sessions AFTER pipe is listening, so tests that create sessions via
  // RPC won't race with restore.
  restoreSessionsOnStartup();
}).catch((err) => {
  console.error(`[pty-worker] failed to listen on ${PIPE_PATH}:`, err.message);
  process.exit(1);
});

server.on('connection', (conn) => {
  log('web.js connected');
  attachedConnections.add(conn);
  // Issue #15 (revisited): we no longer drop PTY_OUT frames at the 64 KB
  // socket highWaterMark; only the 50 MB hard cap in lib/ipc.js protects
  // against genuine runaway slow consumers. The _wtBehind flag here is
  // purely diagnostic — the 'drain' event logs how long the conn was
  // briefly behind so latency regressions remain observable in logs.
  conn._wtBehind = false;
  conn._wtBehindSince = 0;
  conn.on('drain', () => {
    if (!conn._wtBehind) return;
    const ms = Date.now() - (conn._wtBehindSince || Date.now());
    log(`conn drained — PTY_OUT caught up after ${ms}ms behind`);
    conn._wtBehind = false;
    conn._wtBehindSince = 0;
  });
  conn.on('overflow', (err) => {
    log('conn overflow — IPC queue limit exceeded, destroying connection:', err.message);
  });
  conn.on('frame', (frame) => {
    if (frame.type === ipc.TYPE_JSON) {
      let msg;
      try { msg = JSON.parse(frame.payload.toString('utf8')); } catch { return; }
      if (msg && typeof msg.method === 'string' && typeof msg.id === 'number') {
        handleRpc(conn, msg);
      }
      return;
    }
    if (frame.type === ipc.TYPE_PTY_IN) {
      // Binary keystroke frame from web.js — write to the session's PTY, honouring how
      // this session's agent reads a submit CR (writeUserInput).
      let parsed;
      try { parsed = ipc.parsePtyFrame(frame); } catch { return; }
      const session = sessions.get(parsed.sessionId);
      if (!session) return;
      try { writeUserInput(session, parsed.data); } catch {}
      session.lastUserInput = Date.now();
      return;
    }
    // Other binary types are ignored server-side.
  });
  conn.on('close', () => {
    // Release the client-count references held by this connection's
    // attachments, so sessions no longer broadcast to a gone conn.
    const subs = connSubs.get(conn);
    if (subs) {
      for (const [sid, count] of subs) {
        const s = sessions.get(sid);
        if (!s) continue;
        s.clientCount = Math.max(0, (s.clientCount || 0) - count);
      }
      connSubs.delete(conn);
    }
    attachedConnections.delete(conn);
    log('web.js disconnected');
  });
  conn.on('error', (err) => log('conn error:', err.message));
});

server.on('error', (err) => {
  console.error('[pty-worker] server error:', err.message);
});

// Periodic scrollback save (every 30s). Async with per-session yield so a
// cluster of large scrollbacks doesn't freeze the event loop in one tick.
// Issue #10: force=false skips sessions whose scrollback hasn't changed
// since their last save — 10 idle sessions × ~2 MB = ~20 MB not rewritten
// every 30s.
const scrollbackTimer = setInterval(() => {
  saveAllScrollback(false, false).catch(e => log('periodic scrollback save failed:', e.message));
}, 30000);
scrollbackTimer.unref();

// --- Graceful shutdown ----------------------------------------------------
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received — shutting down`);
  // Kick a 3s hard-exit fallback immediately so a stuck async save can't
  // hang the process forever.
  setTimeout(() => process.exit(0), 3000).unref();
  try {
    saveSessionConfigs();
    // force=true: shutdown must save every session regardless of dirty flag.
    await saveAllScrollback(true, true);
  } catch (e) { log('shutdown save error:', e.message); }
  try { await server.close(); } catch {}
  process.exit(0);
}

function runShutdown(sig) { shutdown(sig).catch(e => log('shutdown error:', e && e.message)); }
process.on('SIGINT', () => runShutdown('SIGINT'));
process.on('SIGTERM', () => runShutdown('SIGTERM'));
process.on('SIGHUP', () => runShutdown('SIGHUP'));
if (process.platform === 'win32') {
  process.on('SIGBREAK', () => runShutdown('SIGBREAK'));
}
process.on('exit', () => {
  // The event loop is stopped here — must be strictly synchronous.
  try { saveSessionConfigs(); saveAllScrollbackSync(); } catch {}
});
