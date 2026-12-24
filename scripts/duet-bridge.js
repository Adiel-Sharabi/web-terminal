#!/usr/bin/env node
'use strict';
// #773 - the Duet bridge KIT's command line: ONE Claude Code session ("the bridge", Remote Control on, its own
// login) through which the owner's Duet app reaches web-terminal, movable between machines.
//
//   node scripts/duet-bridge.js install [--server Name=URL]...   per-machine folder, owner-only ACLs, a bridge token from each entry server
//                                                                (#846: made here, only its hash sent there; else the command to run)
//   node scripts/duet-bridge.js login                            the owner signs the bridge's own claude-home in (interactive)
//   node scripts/duet-bridge.js start   [--host X] [--ignore-down NAME]...
//   node scripts/duet-bridge.js stop    [--host X]
//   node scripts/duet-bridge.js status  [--host X]
//   node scripts/duet-bridge.js restart [--host X]               same local conversation (--resume)
//   node scripts/duet-bridge.js move --to X [--host Y]           stop Y's bridge, start one on X (a new Duet thread)
//   node scripts/duet-bridge.js keep                             #774 the keeper: keeps the bridge running (a boot task runs it; scripts/duet-bridge-keeper.js)
//   node scripts/duet-bridge.js keeper-install | keeper-uninstall   the boot task that runs `keep` (Windows)
//   (internal)  run                                              the session's wrapper: builds claude's argv, spawns it, never loops it
//               check                                            this host's preflight, as JSON for a remote start
//   Every verb takes --json (one object {verb, exit, ok, lines, data}). Exit: 0 ok, 1 refused, 2 usage, 3 two bridges.
//
// This file is I/O only: every RULE (config, argv, ACL verdicts, blockers, the duplicate order) is lib/duet-bridge.js,
// proven in tests/duet-bridge-kit.spec.js; this file is proven against stub servers in tests/duet-bridge-cli.spec.js.
// It never prints a token and never types into the bridge's composer (the runner's typeInto exists and has no caller).
// Test knobs: WT_BRIDGE_HOME, WT_BRIDGE_CLAUDE (a .js runs under node), WT_BRIDGE_POLL_MS, WT_BRIDGE_READY_MS,
// WT_BRIDGE_ADMIN_MEMBERS, and the ones scripts/wt-api.js and lib/usage-freeze.js already have.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const D = require('../lib/duet-bridge');
const { TOKEN_SHAPE, newTokenString, hashOf, idOf } = require('../lib/wt-grants');
const W = require('./wt-api');
const account = require('../lib/claude-account');
const { readFreeze, freezeFile } = require('../lib/usage-freeze');
const { stripAnsi } = require('../lib/ansi');
const { patch } = require('./install-hooks');
const K = require('../lib/duet-bridge-keeper');

const REPO = path.resolve(__dirname, '..');
const TOKEN_SCRIPT = path.join(REPO, 'scripts', 'wt-scoped-token.js').replace(/\\/g, '/');
const EXEC_MS = 30000; // #846: what an entry server gives the enrol or revoke command
const EXEC_WAIT_MS = 40000; // and how long this side waits for its answer
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const pollMs = () => num(process.env.WT_BRIDGE_POLL_MS, 2000);
const readyMs = () => num(process.env.WT_BRIDGE_READY_MS, D.READY_WAIT_MS);
const bridgeHome = () => D.bridgeHome();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => String(s).slice(0, n);
const exists = (p) => fs.existsSync(p);
const scrub = D.scrubTokens; // belt and braces: no line this tool prints can carry a token
const refuse = (m) => new D.BridgeRefusal(m);
/** A refusal that is not a failure of the start: a lock, a guard, a peer's bridge, a freeze. `e.skip` is what the keeper (#774) reads to refund the attempt. */
const skip = (m) => Object.assign(refuse(m), { skip: true });
/** ` at <ISO time>` for a recorded time, or '' when it is missing or not a date (a hand-edited marker must not crash status or run). */
const atText = (ms) => { const n = Number(ms); const d = new Date(n); return n > 0 && Number.isFinite(d.getTime()) ? ` at ${d.toISOString()}` : ''; };

/** What a verb says and returns: lines for the person, `data` for a caller. */
class Out {
  constructor() { this.lines = []; this.data = {}; }
  say(...l) { for (const x of l) for (const part of String(x).split('\n')) this.lines.push(scrub(part)); }
}

// ---------------------------------------------------------------- files

function writeAtomic(file, text) { account.writeAtomic(file, text); }
function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function rmIf(file) { try { fs.rmSync(file, { force: true }); } catch { /* best effort */ } }
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function loadConfig(lay) {
  const text = readText(lay.config);
  if (text === null) throw refuse(`bridge.json is missing (${lay.config}): run "duet-bridge.js install --server Name=URL" or copy bridge/bridge.example.json there`);
  return D.parseBridgeConfig(text);
}

function hasTranscript(lay, id) {
  const root = path.join(lay.claudeHome, 'projects');
  try { return fs.readdirSync(root).some((d) => exists(path.join(root, d, `${id}.jsonl`))); } catch { return false; }
}

function choose(lay) {
  const last = (readText(lay.lastSession) || '').trim().toLowerCase();
  return D.chooseSession({ lastSessionText: last, hasTranscript: D.UUID_RE.test(last) && hasTranscript(lay, last), newId: crypto.randomUUID() });
}

// ---------------------------------------------------------------- claude

/** The claude to run: WT_BRIDGE_CLAUDE, else `claude.exe` (Windows) / `claude` found on PATH. A `.cmd` shim cannot take the argument list safely. */
function resolveClaude() {
  if (process.env.WT_BRIDGE_CLAUDE) {
    const f = process.env.WT_BRIDGE_CLAUDE;
    return exists(f) ? { file: f } : { error: 'WT_BRIDGE_CLAUDE does not name an existing file' };
  }
  const win = process.platform === 'win32';
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(os.homedir(), '.local', 'bin')); // the native installer's folder, absent from a service's reduced PATH
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  for (const d of dirs) for (const ext of win ? ['.exe', '.com'] : ['']) { const p = path.join(d, `claude${ext}`); if (isFile(p)) return { file: p }; }
  if (win && dirs.some((d) => ['.cmd', '.bat'].some((e) => isFile(path.join(d, `claude${e}`))))) return { error: 'claude is installed as a .cmd shim: the bridge needs claude.exe (the native installer), because a shim cannot take its argument list safely' };
  return { error: 'claude was not found on PATH (the bridge needs claude.exe from the native installer)' };
}
const claudeCommand = (file, args) => (/\.js$/i.test(file) ? { file: process.execPath, args: [file, ...args] } : { file, args });

// ---------------------------------------------------------------- ACLs (the rules are lib/duet-bridge.js)

