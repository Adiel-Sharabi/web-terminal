'use strict';
// #774 - the Duet bridge KEEPER: the I/O half. Every RULE (liveness, the debounce, the backoff and the cap, the words of a push, the
// stale restart marker) is lib/duet-bridge-keeper.js, proven in tests/duet-bridge-keeper.spec.js; this file reads the machine's facts,
// hands them to `K.step`, and performs what it returns. It is proven in tests/duet-bridge-keeper-cli.spec.js with a fake clock, REAL
// stub HTTP servers, a temp bridge folder and a stub ntfy relay.
//
// Run by `duet-bridge.js keep` (a boot task, no window). It NEVER types into the bridge: no `/input`, no `/prompt`, no key, no
// `typeInto` anywhere on this path (the composer may hold the owner's draft; a gate in the spec greps this file). It restarts only through
// the kit's own `startLocal(.., {restart: true})`, in process, under the kit's per-host lock.
//
// Files, all inside the bridge folder (no token, topic, email or path is ever written to the first two):
//   keeper.lock   {pid, startMs}  created `wx`; a second keeper exits 2 and touches nothing
//   keeper.json   the heartbeat (`K.heartbeat`) + the machine's state (`machine`), atomic tmp+rename every poll
//   logs/keeper.log   one line per event, rotated at 1 MB, three files kept
// Test knobs: WT_KEEPER_POLL_MS (a subprocess), WT_KEEPER_TASK_NAME (the installer), WT_CONFIG_FILE (where the ntfy target is read from).
// The boot task (`keeper-install`, Windows only) is at the end of this file: S4U, no window, started by running it, never judged by an exit code.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const K = require('../lib/duet-bridge-keeper');
const D = require('../lib/duet-bridge');
const account = require('../lib/claude-account');
const { readFreeze, freezeFile } = require('../lib/usage-freeze');
const { sendNtfy, ntfyTarget } = require('../lib/notify-push');
const lease = require('../lib/lease-cleanup');

const REPO = path.resolve(__dirname, '..');
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_FILES = 3; // keeper.log, keeper.log.1, keeper.log.2
const NTFY_TIMEOUT_MS = 10000;
const NTFY_RETRY_MS = 60000;
const FRESH_LOCK_MS = 5000; // a lock file that does not parse yet may be one being written right now

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const clip = (s, n) => String(s).slice(0, n);
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
const configFile = () => process.env.WT_CONFIG_FILE || path.join(REPO, 'config.json');

/** The ntfy target the owner configured: the value at [keyPath] (bridge.json's `ntfy`, a dotted key path into the server config; default `claudeAccountAutoSwitch.ntfy`, the
 *  account-switch notices' target), read by the one shape reader (`ntfyTarget`). null = none, a path that leads nowhere, or an unreadable file. */
function ntfyTargetOf(file, keyPath = D.DEFAULT_NTFY) {
  let v;
  try { v = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  for (const k of String(keyPath).split('.')) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.prototype.hasOwnProperty.call(v, k)) return null;
    v = v[k];
  }
  return ntfyTarget(v);
}

// ---------------------------------------------------------------- the log (K18)

/** `log(line)`: one line with a UTC time, tokens scrubbed, clipped; rotated before it would pass [maxBytes]. Never throws: a full disk must not stop the keeper. */
function makeLog(file, now, maxBytes = LOG_MAX_BYTES) {
  return (line) => {
    try {
      const text = `${new Date(now()).toISOString()} ${clip(D.scrubTokens(String(line)).replace(/\s+/g, ' ').trim(), 300)}\n`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let size = 0;
      try { size = fs.statSync(file).size; } catch { /* no log yet */ }
      if (size + text.length > maxBytes) {
        for (let i = LOG_FILES - 1; i >= 1; i--) {
          const from = i === 1 ? file : `${file}.${i - 1}`;
          try { fs.rmSync(`${file}.${i}`, { force: true }); fs.renameSync(from, `${file}.${i}`); } catch { /* the older one is simply missing */ }
        }
      }
      fs.appendFileSync(file, text, { mode: 0o600 });
    } catch { /* best effort */ }
  };
}

// ---------------------------------------------------------------- the single-instance lock (K17)

