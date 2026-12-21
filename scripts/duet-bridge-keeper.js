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

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const K = require('../lib/duet-bridge-keeper');
const D = require('../lib/duet-bridge');
const account = require('../lib/claude-account');
const { readFreeze, freezeFile } = require('../lib/usage-freeze');
const { sendNtfy } = require('../lib/notify-push');
const { autoSwitchConfig } = require('../lib/account-autoswitch');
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

/** The ntfy target the owner configured for account-switch notices (`claudeAccountAutoSwitch.ntfy`): the one the keeper reuses, never a second reading of the shape. null = none or the file is unreadable. */
function ntfyTargetOf(file) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? autoSwitchConfig(cfg.claudeAccountAutoSwitch).ntfy : null;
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
    const cur = kit.readJson(lay.keeperLock);
    if (!cur) { // unreadable: a keeper may be writing it this very moment
      let age = Infinity;
      try { age = Date.now() - fs.statSync(lay.keeperLock).mtimeMs; } catch { /* gone: try again */ }
      if (age < FRESH_LOCK_MS) return { ok: false, pid: null };
    }
    const alive = Boolean(cur) && Number.isInteger(cur.pid) && kit.isAlive(cur.pid);
    const ps = alive ? await d.processStart(cur.pid).catch(() => ({ known: false })) : { known: false };
    if (!K.lockStale(cur, { alive, startMs: ps && ps.known ? ps.startMs : undefined })) return { ok: false, pid: cur.pid };
    kit.rmIf(lay.keeperLock);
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
  if (stopped && K.restartMarkerStale(marker, now, { claude })) { // a restart that died half way: remove ONLY that marker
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

    /** The heartbeat and the machine's state. A write that fails (a reader holding the file, a full disk) is logged and the next poll writes again: it must never stop the keeper. */
    const persist = (now) => {
      try {
        const target = ntfyTargetOf(configFile());
        const a = !target ? 'not configured' : alerts === 'undelivered' ? 'undelivered' : 'ok';
        kit.writeAtomic(lay.keeperJson, `${JSON.stringify({ ...K.heartbeat(c.state, now, { alerts: a }), machine: c.state })}\n`);
      } catch (e) { log(`heartbeat not written (${clip((e && (e.code || e.message)) || e, 40)})`); }
    };

    /** One push, never awaited by the poll: a hung relay cannot stop the loop. One retry, then it is logged undelivered and given up (no storm). */
    const sendPush = (action) => {
      const msg = K.pushMessage(action);
      const target = ntfyTargetOf(configFile());
      if (!target) { log(`alert not sent (${action.kind}): no alert target is configured`); return; }
      const job = (async () => {
        let r = await sendNtfy(target, msg, { fetchImpl: d.fetchImpl, timeoutMs: d.ntfyTimeoutMs });
        if (!r.ok) {
          log(`alert not delivered (${clip(r.error || r.status, 60)}): one retry`);
          await realSleep(d.ntfyRetryMs);
          r = await sendNtfy(target, msg, { fetchImpl: d.fetchImpl, timeoutMs: d.ntfyTimeoutMs });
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

/** The verb: run the loop until the process is stopped. A second keeper exits 2 and says whose it is. */
async function keep(opts, out, kit) {
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; });
  const r = await keepLoop(kit, { shouldStop: () => stopping });
  if (r.exit === 2) { out.say(`a keeper already runs${r.pid ? ` (pid ${r.pid})` : ''}`); return 2; }
  return 0;
}

module.exports = { keep, keepLoop, makeLog, ntfyTargetOf, takeLock, restore, observe, install: null, uninstall: null };