// The Windows tools by full path: from a Git Bash PATH `whoami` is the coreutils one, which does not take /user.
const sys32 = (exe) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);
let sidCache = null;
function mySid() {
  if (sidCache) return sidCache;
  const r = cp.spawnSync(sys32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const m = /"(S-1-[0-9-]+)"\s*$/m.exec(r.stdout || '');
  if (!m) throw refuse('could not read the current user\'s SID (whoami /user)');
  sidCache = m[1];
  return sidCache;
}

function lockAcl(dir) {
  if (process.platform !== 'win32') { fs.chmodSync(dir, 0o700); return; }
  const r = cp.spawnSync(sys32('icacls.exe'), [dir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', `*${mySid()}:(OI)(CI)F`], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw refuse(`could not make ${path.basename(dir)} owner-only (icacls exit ${r.status})`);
}

/** `{ok, why}` for [p]. Windows: the SDDL `icacls /save` writes (UTF-16, locale-free); elsewhere: owner and mode. */
function aclCheck(p, { dir }) {
  if (!exists(p)) return { ok: false, why: 'missing: run "duet-bridge.js install"' };
  if (process.platform !== 'win32') {
    const st = fs.statSync(p);
    return D.aclVerdictPosix({ mode: st.mode, uid: st.uid }, process.getuid());
  }
  const tmp = path.join(os.tmpdir(), `wt-bridge-acl-${process.pid}-${crypto.randomBytes(4).toString('hex')}.txt`);
  try {
    const r = cp.spawnSync(sys32('icacls.exe'), [p, '/save', tmp], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0 || !exists(tmp)) return { ok: false, why: `its ACL could not be read (icacls exit ${r.status})` };
    const sddl = fs.readFileSync(tmp).toString('utf16le').replace(/^\uFEFF/, '');
    return D.aclVerdict(sddl, { mySid: mySid(), requireProtected: dir });
  } finally { rmIf(tmp); }
}

/** Members of the Administrators group (Windows). WT_BRIDGE_ADMIN_MEMBERS (comma list) replaces the read, for tests. */
function adminMembers() {
  if (process.env.WT_BRIDGE_ADMIN_MEMBERS !== undefined) return process.env.WT_BRIDGE_ADMIN_MEMBERS.split(',').map((s) => s.trim()).filter(Boolean);
  if (process.platform !== 'win32') return [];
  const r = cp.spawnSync(sys32('net.exe'), ['localgroup', 'Administrators'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? D.adminMembersOf(r.stdout) : [];
}

// ---------------------------------------------------------------- the derived files

/** The four files `run` regenerates from bridge.json. Never hand-edited: a hand edit is overwritten (and `status` says so). */
function derivedFiles(cfg, lay) {
  const json = (o) => `${JSON.stringify(o, null, 2)}\n`;
  const guide = ['CLAUDE.md', 'DUET-GUIDE.md'].map((f) => fs.readFileSync(path.join(REPO, 'bridge', f), 'utf8').trim()).join('\n\n');
  return {
    wtMcp: json(D.wtMcpConfig(cfg, lay)),
    mcp: json(D.mcpConfig(cfg, lay, { repoRoot: REPO, nodePath: process.execPath })),
    settings: json(D.derivedSettings(cfg, { hooks: patch({}).settings.hooks })),
    systemPrompt: `${guide}\n`,
  };
}
const FILE_KEYS = { wtMcp: 'wt-mcp.json', mcp: 'mcp.json', settings: 'settings.json', systemPrompt: 'system-prompt.md' };

/** #820 - what is wrong with Azure DevOps reads on this host, as warnings (never a reason to refuse a start). */
function adoWarnings(cfg) {
  const off = D.adoReadsOff(cfg);
  if (off) return [off];
  // On Windows `/c` is "absolute" to path.isAbsolute and is an option: only a drive or a share path names a file there.
  const names = (v) => (process.platform === 'win32' ? /^([A-Za-z]:[\\/]|\\\\)/.test(v) : path.isAbsolute(v));
  const gone = [cfg.ado.command, ...cfg.ado.args].filter((v) => names(v) && !exists(v));
  return gone.length ? [`Azure DevOps reads will not work: "ado" in bridge.json names a file that is not on this machine (${clip(gone[0], 120)})`] : [];
}

// ---------------------------------------------------------------- this host: the preflight every start needs

/** Everything that must hold on THIS host before a bridge starts or runs. -> {lay, cfg, claude, problems, warnings, willResume}. */
function preflight() {
  const lay = D.layout(bridgeHome());
  const problems = [];
  const warnings = [];
  const launch = D.launchRefusal(REPO);
  if (launch) problems.push(launch);
  const homeRef = D.homeRefusal(lay.home, os.homedir(), REPO);
  if (homeRef) problems.push(homeRef);
  let cfg = null;
  try { cfg = loadConfig(lay); } catch (e) { if (!(e instanceof D.BridgeRefusal)) throw e; problems.push(e.message); }
  if (cfg) warnings.push(...adoWarnings(cfg));
  const cl = resolveClaude();
  if (cl.error) problems.push(cl.error);
  if (!homeRef && !exists(lay.home)) problems.push('the bridge folder does not exist on this host: run "duet-bridge.js install"');
  else if (!homeRef) {
    const acls = [['the bridge folder', lay.home, true], ['the tokens folder', lay.tokens, true], ['claude-home', lay.claudeHome, true]];
    for (const s of cfg ? cfg.servers : []) {
      const tp = D.tokenPath(lay, s.name);
      const text = readText(tp);
      if (text === null) problems.push(`the token for ${s.name} is missing: "duet-bridge.js install" sets it up, or prints the command that mints it`);
      else if (!TOKEN_SHAPE.test(text.trim())) problems.push(`the token file for ${s.name} does not hold a bridge token (wts_...)`);
      else acls.push([`the token file for ${s.name}`, tp, false]);
    }
    const cred = path.join(lay.claudeHome, '.credentials.json');
    if (exists(cred)) acls.push(['the bridge login file', cred, false]);
    for (const [what, p, dir] of acls) { const v = aclCheck(p, { dir }); if (!v.ok) problems.push(`${what} is not owner-only: ${v.why}`); }
    const login = account.readConfigDirLogin(lay.claudeHome);
    if (!account.configDirLoginSupported()) problems.push('the bridge login is not supported on macOS: it is in a keychain item wt does not read');
    else if (!login) problems.push('claude-home holds no login: run "duet-bridge.js login" on this host (the owner signs in; a login is never copied between machines)');
    else if (login.refreshExpiresAt !== null && login.refreshExpiresAt < Date.now()) problems.push('the bridge login has expired: renew it on the Claude logins page, or run "duet-bridge.js login" on this host');
    else if (login.refreshExpiringSoon) warnings.push(`the bridge login runs out in ${D.daysLeft(login.refreshExpiresAt, Date.now())} days: renew it on the Claude logins page`);
    const trust = trustWarning(lay);
    if (trust) warnings.push(trust);
  }
  const freeze = readFreeze(freezeFile());
  if (freeze) problems.push(`usage freeze on this machine (${freeze.reason}): no bridge is started while it holds; a running one keeps running`);
  return { lay, cfg, claude: cl.file || null, problems, warnings, frozen: Boolean(freeze), willResume: !homeRef && choose(lay).mode === 'resume' };
}

/** A warning when claude-home records no accepted folder trust for the bridge's folder (the start screen would wait for the owner). Unknown shape = no warning. */
function trustWarning(lay) {
  const cfg = readJson(path.join(lay.claudeHome, '.claude.json'));
  if (!cfg || typeof cfg.projects !== 'object' || !cfg.projects || Array.isArray(cfg.projects)) return null;
  const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const hit = Object.entries(cfg.projects).find(([k]) => norm(k) === norm(lay.home));
  if (hit && hit[1] && hit[1].hasTrustDialogAccepted === true) return null;
  return 'claude-home records no accepted folder trust for the bridge folder: run "duet-bridge.js login" and answer yes to the trust question, or a start waits at that screen';
}

function refusalOf(problems, headline) {
  return refuse([`${headline}: ${problems.length} problem${problems.length === 1 ? '' : 's'}`, ...problems.map((p) => `- ${p}`)].join('\n'));
}

// ---------------------------------------------------------------- servers

const reason = (r) => (r.json && r.json.error ? clip(r.json.error, 200) : r.status ? `HTTP ${r.status}` : (r.error || 'no answer'));
async function api(t, method, route, body, ms, init) {
  try { return await W.call(t, method, route, body, ms, init); } catch (e) { return { status: 0, json: {}, error: clip((e && e.cause && e.cause.code) || (e && e.name === 'TimeoutError' ? 'timed out' : 'did not answer'), 60) }; }
}
function ownTarget() { try { return W.target(); } catch (e) { throw refuse(`this server's own credential: ${e.message}`); } }

/** What one entry server says of the bridge token [token]. -> `{state: 'redirect'|'ok'|'refused'|'down', expiresAt (ms or null), why}`,
 *  and for 'ok' also the token's `id` and `grants`. Neither the token nor a request leaves this function. */
async function selfOf(url, token) {
  const r = await api({ url, token }, 'GET', '/api/scoped-token/self', undefined, 8000, { redirect: 'manual' }); // a redirect could carry the token to another server (#772: never followed)
  if (r.status >= 300 && r.status < 400) return { state: 'redirect', expiresAt: null, why: '' };
  if (r.status === 200) {
    const j = r.json || {};
    const exp = typeof j.expires === 'number' ? j.expires : Date.parse(j.expires);
    return { state: 'ok', expiresAt: Number.isFinite(exp) ? exp : null, why: '', id: String(j.id || ''), grants: Array.isArray(j.grants) ? j.grants : [] };
  }
  if (r.status === 401) return { state: 'refused', expiresAt: null, why: '' };
  return { state: 'down', expiresAt: null, why: reason(r) };
}

/** `selfOf` for the token file this host holds for [server] `{name, url}` (#774: `status` and the keeper read the same answer); 'missing' without one. */
async function tokenSelf(server, lay) {
  const text = readText(D.tokenPath(lay, server.name));
  if (text === null) return { state: 'missing', expiresAt: null, why: '' };
  return selfOf(server.url, text.trim());
}

async function clusterGraph(t) {
  const r = await api(t, 'GET', '/api/cluster/sessions');
  if (r.status !== 200 || !r.json || !Array.isArray(r.json.sessions) || !Array.isArray(r.json.servers)) throw refuse(`this server did not give the cluster graph (${reason(r)}): nothing is started or stopped on a guess`);
  const self = r.json.servers.find((s) => s && s.url === null);
  if (!self) throw refuse('the cluster graph does not name this server');
  return { graph: r.json, self: String(self.name) };
}

/** The runner adapter (D2): `wt-session` = a session on a web-terminal server. A Linux runner (systemd or tmux plus claude) would
 *  implement the same five calls; nothing else in this file knows how a session is hosted. */
const wtSession = {
  name: 'wt-session',
  async start(t, body) {
    const r = await api(t, 'POST', '/api/sessions', body);
    if (!(r.status === 200 || r.status === 201) || !r.json || !r.json.id) throw refuse(`the server refused to create the bridge session (${reason(r)})`);
    const id = String(r.json.id);
    const b = await api(t, 'PATCH', `/api/sessions/${encodeURIComponent(id)}/brief`, { optOut: true });
    return { id, optOutFailed: b.status !== 200 ? reason(b) : null };
  },
  async stop(t, id) {
    const r = await api(t, 'DELETE', `/api/sessions/${encodeURIComponent(id)}`);
    return { ok: r.status === 200 || r.status === 404, why: reason(r) };
  },
  async isRunning(t, id) {
    const r = await api(t, 'GET', '/api/sessions');
    return r.status === 200 && Array.isArray(r.json) && r.json.some((s) => s && s.id === id);
  },
  async screenTail(t, id, chars = 1500) {
    const head = await api(t, 'GET', `/api/sessions/${encodeURIComponent(id)}/scrollback?limit=1`);
    if (head.status !== 200 || !Number.isFinite(head.json.total)) return '';
    const r = await api(t, 'GET', `/api/sessions/${encodeURIComponent(id)}/scrollback?offset=${Math.max(0, head.json.total - chars)}&limit=${chars}`);
    return r.status === 200 ? stripAnsi(String(r.json.data || '')).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-6).map((l) => clip(l, 120)).join(' | ') : '';
  },
  async restart(t, { oldIds, body, beforeCreate }) {
    for (const id of oldIds) {
      const s = await stopProven(t, id);
      if (!s.ok) { const e = refuse(`could not stop the old bridge session ${id.slice(0, 8)} (${s.why}): nothing new was started`); e.stopFailed = true; throw e; }
    }
    if (beforeCreate) beforeCreate();
    return this.start(t, body);
  },
  /** Defined for a runner that must, and never called: the bridge's composer may hold the owner's draft, and every start screen
   *  is walked by the owner during `login` (a CR on the folder-trust screen exits claude). tests/duet-bridge-kit.spec.js gates it. */
  typeInto() { throw new Error('the bridge never types into a session'); },
};
const runner = wtSession;

async function waitReady(t, id, ms) {
  const t0 = Date.now();
  for (;;) {
    const r = await api(t, 'GET', '/api/sessions');
    const row = r.status === 200 && Array.isArray(r.json) ? r.json.find((s) => s && s.id === id) : null;
    if (r.status === 200 && !row) return { state: 'gone' };
    if (row) {
      if (row.blockedPrompt && row.blockedPrompt.id) return { state: 'stuck', screen: String(row.blockedPrompt.id) };
      if (row.agentGone) return { state: 'ended' };
      if (row.agentReady !== false) return { state: 'ready' };
    }
    if (Date.now() - t0 > ms) return { state: 'timeout' };
    await sleep(pollMs());
  }
}

// ---------------------------------------------------------------- start / stop

function takeLock(lay) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const fd = fs.openSync(lay.lock, 'wx', 0o600); fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); fs.closeSync(fd); return; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const cur = readJson(lay.lock);
      if (D.lockHeld(cur, { now: Date.now(), isAlive })) throw skip(`another start or install is running on this host (pid ${cur.pid}): wait for it; a lock whose process is gone is taken over`);
      rmIf(lay.lock);
    }
  }
  throw refuse('could not take the start lock');
}