/** -> `{ok: true}` or `{ok: false, pid}`. Touches nothing when another keeper holds it. Stale only by `K.lockStale` (a dead pid, or a pid that started at another time). */
async function takeLock(kit, lay, d) {
  const mine = await d.processStart(process.pid).catch(() => ({ known: false }));
  const body = JSON.stringify({ pid: process.pid, startMs: mine && mine.known && typeof mine.startMs === 'number' ? mine.startMs : null });
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const fd = fs.openSync(lay.keeperLock, 'wx', 0o600); fs.writeSync(fd, body); fs.closeSync(fd); return { ok: true }; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const raw = kit.readText(lay.keeperLock);
    let cur = null;
    try { cur = JSON.parse(raw); } catch { /* unreadable or empty */ }
    if (!cur) { // unreadable: a keeper may be writing it this very moment
      let age = Infinity;
      try { age = Date.now() - fs.statSync(lay.keeperLock).mtimeMs; } catch { /* gone: try again */ }
      if (age < FRESH_LOCK_MS) return { ok: false, pid: null };
    }
    const alive = Boolean(cur) && Number.isInteger(cur.pid) && kit.isAlive(cur.pid);
    const ps = alive ? await d.processStart(cur.pid).catch(() => ({ known: false })) : { known: false };
    let beat = false;
    if (kit.readJson(lay.keeperJson)) beat = K.heartbeatStale(kit.readJson(lay.keeperJson), d.now(), d.pollMs);
    else { try { beat = d.now() - fs.statSync(lay.keeperLock).mtimeMs > K.HEARTBEAT_STALE_POLLS * d.pollMs; } catch { /* gone: the next round takes it */ } } // no heartbeat yet: the lock's own age says whether its keeper ever came up
    if (!K.lockStale(cur, { alive, startMs: ps && ps.known ? ps.startMs : undefined, heartbeatStale: beat })) return { ok: false, pid: cur.pid };
    if (kit.readText(lay.keeperLock) === raw) kit.rmIf(lay.keeperLock); // never the lock another keeper took meanwhile
  }
  return { ok: false, pid: null };
}
const releaseLock = (kit, lay) => { const cur = kit.readJson(lay.keeperLock); if (cur && cur.pid === process.pid) kit.rmIf(lay.keeperLock); };

// ---------------------------------------------------------------- state across keeper restarts

/** The machine's state as the last keeper left it, or a fresh one. The restart cap and the failure count must survive a keeper that dies (a crash loop must not dodge the cap). */
function restore(file, now, day) {
  const base = K.initialState(now, day);
  const m = file && typeof file === 'object' ? file.machine : null;
  if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.mode !== 'string') return base;
  const out = { ...base };
  for (const k of Object.keys(base)) if (k in m && (m[k] === null || base[k] === null || typeof m[k] === typeof base[k])) out[k] = m[k];
  for (const k of ['sent', 'tokens']) if (!out[k] || typeof out[k] !== 'object') out[k] = {};
  const a = out.attempt;
  const num0 = (x) => typeof x === 'number' && Number.isFinite(x);
  for (const k of ['serverDownSince', 'unknownSince', 'skippedSince', 'lastSeenUpAt', 'lastRestartAt']) if (out[k] !== null && !num0(out[k])) out[k] = null; // a time that is no number would make every later comparison NaN
  if (a !== null && !(a && typeof a === 'object' && !Array.isArray(a) && num0(a.at) && (a.aliveAt === null || num0(a.aliveAt)))) out.attempt = null; // a corrupt file must not park the keeper in `starting`
  return out;
}

// ---------------------------------------------------------------- what the machine asks of the world (one poll's facts)

/** `'alive' | 'dead' | 'unknown'`: the registry files, kill(0), and ONE process-start read per live file of the bridge (never for another session's file). */
async function readClaude(kit, lay, d, lastSession) {
  const dir = path.join(lay.claudeHome, 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)); } catch { /* no registry yet */ }
  const files = names.map((n) => kit.readJson(path.join(dir, n))).filter(Boolean);
  const procs = {};
  for (const f of K.bridgeFiles({ files, lastSession, cwd: lay.home })) {
    if (procs[f.pid]) continue;
    if (!kit.isAlive(f.pid)) { procs[f.pid] = { alive: false }; continue; }
    const ps = d.platform === 'win32' ? await d.processStart(f.pid).catch(() => ({ known: false })) : { known: false };
    procs[f.pid] = { alive: true, known: Boolean(ps && ps.known), startMs: ps && ps.known ? ps.startMs : undefined };
  }
  return K.claudeVerdict({ files, procs, lastSession, cwd: lay.home, platform: d.platform });
}

/** This server's own answer: `{up, t, rows}` with the bridge rows of THIS server. A server that does not answer (or has no credential here) is down. */
async function readServer(kit) {
  let t;
  try { t = kit.ownTarget(); } catch { return { up: false }; }
  const r = await kit.api(t, 'GET', '/api/sessions', undefined, 8000);
  if (r.status !== 200 || !Array.isArray(r.json)) return { up: false };
  return { up: true, t, rows: kit.D.bridgeRows({ sessions: r.json.map((x) => ({ ...x, server: 'this' })) }) };
}

/** Another host's live bridge row, read from the cluster list (K9). A graph that cannot be read is no evidence: the kit's start gate refuses on it. */
async function otherHostRunsBridge(kit, t) {
  try {
    const { graph, self } = await kit.clusterGraph(t);
    return kit.D.bridgeRows(graph).some((r) => r.server !== self);
  } catch { return false; }
}

const readStopped = (kit, lay) => {
  const raw = kit.readText(lay.stopped);
  if (raw === null) return { stopped: false, marker: null };
  let marker = null;
  try { marker = JSON.parse(raw); } catch { /* a hand-written marker still stops the keeper */ }
  return { stopped: true, marker };
};

/** One poll's observation for `K.step`. [c]: the loop's context (`kit, lay, d, state, now, log, tokenAt`; `c.now` is this poll's time). Updates `c.tokenAt`. */
async function observe(c) {
  const { kit, lay, d } = c;
  const now = c.now;
  const lastSession = (kit.readText(lay.lastSession) || '').trim().toLowerCase();
  const hasLastSession = D.UUID_RE.test(lastSession);
  const claude = await readClaude(kit, lay, d, hasLastSession ? lastSession : '');
  let { stopped, marker } = readStopped(kit, lay);
  if (stopped && K.restartMarkerStale(marker, now, { claude }) && !D.lockHeld(kit.readJson(lay.lock), { now, isAlive: kit.isAlive })) { // a restart that died half way (no start is running now): remove ONLY that marker
    kit.rmIf(lay.stopped);
    c.log('removed the restart marker a dead restart left behind');
    stopped = false;
  }
  const frozen = Boolean(readFreeze(freezeFile()));
  const server = await readServer(kit);
  let row = null;
  const mine = server.up && server.rows[0] ? server.rows[0] : null;
  if (mine) {
    const rs = D.rowState(mine, { age: mine.createdAt ? now - mine.createdAt : 0 });
    // a start screen is stuck whatever the registry says (claude has not registered yet); "not ready after 90 s" is stuck only while claude lives (a dead one is restarted)
    row = { state: rs.state === 'stuck' && !mine.blocked && claude !== 'alive' ? 'starting' : rs.state };
  }
  const standby = server.up && claude === 'dead' && !stopped && !frozen && c.state.downPolls >= K.DOWN_CONFIRM_POLLS - 1 ? await otherHostRunsBridge(kit, server.t) : false;
  const login = account.readConfigDirLogin(lay.claudeHome);
  const obs = {
    server: server.up ? 'up' : 'down', claude, row, stopped, frozen, standby, hasLastSession,
    login: login && typeof login.refreshExpiresAt === 'number' ? { expiresAt: login.refreshExpiresAt } : null,
  };
  if (c.tokenAt === null || now - c.tokenAt >= K.TOKEN_CHECK_MS || now < c.tokenAt) { // at start and every 6 h, not every poll
    c.tokenAt = now;
    obs.tokens = [];
    let cfg = null;
    try { cfg = kit.loadConfig(lay); } catch { /* no bridge.json: the kit's preflight says so; nothing to check */ }
    for (const s of cfg ? cfg.servers : []) {
      const tk = await kit.tokenSelf(s, lay);
      if (tk.state === 'ok') obs.tokens.push({ id: hash(s.name), expiresAt: tk.expiresAt, refused: false });
      else if (tk.state === 'refused') obs.tokens.push({ id: hash(s.name), expiresAt: null, refused: true });
      // missing / redirect / did not answer: no verdict about THE TOKEN (the first is a preflight problem, the last a server that is down)
    }
  }
  return obs;
}