const writeMarker = (lay, by, why) => writeAtomic(lay.stopped, `${JSON.stringify(D.stopMarker({ by, reason: why, now: Date.now() }))}\n`);

function remember(lay, graph, now) { writeAtomic(lay.seen, `${JSON.stringify(D.updateSeen(readJson(lay.seen) || {}, graph, now))}\n`); }

/** Would this server refuse a new session for a restart hold (#359)? Its blocker, or null. A server that does not say is one too:
 *  `restart` and `move` stop the old bridge before they create the new one, so an unknown is never read as "no hold" (#841). */
async function holdBlocker(t, self) {
  const r = await api(t, 'GET', '/api/maintenance/status', undefined, 20000);
  if (r.status !== 200 || !r.json || !('hold' in r.json)) return `${self} did not say whether a restart hold is on (${reason(r)}): nothing is stopped or started on a guess`;
  if (!r.json.hold) return null;
  return `${self} is under a restart hold (${clip(r.json.hold.reason || 'no reason given', 120)}): it refuses new sessions until it restarts or the hold is cancelled`;
}

/** The server half of a start's gate (versions, a bridge already listed, a server that does not answer, a restart hold here): ONE function
 *  for `start`, `restart` and `check`, so the preflight a `move` asks of B sees exactly what B's own start will see. `{blockers, warnings}`;
 *  reads `seen`, writes nothing. */
async function clusterGate(t, graph, self, cfg, lay, { ignoreDown, except }) {
  const ver = D.versionBlockers(graph.servers, { selfName: self, entryNames: cfg.servers.map((s) => s.name), entryUrls: cfg.servers.map((s) => s.url) });
  const blk = D.startBlockers(graph, { seen: readJson(lay.seen) || {}, ignoreDown, except });
  const held = await holdBlocker(t, self);
  return { blockers: [...ver.blockers, ...blk.blockers, ...(held ? [held] : [])], warnings: [...ver.warnings, ...blk.warnings] };
}

/** `start` (and the new-session half of `restart`): every check first, then the one POST, then the duplicate guard, then wait for readiness. */
async function startLocal(opts, out, { restart = false, guard = null } = {}) {
  const pre = preflight();
  out.say(...pre.warnings.map((w) => `warning: ${w}`));
  if (pre.problems.length) throw Object.assign(refusalOf(pre.problems, 'cannot start the bridge on this host'), { skip: pre.frozen }); // a freeze that began after the caller looked is no failure of the start
  const { lay, cfg } = pre;
  const t = ownTarget();
  takeLock(lay);
  try {
    const stop = guard ? guard() : null; // #774: the keeper re-reads the stop marker and the freeze AFTER the lock, so a `move` or a freeze that came meanwhile wins
    if (stop) throw skip(stop);
    const { graph, self } = await clusterGraph(t);
    const mine = D.bridgeRows(graph).filter((r) => r.server === self).map((r) => r.id);
    const except = [...new Set([...opts.except, ...(restart ? mine : [])])];
    const gate = await clusterGate(t, graph, self, cfg, lay, { ignoreDown: opts.ignoreDown, except });
    remember(lay, graph, Date.now());
    out.say(...gate.warnings.map((w) => `warning: ${w}`));
    if (gate.blockers.length) throw Object.assign(refusalOf(gate.blockers, 'a bridge cannot start while'), { skip: true }); // a peer's bridge, a server that does not answer: nothing was tried
    const body = { name: cfg.title, cwd: lay.home, autoCommand: D.launchCommand(REPO), agent: 'claude', probe: false, service: D.SERVICE };
    const saved = readText(lay.stopped);
    const cameBack = (why) => (saved !== null ? writeAtomic(lay.stopped, saved) : writeMarker(lay, restart ? D.RESTART_MARKER.by : 'duet-bridge start', why));
    let made;
    try {
      if (restart) {
        const stop2 = guard ? guard() : null; // the cluster read above can take seconds: a `stop` that came meanwhile is read again right before the marker is written
        if (stop2) throw Object.assign(skip(stop2), { ownerStopped: true });
        writeMarker(lay, D.RESTART_MARKER.by, D.RESTART_MARKER.reason); // before any DELETE: a restore of the old session must not bring it back
        made = await runner.restart(t, { oldIds: mine, body, beforeCreate: () => {
          // only OUR marker is removed: a `stop` that replaced it while the old session was being removed stays, and nothing new is created
          if (!D.isRestartMarker(readText(lay.stopped))) throw Object.assign(skip('a stop arrived during the restart: left alone'), { ownerStopped: true });
          rmIf(lay.stopped);
        } });
      } else { rmIf(lay.stopped); made = await runner.start(t, body); }
    } catch (e) {
      const t = readText(lay.stopped);
      if (e.ownerStopped || (t !== null && !D.isRestartMarker(t))) throw e; // a marker that is not ours (a `stop` that landed meanwhile) is the owner's: never removed, never overwritten
      if (e.stopFailed) { if (saved !== null) writeAtomic(lay.stopped, saved); else rmIf(lay.stopped); } // nothing changed: put the marker back as it was
      else if (guard && saved === null) rmIf(lay.stopped); // the keeper's restart failed: no marker, or the keeper would park itself under it; its next attempt follows its own backoff
      else if (restart || saved !== null) cameBack('the new bridge session could not be created');
      throw e;
    }
    const id = made.id;
    out.data = { id, server: self, willResume: pre.willResume };
    out.say(`started the bridge session ${id.slice(0, 8)} on ${self}`);
    if (made.optOutFailed) out.say(`warning: the dashboard opt-out failed (${made.optOutFailed}): the bridge's turns may carry a dashboard note`);
    let verdict = { loser: null, known: false };
    for (let i = 0; i < 3 && !verdict.known; i++) {
      if (i) await sleep(pollMs());
      verdict = D.duplicateLoser(D.bridgeRows((await clusterGraph(t)).graph), id, except);
    }
    if (!verdict.known) out.say(`warning: this bridge (${id.slice(0, 8)}) was not in the cluster list when the duplicate check ran, so the check did not run: "duet-bridge.js status" shows whether two bridges are listed`);
    if (verdict.loser === id) {
      const s = await runner.stop(t, id);
      out.say(`another bridge started at the same time and is the earlier one: this new session ${id.slice(0, 8)} was ${s.ok ? 'removed' : `NOT removed (${s.why}); run "duet-bridge.js stop --host ${self}"`}`);
      out.data.removed = s.ok;
      return 1;
    }
    const w = await waitReady(t, id, opts.readyMs || readyMs());
    out.data.state = w.state;
    if (w.state === 'ready') { out.say(`the bridge is running on ${self}`); return 0; }
    const screen = w.state === 'stuck' ? '' : await runner.screenTail(t, id);
    if (w.state === 'stuck') out.say(`stuck: the start screen "${w.screen}" is waiting for the owner; this tool never answers it. Run "duet-bridge.js login" on ${self} to walk it once`);
    else if (w.state === 'timeout') out.say(`not ready after ${Math.round((opts.readyMs || readyMs()) / 1000)} s: the session ${id.slice(0, 8)} stays; "duet-bridge.js status" shows how it goes`);
    else out.say(`the session ${id.slice(0, 8)} ${w.state === 'ended' ? 'lost its claude' : 'is gone'} before it was ready`);
    if (screen) out.say(`screen: ${screen}`);
    return 1;
  } finally { rmIf(lay.lock); }
}