// ---------------------------------------------------------------- the loop

function defaults(deps) {
  return {
    now: Date.now, sleep: realSleep, pollMs: num(process.env.WT_KEEPER_POLL_MS, K.POLL_MS), processStart: lease.processStart, platform: process.platform,
    fetchImpl: undefined, ntfyTimeoutMs: NTFY_TIMEOUT_MS, ntfyRetryMs: NTFY_RETRY_MS, localDay: K.localDay, maxPolls: Infinity, shouldStop: () => false,
    logMaxBytes: LOG_MAX_BYTES, ...deps,
  };
}

/** The loop. [kit]: the kit's own I/O (`scripts/duet-bridge.js` exports it; a test may pass a fake). [deps]: the clock, the sleep, `processStart`, the fetch for ntfy and the
 *  retry/timeout of a push (a test injects them), `maxPolls`, `shouldStop`. -> `{exit: 0}` or `{exit: 2, pid}` (another keeper runs: nothing was touched). */
async function keepLoop(kit, deps = {}) {
  const d = defaults(deps);
  const lay = kit.D.layout(kit.bridgeHome());
  if (!fs.existsSync(lay.home)) throw new kit.D.BridgeRefusal('the bridge folder does not exist on this host: run "duet-bridge.js install"');
  const lock = await takeLock(kit, lay, d);
  if (!lock.ok) return { exit: 2, pid: lock.pid };
  try {
    const log = makeLog(lay.keeperLog, d.now, d.logMaxBytes);
    const pending = new Set();
    const c = { kit, lay, d, log, tokenAt: null, state: null, now: 0 };
    let alerts = 'ok';
    let lastSkip = '';
    const t0 = d.now();
    c.state = restore(kit.readJson(lay.keeperJson), t0, d.localDay(t0));
    log(`keeper started (poll ${Math.round(d.pollMs / 1000)} s)`);

    /** Where an alert goes: bridge.json's `ntfy` key path (the default when there is no readable bridge.json). */
    const alertTarget = () => {
      let key = D.DEFAULT_NTFY;
      try { key = kit.loadConfig(lay).ntfy; } catch { /* no or invalid bridge.json: the default */ }
      return ntfyTargetOf(configFile(), key);
    };
    /** The heartbeat and the machine's state. A write that fails (a reader holding the file, a full disk) is logged and the next poll writes again: it must never stop the keeper. */
    const persist = (now) => {
      try {
        const target = alertTarget();
        const a = !target ? 'not configured' : alerts === 'undelivered' ? 'undelivered' : 'ok';
        kit.writeAtomic(lay.keeperJson, `${JSON.stringify({ ...K.heartbeat(c.state, now, { alerts: a }), machine: c.state })}\n`);
      } catch (e) { log(`heartbeat not written (${clip((e && (e.code || e.message)) || e, 40)})`); }
    };

    /** One push, never awaited by the poll: a hung relay cannot stop the loop. One retry, then it is logged undelivered and given up (no storm). */
    const sendPush = (action) => {
      const msg = K.pushMessage(action);
      const target = alertTarget();
      if (!target) { log(`alert not sent (${action.kind}): no alert target is configured`); return; }
      const job = (async () => {
        let r = await sendNtfy(target, msg, { fetchImpl: d.fetchImpl, timeoutMs: d.ntfyTimeoutMs, redirect: 'manual' });
        if (!r.ok) {
          log(`alert not delivered (${clip(r.error || r.status, 60)}): one retry`);
          await realSleep(d.ntfyRetryMs);
          r = await sendNtfy(target, msg, { fetchImpl: d.fetchImpl, timeoutMs: d.ntfyTimeoutMs, redirect: 'manual' });
        }
        alerts = r.ok ? 'ok' : 'undelivered';
        log(r.ok ? `alert sent (${action.kind})` : `alert undelivered (${action.kind}): given up`);
      })().catch(() => { alerts = 'undelivered'; });
      pending.add(job);
      job.finally(() => pending.delete(job));
    };

    /** The restart, through the kit's own start path. The guard re-reads the stop marker and the freeze after the kit's lock (a `move` or a freeze that came meanwhile wins). */
    const restart = async () => {
      const out = new kit.Out();
      const guard = () => {
        if (kit.readText(lay.stopped) !== null) return 'a stop marker appeared: left alone';
        if (readFreeze(freezeFile())) return 'a usage freeze began: left alone';
        return null;
      };
      try {
        const code = await kit.startLocal({ except: [], ignoreDown: [] }, out, { restart: true, guard });
        if (code !== 0 && out.data && out.data.removed) return 'skipped'; // another bridge started at the same moment and won
        return 'started'; // code 1 with a session made = not ready yet: the machine judges it by claude's own liveness
      } catch (e) {
        const text = clip(String((e && e.message) || e).split('\n')[0], 160);
        if (e && e.skip) { if (text !== lastSkip) log(`restart left for later: ${text}`); lastSkip = text; return 'skipped'; }
        log(`restart failed: ${text}`);
        return 'runner-error';
      }
    };

    for (let polls = 0; polls < d.maxPolls && !d.shouldStop(); polls++) {
      const now = d.now();
      let obs;
      c.now = now;
      try { obs = await observe(c); } catch (e) { log(`observe failed: ${clip(e && e.message, 120)}`); await d.sleep(d.pollMs); continue; }
      const prevMode = c.state.mode;
      const r = K.step(c.state, obs, now, { pollMs: d.pollMs, localDay: d.localDay });
      c.state = r.state;
      if (c.state.mode !== prevMode) log(`state ${prevMode} -> ${c.state.mode}`);
      for (const a of r.actions) if (a.type === 'push') sendPush(a);
      const go = r.actions.find((a) => a.type === 'restart');
      if (go) {
        persist(now); // BEFORE the restart: a keeper killed in it must not forget the attempt (a crash loop cannot dodge the cap)
        log(`restart ${go.newThread ? '(a NEW conversation: nothing to resume)' : '(resuming the conversation)'}, ${c.state.restartsToday} today`);
        const result = await restart();
        const nr = K.noteResult(c.state, result, d.now());
        c.state = nr.state;
        log(`restart result: ${result}`);
        for (const a of nr.actions) if (a.type === 'push') sendPush(a);
      }
      persist(d.now());
      await d.sleep(d.pollMs);
    }
    await Promise.allSettled([...pending]);
    return { exit: 0 };
  } finally { releaseLock(kit, lay); }
}

const POWERSHELL_DIR = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
/** A boot task's PATH may lack PowerShell's folder, and the process-start read (`lib/lease-cleanup.js`) runs `powershell.exe` by name: put the folder in front, for this process only. */
function ensurePowerShellOnPath() {
  if (process.platform !== 'win32') return;
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  process.env[key] = `${POWERSHELL_DIR()}${path.delimiter}${process.env[key] || ''}`;
}

/** The verb: run the loop until the process is stopped. A second keeper exits 2 and says whose it is. */
async function keep(opts, out, kit) {
  ensurePowerShellOnPath();
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; });
  const r = await keepLoop(kit, { shouldStop: () => stopping });
  if (r.exit === 2) { out.say(`a keeper already runs${r.pid ? ` (pid ${r.pid})` : ''}`); return 2; }
  return 0;
}

// ---------------------------------------------------------------- the boot task (K19, K20)

const DEFAULT_TASK = 'WebTerminal-DuetBridgeKeeper';
const TASK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const IDENTITY_RE = /^[^\\/:*?"<>|\r\n']{1,64}\\[^\\/:*?"<>|\r\n']{1,64}$/; // DOMAIN\user: nothing that could end a quoted string in the script reaches it
/** [s] as a PowerShell single-quoted literal. PowerShell ends such a string at U+0027 AND at the typographic quotes U+2018..U+201B: each is doubled. */
const psq = (s) => `'${String(s).replace(/['\u2018-\u201B]/g, (q) => q + q)}'`;
const psExe = () => path.join(POWERSHELL_DIR(), 'powershell.exe');
const refusal = (kit, m) => new kit.D.BridgeRefusal(m);

function taskName(kit) {
  const n = process.env.WT_KEEPER_TASK_NAME || DEFAULT_TASK;
  if (!TASK_NAME_RE.test(n)) throw refusal(kit, 'WT_KEEPER_TASK_NAME must be letters, digits, dot, dash or underscore');
  return n;
}

/** The registration script (Windows PowerShell 5.1). Every cmdlet carries `-ErrorAction Stop`: `Register-ScheduledTask` raises a NON-terminating error that a `try` skips and that
 *  printed "registered" for a task that did not exist. The identity is a literal handed in by the caller (`$env:USERNAME` is empty in a service session and is never used).
 *  S4U = runs without a window or a stored password; the action is ABSOLUTE (a boot task's PATH has no node); no execution time limit (the default 72 h would end the keeper on day 3); a
 *  failed task is started again 3 times a minute apart; a laptop on battery keeps it; a second instance is ignored (the lock is the second guard). */
function registrationScript({ task, user, node, script, cwd, home }) {
  const args = `"${script}" keep${home ? ` --home "${home}"` : ''}`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$task = ${psq(task)}`,
    `$user = ${psq(user)}`,
    `$action = New-ScheduledTaskAction -Execute ${psq(node)} -Argument ${psq(args)} -WorkingDirectory ${psq(cwd)} -ErrorAction Stop`,
    '$boot = New-ScheduledTaskTrigger -AtStartup -ErrorAction Stop',
    "$boot.Delay = 'PT1M'",
    '$logon = New-ScheduledTaskTrigger -AtLogOn -User $user -ErrorAction Stop',
    '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited -ErrorAction Stop',
    '$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ErrorAction Stop',
    'Register-ScheduledTask -TaskName $task -Action $action -Trigger @($boot, $logon) -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null',
    '$t = Get-ScheduledTask -TaskName $task -ErrorAction Stop',
    "Write-Output ('registered ' + $t.TaskName)",
  ].join('\r\n');
}

function removalScript({ task }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$task = ${psq(task)}`,
    'try { $t = Get-ScheduledTask -TaskName $task -ErrorAction Stop } catch { if ($_.CategoryInfo.Category -eq \'ObjectNotFound\') { Write-Output \'absent\'; exit 0 }; throw }',
    "if ($t.State -eq 'Running') { Stop-ScheduledTask -TaskName $task -ErrorAction Stop }",
    'Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop',
    "Write-Output 'removed'",
  ].join('\r\n');
}