/** Is session [id] still listed after its DELETE answered ok? A few looks, since removal may trail the answer. */
async function stillListed(t, id) {
  for (let i = 0; i < 3; i++) { if (!(await runner.isRunning(t, id))) return false; await sleep(pollMs()); }
  return true;
}

/** A stop proven by the list, not by the answer: the DELETE said ok and the session is no longer listed. */
async function stopProven(t, id) {
  const s = await runner.stop(t, id);
  if (s.ok && await stillListed(t, id)) return { ok: false, why: 'the server said it was removed, but the session is still listed' };
  return s;
}

async function stopLocal(opts, out) {
  const lay = D.layout(bridgeHome());
  const t = ownTarget();
  const { graph, self } = await clusterGraph(t);
  if (exists(lay.home)) writeMarker(lay, 'duet-bridge stop', opts.reason || 'stopped on purpose'); // BEFORE the DELETE, or a restore could bring it back
  else out.say('no bridge folder on this host, so no stop marker was written');
  const rows = D.bridgeRows(graph);
  const mine = rows.filter((r) => r.server === self);
  const others = rows.filter((r) => r.server !== self);
  out.data = { stopped: [], failed: [], ids: mine.map((r) => r.id) };
  for (const r of mine) {
    const s = await stopProven(t, r.id);
    if (s.ok) { out.data.stopped.push(r.id); out.say(`stopped the bridge session ${r.id.slice(0, 8)} on ${self}`); } else { out.data.failed.push(r.id); out.say(`could not stop the bridge session ${r.id.slice(0, 8)} (${s.why})`); }
  }
  if (!mine.length) out.say(`no bridge session on ${self}; the stop marker is set`);
  for (const r of others) out.say(`a bridge also runs on ${r.server} (${r.id.slice(0, 8)}): use "duet-bridge.js stop --host ${r.server}"`);
  return out.data.failed.length ? 1 : 0;
}

// ---------------------------------------------------------------- hosts: this one in process, another through its /api/exec

const FORWARD = {
  'ignore-down': (o) => o.ignoreDown.flatMap((n) => ['--ignore-down', n]),
  except: (o) => o.except.flatMap((i) => ['--except', i]),
  'ready-ms': (o) => (o.readyMs ? ['--ready-ms', String(o.readyMs)] : []),
  reason: (o) => (o.reason ? ['--reason', o.reason] : []),
};
/** The command-line options of [o] that [verb] takes (a remote verb that is handed one it does not take exits 2: OPTIONS is the one list). */
const optsToArgs = (verb, o) => Object.entries(FORWARD).filter(([k]) => OPTIONS[verb].includes(k)).flatMap(([, f]) => f(o));

/** The checkout on another machine: `--remote-repo`, else the same path as this one. */
const remoteRepo = (opts) => (opts.remoteRepo || REPO).replace(/\\/g, '/');

/** Run [verb] on [host]. -> {exit, lines, data}. A remote host runs its OWN copy of this script (every check runs ON the host it is about). */
async function callHost(host, self, verb, opts) {
  if (host === self) { const out = new Out(); const exit = await execute(verb, { ...opts, host: null }, out); return { exit, lines: out.lines, data: out.data }; }
  let t;
  try { t = W.target(host); } catch (e) { return { exit: 1, lines: [`no credential for ${host}: ${e.message}`], data: {} }; }
  const repo = remoteRepo(opts);
  const cmd = `node ${D.shq(`${repo}/scripts/duet-bridge.js`)} ${verb} ${optsToArgs(verb, opts).map(D.shq).join(' ')} --json`;
  const r = await api(t, 'POST', '/api/exec', { command: cmd, timeout: 115000 }, 125000);
  if (r.status !== 200) return { exit: 1, lines: [`${host} did not run the command (${reason(r)}): remote exec must be on there`], data: {} };
  let j = null;
  try { j = JSON.parse(String(r.json.stdout || '').trim().split('\n').pop()); } catch { /* reported below */ }
  if (!j || !Array.isArray(j.lines)) return { exit: 1, lines: [`${host} did not answer as a bridge host (exit ${r.json.exitCode}): ${clip(scrub(r.json.stderr || r.json.stdout || 'no output'), 200)}`], data: {} };
  return { exit: Number(j.exit) || 0, lines: j.lines.map(String), data: j.data || {} };
}

/** Resolve --host/--to against this server's cluster and bridge.json "hosts". -> {graph, self, host}. */
async function hostOf(name) {
  const lay = D.layout(bridgeHome());
  const cfg = loadConfig(lay);
  const { graph, self } = await clusterGraph(ownTarget());
  if (!name) return { graph, self, host: self, cfg };
  const h = D.hostCheck(name, graph.servers.map((s) => String(s.name)), cfg.hosts);
  if (h.error) throw refuse(h.error);
  return { graph, self, host: h.host, cfg };
}

/** What `move` says after the start on [to] failed (#847). A session left listed there (stuck, not ready, claude gone) refuses a start
 *  elsewhere, so it is stopped first; a list that could not be read, or a [to] that does not answer, is never read as "nothing there". */
async function bringBack(from, to, except) {
  const back = `"duet-bridge.js start --host ${from}"`;
  const first = `"duet-bridge.js stop --host ${to}" and then ${back}`;
  let graph = null;
  try { graph = (await clusterGraph(ownTarget())).graph; } catch (e) { if (!(e instanceof D.BridgeRefusal)) throw e; }
  const answered = graph && graph.servers.some((s) => String(s.name) === to && !D.serverDown(s));
  if (!answered) return `Whether a session was left on ${to} is not known: bring it back with ${first}`;
  if (D.bridgeRows(graph).some((r) => r.server === to && !except.includes(r.id))) return `A bridge session is still listed on ${to}: keep the bridge there, or bring it back with ${first}`;
  return `Bring it back with ${back}`;
}

/** A verb with `--host`: run it on that host and relay its answer; null = it is this host, run it here. */
async function viaHost(verb, opts, out) {
  if (!opts.host) return null;
  const { self, host } = await hostOf(opts.host);
  if (host === self) return null;
  const r = await callHost(host, self, verb, { ...opts, host: null });
  out.say(...r.lines);
  out.data = r.data;
  return r.exit;
}

/** #846 - `install --from`: the settings of [from]'s bridge.json, written as this host's. -> this host's cluster name. */
async function copyConfig(opts, out, lay) {
  const { graph, self } = await clusterGraph(ownTarget());
  const h = D.hostCheck(opts.from, graph.servers.map((s) => String(s.name)), 'any');
  if (h.error) throw refuse(h.error);
  if (h.host === self) throw refuse('--from names this machine: name the one whose bridge.json you want');
  const r = await callHost(h.host, self, 'config', opts);
  if (r.exit !== 0 || !r.data || !r.data.config) throw refuse([`could not read bridge.json from ${h.host} (is its checkout up to date?)`, ...r.lines].join('\n'));
  const { config, left } = D.carriedConfig(JSON.stringify(r.data.config)); // checked here too: what arrives is another machine's word
  const cfg = D.parseBridgeConfig(JSON.stringify(config));
  const hosts = cfg.hosts;
  fs.writeFileSync(lay.config, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  out.say(`wrote bridge.json with the settings of ${h.host}'s bridge (settings only: no token and no login is copied)`);
  // What this machine will now do on that word: where its tokens go, and the program it runs.
  out.say(`entry servers: ${cfg.servers.map((e) => `${e.name} = ${e.url}`).join(', ')}`);
  if (cfg.ado.command) out.say(`Azure DevOps program: ${clip([cfg.ado.command, ...cfg.ado.args].join(' '), 200)}`);
  for (const e of cfg.servers) {
    const known = graph.servers.find((s) => String(s.name).toLowerCase() === e.name.toLowerCase() && s.url);
    if (known && String(known.url).replace(/\/+$/, '').toLowerCase() !== e.url.toLowerCase()) out.say(`warning: the address bridge.json gives for ${e.name} is not the one this cluster knows it by: the bridge will send its token there, and a token is set up automatically only over a cluster link for that address; check the url in bridge.json`);
  }
  out.say(...[...(Array.isArray(r.data.left) ? r.data.left.map(String) : []), ...left].map((l) => `warning: ${l}`));
  if (hosts !== 'any' && !hosts.some((n) => n.toLowerCase() === self.toLowerCase())) out.say(`warning: "hosts" in bridge.json does not list ${self}: add it there, on every host, or a move to it is refused`);
}

// ---------------------------------------------------------------- #846: a bridge token from each entry server
// The token is made HERE and only its SHA-256 goes to the entry server, so nothing secret travels and a set-up that stopped half
// way is simply run again. The rules (what an answer means, what to do next) are lib/duet-bridge.js.

/** Another machine's text, safe to print: one line, no token, no hash. */
const remoteText = (s) => clip(scrub(stripAnsi(String(s || ''))).replace(/[0-9a-fA-F]{64}/g, '<hash>').replace(/\s+/g, ' ').trim(), 200);

/** The token store [server] reads, how to run its script, and the address its `/self` is asked at: over a cluster link whose ORIGIN
 *  is the entry's (never picked by name), else on this machine when the entry is this server, else null (by hand). The entry of this
 *  server is picked by name, so the new token goes to this server's own loopback address and never to the one bridge.json gives
 *  (which `install --from` may have copied from elsewhere). [cluster]: `{graph, self}`. */
function storeOf(server, cluster, opts) {
  const origin = D.originOf(server.url);
  const key = W.peerUrls().find((u) => D.originOf(u) === origin);
  if (key) {
    const row = cluster.graph.servers.find((s) => s && s.url && D.originOf(s.url) === origin);
    return { here: false, selfUrl: server.url, peer: W.target(key), script: `${remoteRepo(opts)}/scripts/wt-scoped-token.js`, row };
  }
  if (server.name.toLowerCase() !== cluster.self.toLowerCase()) return null;
  return { here: true, selfUrl: ownTarget().url, script: TOKEN_SCRIPT, row: cluster.graph.servers.find((s) => s && s.url === null) };
}

/** Run the token script on [store] with [args] (constants and hex only). Only a hash or an id is ever in them.
 *  -> `{status, error, notSent, stdout, stderr, exitCode}` (status 200: it ran). Never retried. */
async function onStore(store, args) {
  if (store.here) {
    const r = cp.spawnSync(process.execPath, [store.script, ...args], { encoding: 'utf8', windowsHide: true, timeout: EXEC_MS });
    if (r.error && r.error.code !== 'ETIMEDOUT') return { status: 0, notSent: true, error: r.error.code };
    if (r.status === null) return { status: 0, error: 'timed out' };
    return { status: 200, stdout: r.stdout, stderr: r.stderr, exitCode: r.status };
  }
  const command = `node ${D.shq(store.script)} ${args.join(' ')}`;
  const r = await api(store.peer, 'POST', '/api/exec', { command, timeout: EXEC_MS }, EXEC_WAIT_MS, { redirect: 'manual' }); // the cluster token never follows a redirect
  const j = r.json || {};
  return { status: r.status, error: r.error, stdout: j.stdout, stderr: j.stderr, exitCode: j.exitCode };
}

/** A file that must not exist yet; a half-written one is removed again. */
function writeNew(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, text); } catch (e) { fs.closeSync(fd); rmIf(file); throw e; }
  fs.closeSync(fd);
}