/** Run [text] as a .ps1 (UTF-8 with a BOM: Windows PowerShell 5.1 reads a BOM-less file as the ANSI page) and return what it printed. Throws the first line of its error. */
function runPowerShell(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-keeper-'));
  const file = path.join(dir, 'task.ps1');
  try {
    fs.writeFileSync(file, `\ufeff${text}\r\n`, 'utf8');
    return execFileSync(psExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', windowsHide: true, timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    throw new Error(clip(String((e && e.stderr) || (e && e.stdout) || (e && e.message) || e).split(/\r?\n/).find((l) => l.trim()) || 'the PowerShell step failed', 200));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** `install`: register the boot task as the account that owns the bridge folder, start it, and prove it by what it DOES (a fresh heartbeat), never by an exit code.
 *  [deps]: a test's `platform`, `node`, `run` (the PowerShell runner) and `waitMs`. */
async function install(opts, out, kit, deps = {}) {
  const d = { platform: process.platform, node: process.execPath, run: runPowerShell, waitMs: 90000, ...deps };
  if (d.platform !== 'win32') throw refusal(kit, 'the keeper\'s boot task is built for Windows. On Linux, run "duet-bridge.js keep" from a systemd user unit with Restart=always (a design note: the unit is not built, and a process-start time is not measured there, so the keeper would never restart anything).');
  const task = taskName(kit);
  const home = kit.bridgeHome();
  const lay = kit.D.layout(home);
  if (!fs.existsSync(home)) throw refusal(kit, 'the bridge folder does not exist on this host: run "duet-bridge.js install" first');
  if (!d.node || !path.isAbsolute(d.node) || !fs.existsSync(d.node)) throw refusal(kit, 'the node that runs this script is not an existing absolute path: the task would not find it');
  const who = String(d.run(`[Security.Principal.WindowsIdentity]::GetCurrent().Name\r\n(Get-Acl -LiteralPath ${psq(home)} -ErrorAction Stop).Owner`)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const [user, owner] = who;
  if (!user || !IDENTITY_RE.test(user)) throw refusal(kit, 'could not read the account this runs as');
  if (!owner || owner.toLowerCase() !== user.toLowerCase()) throw refusal(kit, `the bridge folder belongs to ${clip(owner || 'an unknown owner', 80)}, not to ${user}: run this as the account that owns it, so the task can read its login`);
  const defaultHome = path.join(os.homedir(), '.wt-bridge');
  const script = path.join(REPO, 'scripts', 'duet-bridge.js');
  const text = d.run(registrationScript({ task, user, node: d.node, script, cwd: REPO, home: path.resolve(home) === path.resolve(defaultHome) ? '' : path.resolve(home) }));
  if (!/registered /.test(String(text))) throw refusal(kit, 'the boot task was not registered (PowerShell did not confirm it)');
  out.say(`registered the boot task "${task}" for ${user}: it starts one minute after boot and at logon, runs without a window, and is started again up to 3 times if it ends`);
  out.data = { task, user, home: path.resolve(home) };
  const before = Date.now();
  const alreadyRuns = (() => { const hb = kit.readJson(lay.keeperJson); return hb && typeof hb.at === 'number' && hb.at >= before - K.HEARTBEAT_STALE_POLLS * K.POLL_MS; })();
  if (alreadyRuns) { out.say('a keeper already runs here; the new task takes over at the next boot or logon'); out.data.started = false; return 0; }
  d.run(`$ErrorActionPreference = 'Stop'\r\nStart-ScheduledTask -TaskName ${psq(task)} -ErrorAction Stop`);
  const t0 = Date.now();
  let fresh = false;
  while (Date.now() - t0 < d.waitMs && !fresh) { await kit.sleep(1000); const hb = kit.readJson(lay.keeperJson); fresh = Boolean(hb) && typeof hb.at === 'number' && hb.at >= before; }
  const state = String(d.run(`$ErrorActionPreference = 'Stop'\r\n(Get-ScheduledTask -TaskName ${psq(task)} -ErrorAction Stop).State`)).trim();
  out.data.started = fresh && state === 'Running';
  if (!out.data.started) { out.say(`the task was registered but the keeper did not show a heartbeat within ${Math.round(d.waitMs / 1000)} s (task state: ${clip(state, 20)}): look at logs/keeper.log in the bridge folder`); return 1; }
  out.say('started it: the keeper is running (a fresh heartbeat, task state Running)');
  return 0;
}

/** `uninstall`: remove the task (stopping a running keeper through the scheduler), then the keeper's own two files. Never the logs, `bridge.json`, tokens, `claude-home`, `last-session` or `stopped`. */
async function uninstall(opts, out, kit, deps = {}) {
  const d = { platform: process.platform, run: runPowerShell, waitMs: 15000, ...deps };
  if (d.platform !== 'win32') throw refusal(kit, 'the keeper\'s boot task is built for Windows: there is nothing to remove on this host');
  const task = taskName(kit);
  const lay = kit.D.layout(kit.bridgeHome());
  const res = String(d.run(removalScript({ task }))).trim();
  out.say(res === 'absent' ? `the boot task "${task}" is not registered` : `removed the boot task "${task}"`);
  const lock = kit.readJson(lay.keeperLock);
  const t0 = Date.now();
  while (lock && Number.isInteger(lock.pid) && kit.isAlive(lock.pid) && Date.now() - t0 < d.waitMs) await kit.sleep(250);
  if (lock && Number.isInteger(lock.pid) && kit.isAlive(lock.pid)) { out.say(`a keeper that was not started by the task still runs (pid ${lock.pid}): stop it, then delete keeper.json and keeper.lock in the bridge folder`); return 1; }
  kit.rmIf(lay.keeperJson);
  kit.rmIf(lay.keeperLock);
  out.say('removed the keeper\'s heartbeat and lock; the log, the login, the tokens and the bridge\'s settings are untouched');
  return 0;
}

module.exports = { psq, keep, keepLoop, makeLog, ntfyTargetOf, takeLock, restore, observe, install, uninstall, registrationScript, removalScript, ensurePowerShellOnPath };