/** Set up the token for [server] in [store]. -> `{state, id, failed, manual}`; [manual]: nothing is registered, print the command. */
async function enrol(server, lay, store, out) {
  const name = server.name;
  const final = D.tokenPath(lay, name);
  const pending = D.pendingTokenPath(lay, name);
  const origin = D.originOf(server.url);
  const done = (state, id, extra = {}) => ({ state, id, ...extra });
  if (store.row && store.row.online !== false && store.row.version && !D.versionAtLeast(store.row.version)) {
    out.say(`${name} runs a server older than ${D.MIN_SERVER_VERSION}: update it; no token was set up there automatically`);
    return done('manual', null, { manual: true });
  }
  let token = D.pendingToken(readText(pending), origin);
  const reused = token !== null; // an earlier run made it, and may have registered it
  if (!reused) {
    rmIf(pending);
    token = newTokenString();
    try { writeNew(pending, `${JSON.stringify({ token, origin })}\n`); } catch (e) {
      out.say(`could not write the pending token file for ${name} (${e.code || 'error'}): nothing was registered`);
      return done('refused', null, { failed: true });
    }
  }
  const hash = hashOf(token);
  const id = idOf(hash);
  const revokeCommand = `  node ${D.shq(store.script)} revoke --id ${id}`;
  const own = aclCheck(pending, { dir: false });
  if (!own.ok) {
    rmIf(pending);
    out.say(`the pending token file for ${name} was not owner-only (${own.why}): it was deleted and nothing was registered; run "duet-bridge.js install" again`);
    if (reused) out.say(`an earlier run may have registered the token ${id} on ${name}, and others could read it: remove it there with:`, revokeCommand);
    return done('refused', id, { failed: true });
  }

  const answer = D.enrolAnswer(await onStore(store, ['enroll', '--hash', hash, '--label', D.TOKEN_LABEL, '--grant', D.TOKEN_GRANT, '--days', String(D.TOKEN_DAYS)]), id);
  if (answer.kind === 'no') {
    // Only the script's own refusal says anything about an EARLIER call: otherwise a reused token stays, for a later run to finish.
    const keep = reused && !answer.refused;
    if (!keep) rmIf(pending);
    if (answer.old) out.say(`the checkout on ${name} is too old to set up the token automatically (${answer.why}): update the checkout on ${name}`);
    else out.say(`could not set up the token for ${name} automatically: ${remoteText(answer.why)}${answer.noScript ? ` (script: ${store.script}; if the checkout on ${name} is elsewhere, pass --remote-repo <path>)` : ''}`);
    if (keep) out.say(`an earlier run may have registered the token ${id} on ${name}: it is kept, and "duet-bridge.js install" finishes it once this is fixed. If you set one up by hand instead, remove it on ${name} with:`, revokeCommand);
    else if (reused) out.say(`the token ${id} from an earlier run is dropped; if ${name} still holds it, remove it there with:`, revokeCommand);
    return done(keep ? 'pending' : 'manual', reused ? id : null, { manual: true, failed: keep });
  }
  const self = await selfOf(store.selfUrl, token);
  const next = D.enrolNext(answer.kind, self, id);
  const said = answer.why ? ` The enrol call said: ${remoteText(answer.why)} (script: ${store.script})` : '';

  // Take back what this run registered. The plaintext goes first whatever the revoke says: without it the entry is usable by no one.
  const takeBack = async () => {
    rmIf(pending);
    const r = await onStore(store, ['revoke', '--id', id]);
    if (r.status === 200 && D.revokeDone(r.stdout, id)) { out.say(`took the token ${id} back on ${name}`); return; }
    out.say(`could not take the token ${id} back on ${name}: nobody can use it (its secret is deleted) and it expires in ${D.TOKEN_DAYS} days. To remove it, run on ${name}:`,
      revokeCommand);
  };

  if (next === 'keep') {
    out.say(`the token ${id} for ${name} is not confirmed (${self.state === 'ok' ? `${name} answered for another token or without the ${D.TOKEN_GRANT} grant` : `${name} did not accept it yet`}); run "duet-bridge.js install" again.${said}`);
    return done('pending', id, { failed: true });
  }
  if (next === 'revoke') {
    out.say(`${name} registered the token ${id} in a store its server does not read (script: ${store.script}): ${store.here ? 'run "duet-bridge.js install" from the checkout the server runs from' : `pass --remote-repo <the checkout ${name}'s server runs from>`}`);
    await takeBack();
    return done('revoked', id, { failed: true });
  }
  try { writeNew(final, `${token}\n`); } catch (e) {
    if (e.code === 'EEXIST') {
      out.say(`a token file for ${name} appeared during the set-up: it is left as it is`);
      await takeBack();
      return done('refused', id, { failed: true });
    }
    out.say(`could not write the token file for ${name} (${e.code || 'error'}): fix that and run "duet-bridge.js install" again (the token ${id} is kept)`);
    return done('pending', id, { failed: true });
  }
  const v = aclCheck(final, { dir: false });
  if (!v.ok) {
    rmIf(final);
    out.say(`the token file for ${name} was not owner-only (${v.why}): it was deleted`);
    await takeBack();
    return done('refused', id, { failed: true });
  }
  rmIf(pending);
  const days = D.daysLeft(self.expiresAt, Date.now());
  out.say(`set up the token for ${name} (id ${id}${days === null ? '' : `, ${days} days left`}); only its hash was sent`);
  if (next === 'publish-unproven') out.say(`warning: ${name} did not confirm the token yet: run "duet-bridge.js status"`);
  return done(next === 'publish' ? 'published' : 'published-unproven', id);
}

/** `install`'s token half: each entry server alone. An existing token file is never overwritten. -> true when something needs a look (exit 1). */
async function setUpTokens(cfg, lay, opts, out) {
  let failed = false;
  const todo = [];
  for (const s of cfg.servers) {
    const file = D.tokenPath(lay, s.name);
    if (!exists(file)) todo.push(s);
    else if (!TOKEN_SHAPE.test((readText(file) || '').trim())) {
      failed = true;
      out.say(`the token file for ${s.name} does not hold a bridge token: it is left as it is; delete ${file} and run "duet-bridge.js install" again`);
    } else rmIf(D.pendingTokenPath(lay, s.name)); // left by a run that stopped right after publishing
  }
  if (!todo.length) return failed;
  takeLock(lay); // two installs would register two tokens and publish one
  try {
    let cluster = null; // no server running here yet: every entry is by hand
    try { cluster = await clusterGraph(ownTarget()); } catch (e) { if (!(e instanceof D.BridgeRefusal)) throw e; }
    for (const s of todo) {
      const tp = D.tokenPath(lay, s.name);
      if (exists(tp)) continue; // published while this run waited for the lock
      const store = cluster && storeOf(s, cluster, opts);
      const r = store ? await enrol(s, lay, store, out) : { state: 'manual', id: null, manual: true };
      out.data.enrolled.push({ server: s.name, id: r.id, state: r.state });
      failed = failed || Boolean(r.failed);
      if (!r.manual) continue;
      const how = tokenInstructions(s.name, tp, Boolean(cluster) && s.name.toLowerCase() === cluster.self.toLowerCase());
      out.data.tokenCommands.push({ server: s.name, command: how.command });
      out.say(...how.lines, `  ${how.command}`, ...how.then);
    }
  } finally { rmIf(lay.lock); }
  return failed;
}

/** By hand, where `install` cannot set it up itself (#846): the command that mints [server]'s token. It runs ON that server, and for another
 *  machine the file is written there first and carried by hand. */
function tokenInstructions(server, tp, here) {
  const file = tp.replace(/\\/g, '/');
  const create = (script, dest) => `node ${script} create --label ${D.TOKEN_LABEL} --grant ${D.TOKEN_GRANT} --days ${D.TOKEN_DAYS} --out ${dest}`;
  if (here) return { lines: [`token for ${server} is missing: run this on this machine (the token is shown nowhere):`], command: create(D.shq(TOKEN_SCRIPT), D.shq(file)), then: [] };
  const temp = `"$HOME/duet-bridge-${server.replace(/[^A-Za-z0-9._-]/g, '-')}.token"`;
  return {
    lines: [`token for ${server} is missing: run this ON ${server}, in its web-terminal checkout (the token is shown nowhere):`],
    command: create('scripts/wt-scoped-token.js', temp),
    then: [`then copy that file over a private channel to ${file} on this machine, and delete it on ${server}`],
  };
}

// ---------------------------------------------------------------- verbs

const VERBS = {
  /** #846: what `install --from` asks of the machine it copies. */
  async config(opts, out) {
    const lay = D.layout(bridgeHome());
    const text = readText(lay.config);
    if (text === null) throw refuse('no bridge.json on this machine');
    out.data = D.carriedConfig(text);
    out.say(JSON.stringify(out.data.config), ...out.data.left);
    return 0;
  },

  async install(opts, out) {
    if (opts.from && opts.server.length) throw refuse('give --from or --server, not both');
    const lay = D.layout(bridgeHome());
    const homeRef = D.homeRefusal(lay.home, os.homedir(), REPO);
    if (homeRef) throw refuse(homeRef);
    for (const d of [lay.home, lay.tokens, lay.claudeHome]) { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); lockAcl(d); }
    const bad = [['the bridge folder', lay.home], ['the tokens folder', lay.tokens], ['claude-home', lay.claudeHome]].map(([w, p]) => [w, aclCheck(p, { dir: true })]).filter(([, v]) => !v.ok);
    if (bad.length) throw refuse(`${bad.map(([w, v]) => `${w} is not owner-only: ${v.why}`).join('; ')}`);
    out.say(`the bridge folder is ready and owner-only (${lay.home})`);
    if (exists(lay.config)) out.say(opts.server.length || opts.from ? `bridge.json exists: left as it is, ${opts.from ? '--from' : '--server'} ignored` : 'bridge.json exists: left as it is');
    else if (opts.from) await copyConfig(opts, out, lay);
    else if (opts.server.length) {
      const servers = opts.server.map((s) => { const i = s.indexOf('='); return i < 1 ? { name: s, url: '' } : { name: s.slice(0, i), url: s.slice(i + 1) }; });
      const text = `${JSON.stringify({ servers }, null, 2)}\n`;
      D.parseBridgeConfig(text);
      fs.writeFileSync(lay.config, text, { flag: 'wx', mode: 0o600 });
      out.say('wrote bridge.json (add "model", "ado", "hosts" there; see bridge/bridge.example.json)');
    } else out.say('no bridge.json yet: run install again with --from <machine that has a bridge> or --server Name=URL, or copy bridge/bridge.example.json there');
    out.data.tokenCommands = [];
    out.data.enrolled = [];
    if (!exists(lay.config)) return 0;
    const cfg = loadConfig(lay);
    const failed = await setUpTokens(cfg, lay, opts, out);
    out.say(...adoWarnings(cfg).map((w) => `warning: ${w}`));
    return failed ? 1 : 0;
  },

  async login(opts, out) {
    if (!account.configDirLoginSupported()) throw refuse('the bridge login is not supported on macOS: it is in a keychain item wt does not read');
    const lay = D.layout(bridgeHome());
    if (!exists(lay.claudeHome)) throw refuse('run "duet-bridge.js install" first');
    const bad = aclCheck(lay.claudeHome, { dir: true });
    if (!bad.ok) throw refuse(`claude-home is not owner-only: ${bad.why}`);
    const cl = resolveClaude();
    if (cl.error) throw refuse(cl.error);
    out.say('starting claude with the bridge\'s own login folder: sign in, answer yes to the folder-trust question, then leave claude (/exit).');
    const c = claudeCommand(cl.file, ['--no-chrome']);
    const r = cp.spawnSync(c.file, c.args, { stdio: 'inherit', cwd: lay.home, env: D.buildEnv(process.env, { claudeHome: lay.claudeHome, wtMcpConfigFile: lay.wtMcp }) });
    if (r.error) throw refuse(`claude could not start (${r.error.code || 'error'})`);
    const login = account.readConfigDirLogin(lay.claudeHome);
    if (!login) { out.say('no login was recorded: run "duet-bridge.js login" again'); return 1; }
    out.say(`signed in${login.plan ? ` (${login.plan})` : ''} as ${login.email || 'an account'}${login.refreshExpiresAt ? `; the login lasts about ${D.daysLeft(login.refreshExpiresAt, Date.now())} more days` : ''}`);
    const t = trustWarning(lay);
    if (t) out.say(`warning: ${t}`);
    return 0;
  },

  /** This host's whole gate for a start, without the POST: its own files and login, AND what its server sees of the cluster (the same
   *  `clusterGate` a start applies), so `move` learns of a refusal on B before it stops A. */
  async check(opts, out) {
    const pre = preflight();
    const warnings = [...pre.warnings];
    const problems = [...pre.problems];
    if (pre.cfg) {
      try {
        const t = ownTarget();
        const { graph, self } = await clusterGraph(t);
        const gate = await clusterGate(t, graph, self, pre.cfg, pre.lay, { ignoreDown: opts.ignoreDown, except: opts.except });
        warnings.push(...gate.warnings);
        problems.push(...gate.blockers);
      } catch (e) { if (!(e instanceof D.BridgeRefusal)) throw e; problems.push(e.message); }
    }
    const hb = readJson(pre.lay.keeperJson);
    out.data = { ok: !problems.length, problems, warnings, willResume: pre.willResume, keeper: Boolean(hb) && !K.heartbeatStale(hb, Date.now()) };
    out.say(...warnings.map((w) => `warning: ${w}`), ...problems.map((p) => `problem: ${p}`));
    if (!problems.length) out.say(`this host is ready to run the bridge${pre.willResume ? ' (it resumes the saved conversation)' : ' (a new conversation)'}`);
    return problems.length ? 1 : 0;
  },

  async start(opts, out) {
    const via = await viaHost('start', { ...opts, readyMs: opts.readyMs || 75000 }, out);
    return via === null ? startLocal(opts, out) : via;
  },

  async stop(opts, out) {
    const via = await viaHost('stop', opts, out);
    return via === null ? stopLocal(opts, out) : via;
  },

  async restart(opts, out) {
    const via = await viaHost('restart', { ...opts, readyMs: opts.readyMs || 75000 }, out);
    if (via !== null) return via;
    const code = await startLocal(opts, out, { restart: true });
    if (code === 0) out.say(out.data.willResume ? 'restarted with --resume: the bridge\'s own conversation continues' : 'restarted as a new conversation (the saved one is gone)');
    return code;
  },

  async move(opts, out) {
    if (!opts.to) throw refuse('move needs --to <machine>');
    const { graph, self, cfg } = await hostOf(null);
    const names = graph.servers.map((s) => String(s.name));
    const to = D.hostCheck(opts.to, names, cfg.hosts);
    if (to.error) throw refuse(to.error);
    const rows = D.bridgeRows(graph);
    let from = null;
    if (opts.host) { const f = D.hostCheck(opts.host, names, cfg.hosts); if (f.error) throw refuse(f.error); from = f.host; } else if (rows.length === 1) from = rows[0].server;
    else throw refuse(rows.length ? `${rows.length} bridge sessions are listed: name the one to move with --host` : 'no bridge session is running: use "duet-bridge.js start --host <machine>"');
    if (from === to.host) throw refuse(`the bridge already runs on ${to.host}`);
    const old = rows.filter((r) => r.server === from);
    if (!old.length) throw refuse(`no bridge session on ${from}: nothing to move`);
    const sub = (title, r) => { out.say(`${title}:`, ...r.lines.map((l) => `  ${l}`)); };
    const exceptIds = old.map((r) => r.id);
    const pre = await callHost(to.host, self, 'check', { ...opts, host: null, except: exceptIds });
    if (pre.exit !== 0) { sub(`${to.host} is not ready, so ${from} is left running`, pre); return 1; }
    const stop = await callHost(from, self, 'stop', { ...opts, host: null, reason: `moved to ${to.host}` });
    if (stop.exit !== 0) { sub(`could not stop the bridge on ${from}; ${to.host} was not started`, stop); return 1; }
    const start = await callHost(to.host, self, 'start', { ...opts, host: null, except: exceptIds, readyMs: opts.readyMs || 75000 });
    if (start.exit !== 0) {
      sub(`the bridge did not start on ${to.host}; it is stopped on ${from} too. ${await bringBack(from, to.host, exceptIds)}`, start);
      return 1;
    }
    out.say(...start.lines);
    out.data = { from, to: to.host, ...start.data };
    let left = [];
    for (let i = 0; i < 3; i++) {
      const g = await clusterGraph(ownTarget());
      left = D.bridgeRows(g.graph).filter((r) => exceptIds.includes(r.id));
      if (!left.length) break;
      await sleep(pollMs());
    }
    if (left.length) {
      out.say(`TWO BRIDGES: ${left.map((r) => `${r.server} ${r.id.slice(0, 8)}`).join(', ')} is still listed beside the new one on ${to.host} (${start.data.id ? start.data.id.slice(0, 8) : '?'}).`,
        `Stop the old one now: duet-bridge.js stop --host ${from}`);
      return 3;
    }
    out.say(`moved the bridge from ${from} to ${to.host}: a NEW Duet thread (the conversation and the login never leave ${from})`);
    // #846: without a keeper nothing restarts a bridge whose claude ended. The move itself is done either way.
    if (pre.data && pre.data.keeper === false) {
      const k = await callHost(to.host, self, 'keeper-install', { ...opts, host: null });
      out.data.keeper = k.exit === 0;
      if (k.exit === 0) out.say(`installed the keeper on ${to.host}`);
      else sub(`warning: the keeper install on ${to.host} was not confirmed; without a keeper nothing there restarts a bridge that ends. Look at "duet-bridge.js status --host ${to.host}", or run "duet-bridge.js keeper-install" on it`, k);
    }
    return 0;
  },

  /** #774: the keeper loop, and its boot task. The I/O is scripts/duet-bridge-keeper.js (loaded here, not at the top: `status` and `start` never need it). */
  async keep(opts, out) { return require('./duet-bridge-keeper').keep(opts, out, kit); },
  async 'keeper-install'(opts, out) { return require('./duet-bridge-keeper').install(opts, out, kit); },
  async 'keeper-uninstall'(opts, out) { return require('./duet-bridge-keeper').uninstall(opts, out, kit); },

  async status(opts, out) {
    const via = await viaHost('status', opts, out);
    if (via !== null) return via;
    const lay = D.layout(bridgeHome());
    const cfg = loadConfig(lay);
    const { graph, self } = await clusterGraph(ownTarget());
    const now = Date.now();
    const rows = D.bridgeRows(graph);
    const data = { rows: [], tokens: [], problems: [] };
    out.data = data;
    out.say(`host: ${self}`);
    if (!rows.length) out.say('bridge: not running on any server');
    for (const r of rows) {
      const s = D.rowState(r, { age: r.createdAt ? now - r.createdAt : 0 });
      data.rows.push({ server: r.server, id: r.id, state: s.state });
      out.say(`bridge: ${r.server} ${r.id.slice(0, 8)} - ${s.text}`);
    }
    let exit = 0;
    if (rows.length > 1) { out.say(`TWO BRIDGES are listed (${rows.map((r) => `${r.server} ${r.id.slice(0, 8)}`).join(', ')}): stop one with "duet-bridge.js stop --host <machine>"`); exit = 3; }
    const marker = readJson(lay.stopped);
    if (exists(lay.stopped)) { out.say(`stopped on purpose${atText(marker && marker.at)}${marker && marker.by ? ` by ${clip(marker.by, 40)}` : ''}: it stays down until "duet-bridge.js start"`); data.stopped = true; }
    const freeze = readFreeze(freezeFile());
    if (freeze) { out.say(`frozen: ${freeze.reason}. A running bridge keeps running; none is started while the freeze holds`); data.frozen = true; }
    const ado = adoWarnings(cfg);
    data.ado = { mode: cfg.ado.mode, reads: !ado.length };
    out.say(...(ado.length ? ado : [`Azure DevOps: reads on, mode ${cfg.ado.mode}`]));
    const login = account.readConfigDirLogin(lay.claudeHome);
    if (!login) { out.say(account.configDirLoginSupported() ? 'login: none in claude-home (run "duet-bridge.js login")' : 'login: not supported on macOS'); data.problems.push('login'); } else out.say(`login: ${login.plan || 'signed in'}${login.refreshExpiresAt ? `, ${D.daysLeft(login.refreshExpiresAt, now)} days left` : ''}`);
    const hb = readJson(lay.keeperJson); // #774: the keeper's heartbeat; a stale one means no keeper runs
    if (!hb) out.say('keeper: no heartbeat yet (install it with "duet-bridge.js keeper-install")');
    else if (K.heartbeatStale(hb, now)) out.say(`keeper: not running (its last heartbeat was ${Math.max(0, Math.round((now - Number(hb.at || 0)) / 60000))} min ago)`);
    else out.say(`keeper: running (${clip(hb.state, 30)}; ${Number(hb.restartsToday) || 0} restart${Number(hb.restartsToday) === 1 ? '' : 's'} today${hb.alerts === 'not configured' ? '; no alert target configured' : ''})`);
    data.keeper = { running: Boolean(hb) && !K.heartbeatStale(hb, now), state: hb && hb.state ? String(hb.state) : null };
    const checked = {};
    for (const s of cfg.servers) {
      const tk = await tokenSelf(s, lay);
      const days = D.daysLeft(tk.expiresAt, now);
      const line = {
        missing: `token for ${s.name}: missing (run "duet-bridge.js install")`,
        redirect: `token for ${s.name}: ${s.name} answered with a redirect, which is refused (fix the url in bridge.json)`,
        ok: `token for ${s.name}: ${days === null ? 'valid' : `${days} days left`}`,
        refused: `token for ${s.name} refused (revoked or expired): delete ${D.tokenPath(lay, s.name)} and run "duet-bridge.js install" for a new one`,
        down: `token for ${s.name}: ${s.name} did not answer (${tk.why})`,
      }[tk.state];
      checked[s.name] = tk.state === 'ok';
      data.tokens.push({ name: s.name, ok: checked[s.name] });
      out.say(line);
    }
    const reads = cfg.servers.some((s) => checked[s.name]);
    const authority = cfg.servers.find((s) => s.url === cfg.authority) || cfg.servers[0];
    out.say(`reads: ${reads ? 'ok' : 'no entry server answers with a valid token'}`, `requests: ${checked[authority.name] ? 'ok' : `authority unreachable (${authority.name})`}`);
    for (const [what, p, dir] of [['the bridge folder', lay.home, true], ['the tokens folder', lay.tokens, true], ['claude-home', lay.claudeHome, true]]) {
      const v = aclCheck(p, { dir });
      if (!v.ok) { out.say(`ACL: ${what} is not owner-only: ${v.why}; no bridge starts on this host until "duet-bridge.js install" is run again`); data.problems.push(`acl:${what}`); }
    }
    const shared = D.sharedAdminMembers(adminMembers(), os.userInfo().username);
    if (shared.length) out.say(`warning: the Administrators group on this host has other members (${shared.slice(0, 3).join(', ')}): they can read the bridge's files`);
    const want = derivedFiles(cfg, lay);
    for (const [k, name] of Object.entries(FILE_KEYS)) {
      const have = readText(path.join(lay.home, name));
      const same = have !== null && (k === 'systemPrompt' ? have === want[k] : JSON.stringify(readJson(path.join(lay.home, name))) === JSON.stringify(JSON.parse(want[k])));
      if (have !== null && !same) out.say(`note: ${name} differs from what the next start writes (a hand edit is overwritten; change bridge.json instead)`);
    }
    const sess = (readText(lay.lastSession) || '').trim();
    if (D.UUID_RE.test(sess)) out.say(`conversation: ${sess.slice(0, 8)} (a restart resumes it)`);
    return exit;
  },
};

// ---------------------------------------------------------------- run: the session's wrapper

/** What the bridge's web-terminal session runs (D3). Refuses (and says why) rather than start claude on a host that must not run it. */
async function runWrapper() {
  const say = (m) => process.stderr.write(`duet-bridge: ${scrub(m)}\n`);
  const pre = preflight();
  const marker = exists(pre.lay.stopped) ? readJson(pre.lay.stopped) : null;
  if (exists(pre.lay.stopped)) { say(`stopped on purpose${atText(marker && marker.at)}: not starting claude. Run "duet-bridge.js start" to bring it back`); return 1; }
  if (pre.problems.length) { say(`not starting claude: ${pre.problems.join('; ')}`); return 1; }
  const { lay, cfg } = pre;
  const files = derivedFiles(cfg, lay);
  for (const [k, name] of Object.entries(FILE_KEYS)) writeAtomic(path.join(lay.home, name), files[k]);
  const session = choose(lay);
  writeAtomic(lay.lastSession, `${session.id}\n`); // BEFORE the spawn: a crash right after still names the conversation
  const argv = D.buildArgv(cfg, { session, files: { mcp: lay.mcp, settings: lay.settings, systemPrompt: lay.systemPrompt } });
  if (D.argvLength(argv) > D.ARGV_MAX) { say('the claude argument list is too long for this system'); return 1; }
  const env = D.buildEnv(process.env, { claudeHome: lay.claudeHome, wtMcpConfigFile: lay.wtMcp });
  const c = claudeCommand(pre.claude, argv);
  process.on('SIGINT', () => { /* Ctrl-C belongs to claude; the wrapper only outlives it */ });
  const spawnedAt = Date.now() - 2000; // a registry file last written before this is a leftover of an earlier process with the same pid (file times are coarse)
  const child = cp.spawn(c.file, c.args, { stdio: 'inherit', shell: false, env, cwd: lay.home });
  let pinned = null;
  let current = session.id;
  const regFile = path.join(lay.claudeHome, 'sessions', `${child.pid}.json`);
  const poll = () => {
    let mtime = null;
    try { mtime = fs.statSync(regFile).mtimeMs; } catch { /* no file yet */ }
    const r = D.registryUpdate({ pid: child.pid, pinned, file: readJson(regFile), current, mtime, spawnedAt });
    pinned = r.pin;
    if (r.sessionId) { current = r.sessionId; writeAtomic(lay.lastSession, `${current}\n`); }
  };
  const timer = setInterval(poll, pollMs());
  return new Promise((resolve) => {
    child.on('error', (e) => { clearInterval(timer); say(`claude could not start (${e.code || 'error'})`); resolve(1); });
    child.on('exit', (code, sig) => { clearInterval(timer); poll(); resolve(code === null ? (sig ? 1 : 0) : code); }); // never loops a dead claude: the keeper decides
  });
}

// ---------------------------------------------------------------- command line

const USAGE = 'usage: duet-bridge.js install [--from MACHINE | --server Name=URL...] | login | start [--host X] [--ignore-down NAME]... | stop [--host X] | status [--host X] | restart [--host X] | move --to X [--host Y] | keep [--home DIR] | keeper-install [--home DIR] | keeper-uninstall [--home DIR]   (every verb takes --json)';
const OPTIONS = {
  install: ['server', 'from', 'remote-repo'], config: [], login: [], start: ['host', 'ignore-down', 'ready-ms', 'except', 'remote-repo'], stop: ['host', 'reason', 'remote-repo'],
  status: ['host', 'remote-repo'], restart: ['host', 'ready-ms', 'ignore-down', 'remote-repo'], move: ['to', 'host', 'ready-ms', 'ignore-down', 'remote-repo'], run: [], check: ['ignore-down', 'except'], keep: ['home'], 'keeper-install': ['home'], 'keeper-uninstall': ['home'],
};
const REPEAT = new Set(['server', 'ignore-down', 'except']);

function parseArgs(argv) {
  const verb = argv[0];
  if (!OPTIONS[verb]) return { error: argv.length ? `unknown verb "${clip(verb, 30)}"` : 'no verb' };
  const o = { verb, json: false, host: null, to: null, from: null, server: [], ignoreDown: [], except: [], readyMs: 0, reason: '', remoteRepo: '' };
  for (let i = 1; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--json') { o.json = true; continue; }
    let val = null;
    const eq = /^(--[a-z-]+)=([\s\S]*)$/.exec(a);
    if (eq) { a = eq[1]; val = eq[2]; }
    const key = a.slice(2);
    if (!a.startsWith('--') || !OPTIONS[verb].includes(key)) return { error: `${verb} does not take "${clip(a, 30)}"` };
    if (val === null) { val = argv[++i]; if (val === undefined || val.startsWith('--')) return { error: `${a} needs a value` }; }
    if (REPEAT.has(key)) o[key === 'ignore-down' ? 'ignoreDown' : key].push(val);
    else if (key === 'ready-ms') { o.readyMs = Number(val); if (!Number.isFinite(o.readyMs) || o.readyMs < 1000 || o.readyMs > 600000) return { error: '--ready-ms: 1000 to 600000' }; } else o[key === 'remote-repo' ? 'remoteRepo' : key] = val;
  }
  return o;
}

/** Run [verb], never throwing: a refusal is one plain message and exit 1. */
async function execute(verb, opts, out) {
  try { return await VERBS[verb](opts, out); } catch (e) {
    out.say(e instanceof D.BridgeRefusal ? e.message : `${verb} failed: ${clip(e && e.message, 200)}`);
    return 1;
  }
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { process.stderr.write(`${opts.error}\n${USAGE}\n`); return 2; }
  if (opts.verb === 'run') return runWrapper();
  if (opts.home) process.env.WT_BRIDGE_HOME = path.resolve(opts.home); // #774: a boot task cannot carry an environment variable, so the keeper's task names a non-default bridge folder here
  const out = new Out();
  const exit = await execute(opts.verb, opts, out);
  const text = opts.json
    ? `${JSON.stringify({ verb: opts.verb, exit, ok: exit === 0, lines: out.lines, data: out.data }).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`
    : `${out.lines.join('\n')}\n`;
  await new Promise((resolve) => (opts.json || exit === 0 ? process.stdout : process.stderr).write(text, resolve)); // flushed before the process exits
  return exit;
}

/** What the keeper is handed (#774): the kit's own I/O, so there is ONE way to read a registry, a lock, a login or a server and ONE start path. A test passes a fake. */
const kit = { D, Out, bridgeHome, startLocal, clusterGraph, ownTarget, loadConfig, tokenSelf, api, readJson, readText, writeAtomic, rmIf, isAlive, sleep };
module.exports = { ...kit, main, parseArgs, execute, VERBS };

// #826: exitCode, never process.exit() - on Windows (node 24) exiting right after a second fetch aborts in libuv (0xC0000409).
if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`duet-bridge: ${scrub(e && e.message)}\n`); process.exitCode = 1; });
