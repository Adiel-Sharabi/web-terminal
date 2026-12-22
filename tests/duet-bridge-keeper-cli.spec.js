// @ts-check
// #774 - scripts/duet-bridge-keeper.js, the I/O half of the keeper: the REAL `keepLoop` with a fake clock against REAL stub HTTP servers (a web-terminal
// server, an ntfy relay), a temp bridge folder made by the script's own `install` (real ACLs) and the kit's own `startLocal`. Edge cases 25-34 of
// handoffs/brief-763-G2-keeper.md plus the stranded restart marker; the installer (35-37) is tests/duet-bridge-keeper-install.spec.js. Case 24 (one
// sender) is tests/ntfy-send.spec.js, the RULES are tests/duet-bridge-keeper.spec.js. Subprocesses only where a process is the point: the lock's exit
// code, a keeper killed in the middle of a restart, `status`.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const D = require('../lib/duet-bridge');
const K = require('../lib/duet-bridge-keeper');
const kit = require('../scripts/duet-bridge.js');
const keeper = require('../scripts/duet-bridge-keeper.js');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'duet-bridge.js');
const KEEPER_SRC = path.join(ROOT, 'scripts', 'duet-bridge-keeper.js');
const MIN = 60000;
const DAY = 86400000;
const START_MS = 1797691124896; // the measured Windows pair (brief test 3): a FILETIME `procStart` and the process start it names
const procStartOf = (ms) => String(BigInt(ms + 11644473600000) * 10000n); // claude writes it as a STRING of digits (claude 2.1.353)
const TOPIC = `topic-${crypto.randomBytes(6).toString('hex')}`;
const EMAIL = 'owner@example.test';
const uuid = () => crypto.randomUUID();
const hex = (n) => crypto.randomBytes(n).toString('hex');
const wtsToken = () => `wts_${crypto.randomBytes(32).toString('base64url')}`;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rmChildren = (dir) => { for (const e of fs.existsSync(dir) ? fs.readdirSync(dir) : []) fs.rmSync(path.join(dir, e), { recursive: true, force: true }); };
/** Run the script as a child WITHOUT blocking this process: the stub servers live here and the child talks to them. */
function exec(args, env, ms = 60000) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [SCRIPT, ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, ms); // our own child, by the handle we hold
    c.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// ---------------------------------------------------------------- stub servers

/** The web-terminal server of the host: its own rows, a peer's rows in the cluster graph, and a record of every call. Never answers a typed byte. */
class Stub {
  constructor() {
    this.rows = []; // this host's rows (what `GET /api/sessions` lists)
    this.peerRows = []; // another host's rows, seen only in the cluster graph
    this.calls = [];
    this.down = false; // every connection is dropped
    this.ready = true; // what a session created here reports
    this.deleteMode = 'ok'; // 'ok' | 'drop-answer' (the row goes, the answer never comes)
    this.onCreate = null;
    this.failCreate = false; // POST /api/sessions answers 500
    this.onDelete = null; // called after a session row was removed
    this.onFailCreate = null; // called when a create is refused (failCreate)
    this.onGraph = null; // called on every GET /api/cluster/sessions
    this.scopedTokens = new Map();
    this.scoped = 'ok';
    this.version = '1.191.0 (abc1234)';
  }

  get url() { return `http://127.0.0.1:${this.port}`; }
  posts() { return this.calls.filter((c) => c.method === 'POST' && c.path === '/api/sessions'); }
  deletes() { return this.calls.filter((c) => c.method === 'DELETE'); }
  /** Anything that would TYPE into a session: the keeper must never send one (it asserts in every test's afterEach). */
  typed() { return this.calls.filter((c) => /\/(input|prompt|answer|keys|key|paste|write)(\/|$)/.test(c.path)); }
  add({ service = 'duet-bridge', name = 'Duet bridge', gone = false, ready = true, createdAt = Date.now() } = {}) {
    const row = { id: uuid(), name, cwd: this.home, status: 'idle', agent: 'claude', agentReady: ready, blockedPrompt: null, spawn: { createdAt }, ...(service ? { service } : {}), ...(gone ? { agentGone: true } : {}) };
    this.rows.push(row);
    return row;
  }

  graph() {
    const own = this.rows.map((r) => ({ ...r, server: 'Home', serverUrl: null }));
    const other = this.peerRows.map((r) => ({ ...r, server: 'Other', serverUrl: 'http://127.0.0.1:9' }));
    const servers = [{ name: 'Home', url: null, online: true, needsAuth: false, version: this.version, sessionsRead: true }];
    if (this.peerRows.length) servers.push({ name: 'Other', url: 'http://127.0.0.1:9', online: true, needsAuth: false, version: this.version, sessionsRead: true });
    return { sessions: [...own, ...other], servers };
  }

  listen() {
    this.server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => this.handle(req, res, Buffer.concat(chunks).toString('utf8')));
    });
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; resolve(undefined); }));
  }

  close() { return new Promise((resolve) => { this.server.closeAllConnections(); this.server.close(() => resolve(undefined)); }); }

  handle(req, res, raw) {
    if (this.down) return req.socket.destroy();
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
    const p = new URL(req.url, 'http://x').pathname;
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
    this.calls.push({ method: req.method, path: p, body, auth });
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/api/scoped-token/self') {
      const exp = this.scopedTokens.get(auth);
      if (this.scoped === '401' || exp === undefined) return send(401, { error: 'invalid token' });
      return send(200, { id: 'abc123abc123', label: 'client:duet-bridge', grants: ['bridge'], expires: exp });
    }
    if (!auth || auth.startsWith('wts_')) return send(403, { error: 'a bridge token never creates or lists sessions' });
    let m;
    if (req.method === 'GET' && p === '/api/cluster/sessions') { if (this.onGraph) this.onGraph(); return send(200, this.graph()); }
    if (req.method === 'GET' && p === '/api/sessions') return send(200, this.rows.map((r) => ({ ...r })));
    if (req.method === 'GET' && p === '/api/maintenance/status') return send(200, { hold: this.hold || null, safeToRestart: null, sessions: [] });
    if (req.method === 'POST' && p === '/api/sessions') {
      if (this.failCreate) { if (this.onFailCreate) this.onFailCreate(); return send(500, { error: 'boom' }); }
      const row = { id: uuid(), name: body.name, cwd: body.cwd, status: 'idle', agent: body.agent, service: body.service, agentReady: this.ready === true, blockedPrompt: null, spawn: { createdAt: Date.now() } };
      this.rows.push(row);
      if (this.onCreate) this.onCreate(row);
      return send(200, { id: row.id, agent: row.agent, agentReady: row.agentReady, service: row.service });
    }
    if ((m = /^\/api\/sessions\/([^/]+)\/brief$/.exec(p)) && req.method === 'PATCH') return send(200, { ok: true });
    if ((m = /^\/api\/sessions\/([^/]+)$/.exec(p)) && req.method === 'DELETE') {
      const i = this.rows.findIndex((r) => r.id === m[1]);
      if (i < 0) return send(404, { error: 'no such session' });
      this.rows.splice(i, 1);
      if (this.onDelete) this.onDelete(m[1]);
      if (this.deleteMode === 'drop-answer') return undefined; // the row is gone and the caller waits for ever
      return send(200, { ok: true });
    }
    return send(404, { error: 'not found' });
  }
}

/** A stand-in for ntfy.sh: records every POST. mode: 'ok' | 'hang' (never answers). */
class Relay {
  constructor() { this.requests = []; this.mode = 'ok'; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  listen() {
    this.server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        this.requests.push(body);
        if (this.mode === 'hang') return;
        if (this.mode === 'redirect') { res.writeHead(307, { Location: this.redirectTo }); res.end(); return; }
        res.writeHead(200); res.end('{}');
      });
    });
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; resolve(undefined); }));
  }
  close() { return new Promise((resolve) => { this.server.closeAllConnections(); this.server.close(() => resolve(undefined)); }); }
}

// ---------------------------------------------------------------- the world

/** @type {string} */ let TMP;
/** @type {string} */ let HOME;
const worlds = [];
const ENV_KEYS = ['WT_BRIDGE_HOME', 'WT_API_TOKENS_FILE', 'WT_CLUSTER_TOKENS_FILE', 'WT_SESSION_PORT', 'WT_USAGE_FREEZE_FILE', 'WT_BRIDGE_CLAUDE', 'WT_BRIDGE_POLL_MS', 'WT_BRIDGE_READY_MS', 'WT_BRIDGE_ADMIN_MEMBERS', 'WT_CONFIG_FILE', 'WT_KEEPER_POLL_MS'];
let savedEnv = null;

function writeLogin(home, { expiresIn = 25 * DAY } = {}) {
  const ch = path.join(home, 'claude-home');
  fs.writeFileSync(path.join(ch, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', subscriptionType: 'max', refreshTokenExpiresAt: Date.now() + expiresIn } }));
  fs.writeFileSync(path.join(ch, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: EMAIL, organizationName: 'Fixture Org' }, projects: { [home.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }));
}

/** [opts.ntfy]: put a relay target into the config the keeper reads (false = a config with none; 'missing' = no file; 'garbage' = an unreadable file).
 *  [opts.lastSession]: write `last-session` (the bridge's home is this host). [opts.loginIn]: ms until the bridge login expires. */
async function makeWorld({ ntfy = true, lastSession = true, loginIn = 25 * DAY, tokenIn = 60 * DAY } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'w-'));
  const stub = new Stub();
  await stub.listen();
  const relay = new Relay();
  await relay.listen();
  const w = { dir, stub, relay, secrets: [], lay: D.layout(HOME), last: uuid(), freeze: path.join(dir, 'usage-freeze.json'), configFile: path.join(dir, 'config.json') };
  worlds.push(w);
  stub.home = HOME;
  for (const d of ['tokens', 'claude-home']) rmChildren(path.join(HOME, d));
  for (const x of ['stopped', 'lock', 'last-session', 'seen.json', 'bridge.json', 'keeper.json', 'keeper.lock', ...D.FILE_NAMES]) fs.rmSync(path.join(HOME, x), { force: true });
  fs.rmSync(path.join(HOME, 'logs'), { recursive: true, force: true });
  const fullToken = `full-${hex(8)}`;
  const apiFile = path.join(dir, 'api-tokens.json');
  fs.writeFileSync(apiFile, JSON.stringify({ [fullToken]: { label: 'test', expires: new Date(Date.now() + 30 * DAY).toISOString() } }));
  const clusterFile = path.join(dir, 'cluster-tokens.json');
  fs.writeFileSync(clusterFile, '{}');
  const tok = wtsToken();
  stub.scopedTokens.set(tok, Date.now() + tokenIn);
  fs.writeFileSync(path.join(HOME, 'tokens', 'Home.token'), `${tok}\n`);
  w.secrets.push(fullToken, tok);
  fs.writeFileSync(path.join(HOME, 'bridge.json'), JSON.stringify({ servers: [{ name: 'Home', url: stub.url }] }, null, 2));
  writeLogin(HOME, { expiresIn: loginIn });
  fs.mkdirSync(path.join(HOME, 'claude-home', 'sessions'), { recursive: true });
  if (lastSession) fs.writeFileSync(w.lay.lastSession, `${w.last}\n`);
  if (ntfy === true) fs.writeFileSync(w.configFile, JSON.stringify({ claudeAccountAutoSwitch: { ntfy: { server: relay.url, topic: TOPIC } } }));
  else if (ntfy === false) fs.writeFileSync(w.configFile, JSON.stringify({ claudeAccountAutoSwitch: {} }));
  else if (ntfy === 'garbage') fs.writeFileSync(w.configFile, '{ not json');
  const env = {
    WT_BRIDGE_HOME: HOME, WT_API_TOKENS_FILE: apiFile, WT_CLUSTER_TOKENS_FILE: clusterFile, WT_SESSION_PORT: String(stub.port), WT_USAGE_FREEZE_FILE: w.freeze,
    WT_BRIDGE_CLAUDE: path.join(TMP, 'stub-claude.js'), WT_BRIDGE_POLL_MS: '30', WT_BRIDGE_READY_MS: '1500', WT_BRIDGE_ADMIN_MEMBERS: '', WT_CONFIG_FILE: w.configFile,
  };
  w.env = env;
  if (!savedEnv) { savedEnv = {}; for (const k of ENV_KEYS) savedEnv[k] = process.env[k]; } // once per test: a test with two worlds restores to the REAL environment
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  delete process.env.WT_KEEPER_POLL_MS;
  /** The bridge's claude registers (a live pid whose start time is the recorded one) / is gone. */
  w.claudeUp = (sessionId = w.last) => fs.writeFileSync(path.join(HOME, 'claude-home', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, procStart: procStartOf(START_MS), cwd: HOME }));
  w.claudeDown = () => rmChildren(path.join(HOME, 'claude-home', 'sessions'));
  w.freezeOn = () => fs.writeFileSync(w.freeze, JSON.stringify({ since: new Date().toISOString(), reason: 'test freeze', by: 'test' }));
  w.freezeOff = () => fs.rmSync(w.freeze, { force: true });
  w.heartbeat = () => readJson(w.lay.keeperJson);
  w.log = () => { try { return fs.readFileSync(w.lay.keeperLog, 'utf8'); } catch { return ''; } };
  w.clock = (start = Date.now()) => { const c = { t: start, now: () => c.t, sleep: async (ms) => { c.t += ms; await new Promise((r) => setImmediate(r)); } }; return c; };
  /** Run the real loop. [hooks]: `{pollIndex: fn}` run just before that poll. [deps] override the fake-clock defaults. */
  w.run = async (polls, { hooks = {}, clock = w.clock(), kitImpl = kit, ...deps } = {}) => {
    let i = 0;
    const r = await keeper.keepLoop(kitImpl, {
      now: clock.now, sleep: clock.sleep, pollMs: MIN, processStart: async () => ({ known: true, startMs: START_MS }), platform: 'win32',
      ntfyTimeoutMs: 2000, ntfyRetryMs: 60, localDay: () => '2026-12-21', maxPolls: polls,
      shouldStop: () => { const n = i++; if (hooks[n]) hooks[n](); return false; }, ...deps,
    });
    return { ...r, clock };
  };
  return w;
}

/** Every file of the bridge folder as text, for "this string is nowhere on disk" checks. */
function allText(dir) {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (!/\.(exe|png)$/i.test(e.name)) { try { out.push(fs.readFileSync(p, 'utf8')); } catch { /* locked */ } } } };
  walk(dir);
  return out.join('\n');
}

test.beforeAll(async () => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-keeper-cli-'));
  fs.writeFileSync(path.join(TMP, 'stub-claude.js'), '// the bridge never runs it here: the stub server only records the start\n');
  HOME = path.join(TMP, 'a bridge home'); // a folder with a space, made by the script's own install: every later verb passes the REAL ACL check
  const r = spawnSync(process.execPath, [SCRIPT, 'install', '--server', 'Seed=http://127.0.0.1:9'], { env: { ...process.env, WT_SESSION_PORT: '9', WT_BRIDGE_HOME: HOME }, encoding: 'utf8' });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
});
test.afterEach(async () => {
  for (const w of worlds.splice(0)) {
    expect(w.stub.typed().map((c) => `${c.method} ${c.path}`), 'the keeper typed into a session').toEqual([]);
    await w.stub.close();
    await w.relay.close();
  }
  // Restore only what a test of ours changed: a test that built no world saved nothing, and the suite's own values for these keys (the config sets WT_USAGE_FREEZE_FILE, WT_CONFIG_FILE, ... in every worker) must survive it.
  if (savedEnv) for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  savedEnv = null;
});
test.afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });
test.setTimeout(120000);

const pushes = (w) => w.relay.requests.filter(Boolean);

// ---------------------------------------------------------------- the restart (30), the cold restart (34)

test.describe('the restart', () => {
  test('30: a dead claude is restarted ONCE after the 3-poll debounce: this host\'s own bridge row is deleted by id, the kit\'s start body is posted, a healed restart pushes nothing', async () => {
    const w = await makeWorld();
    const own = w.stub.add({ gone: true }); // the session is listed, its claude has ended
    const work = w.stub.add({ service: null, name: 'some work' }); // an ordinary session of this host: never touched
    w.stub.peerRows.push({ id: uuid(), name: 'peer work', cwd: 'x', status: 'idle', agent: 'claude', agentReady: true, spawn: { createdAt: 1 }, service: 'other-service' }); // a peer's session of another service: never touched
    w.stub.onCreate = () => w.claudeUp(); // the new claude registers
    const r = await w.run(16);
    expect(r.exit).toBe(0);
    expect(w.stub.deletes().map((c) => c.path)).toEqual([`/api/sessions/${own.id}`]);
    expect(w.stub.rows.map((x) => x.id)).toContain(work.id);
    expect(w.stub.posts()).toHaveLength(1);
    expect(w.stub.posts()[0].body).toEqual({ name: 'Duet bridge', cwd: HOME, autoCommand: D.launchCommand(ROOT), agent: 'claude', probe: false, service: 'duet-bridge' });
    const hb = w.heartbeat();
    expect(hb.state).toBe('up');
    expect(hb.restartsToday).toBe(1);
    expect(hb.failures).toBe(0); // alive for 10 minutes: a success zeroes the count
    expect(hb.lastRestartAt).not.toBeNull();
    expect(pushes(w)).toEqual([]); // a restart that heals is logged and counted, never pushed
    expect(fs.existsSync(w.lay.stopped)).toBe(false); // the kit's marker is gone again
    expect(w.log()).toMatch(/restart \(resuming the conversation\)/);
  });

  test('30b: a claude that never comes back: the first failed restart pushes ONE trouble in generic words, later ones none; when it heals ONE back; nothing names a host, path, topic, token or account', async () => {
    const w = await makeWorld();
    w.stub.add({ gone: true });
    const r = await w.run(12, { hooks: { 8: () => w.claudeUp() } }); // two restarts fail (a start window is 2 minutes), then it heals before a third
    expect(r.exit).toBe(0);
    const sent = pushes(w);
    expect(sent.map((p) => p.message)).toEqual([K.MESSAGES['start-failed'], K.MESSAGES.back]);
    for (const p of sent) {
      expect(p.title).toBe('Duet bridge');
      expect(p.topic).toBe(TOPIC); // the relay needs it; it is the ONLY place it goes
      const text = `${p.title} ${p.message}`;
      for (const secret of [HOME, os.hostname(), EMAIL, w.last, ...w.secrets]) expect(text.includes(secret), 'a secret is in a push').toBe(false);
    }
  });

  test('34: web-terminal restarts (the server drops every connection, then lists the restored session): nothing is started, nothing is pushed', async () => {
    const w = await makeWorld();
    const row = w.stub.add({ ready: false }); // the restored session: its claude is starting
    const r = await w.run(10, { hooks: { 0: () => { w.stub.down = true; }, 4: () => { w.stub.down = false; }, 6: () => { row.agentReady = true; w.claudeUp(); } } });
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(w.stub.deletes()).toEqual([]);
    expect(w.stub.rows.map((x) => x.id)).toEqual([row.id]);
    expect(pushes(w)).toEqual([]); // 4 minutes of a down server: under the 10 minute alert
    expect(w.heartbeat().state).toBe('up');
  });

  test('34b: the session is gone for good and `last-session` is there: ONE start, resuming; no `last-session` but a bridge was seen here: ONE start flagged as a new conversation', async () => {
    const a = await makeWorld();
    a.stub.onCreate = () => a.claudeUp();
    const ra = await a.run(8);
    expect(ra.exit).toBe(0);
    expect(a.stub.posts()).toHaveLength(1);
    expect(a.heartbeat().newThread).toBe(false);
    expect(fs.readFileSync(a.lay.lastSession, 'utf8').trim()).toBe(a.last); // the keeper never rewrites the recorded conversation
    const b = await makeWorld({ lastSession: false });
    b.claudeUp(); // a claude whose cwd is the bridge folder is the bridge when there is no `last-session`
    b.stub.onCreate = () => b.claudeUp();
    const rb = await b.run(10, { hooks: { 2: () => b.claudeDown() } });
    expect(rb.exit).toBe(0);
    expect(b.stub.posts()).toHaveLength(1);
    expect(b.heartbeat().newThread).toBe(true);
    expect(b.log()).toMatch(/NEW conversation/);
  });

  test('another host started a bridge at the same moment and was first: the kit removes our new session, the attempt is refunded, and the keeper stands by', async () => {
    const w = await makeWorld();
    w.stub.onCreate = () => w.stub.peerRows.push({ id: uuid(), name: 'Duet bridge', cwd: 'x', status: 'idle', agent: 'claude', agentReady: true, spawn: { createdAt: 1 }, service: 'duet-bridge' });
    const r = await w.run(8);
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toHaveLength(1); // one start, not one per poll
    expect(w.stub.deletes()).toHaveLength(1); // the duplicate the kit removed
    expect(w.stub.rows).toEqual([]);
    expect(w.heartbeat().restartsToday).toBe(0); // refunded: it was not our bridge that runs
    expect(w.heartbeat().state).toBe('standby');
    expect(pushes(w)).toEqual([]);
  });

  test('a host that never ran the bridge (no `last-session`, nothing seen) is left alone', async () => {
    const w = await makeWorld({ lastSession: false });
    const r = await w.run(8);
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(w.heartbeat().state).toBe('not-started');
    expect(pushes(w)).toEqual([]);
  });

  test('another host runs the bridge: standby, nothing is started, nothing is pushed', async () => {
    const w = await makeWorld();
    w.stub.peerRows.push({ id: uuid(), name: 'Duet bridge', cwd: 'x', status: 'idle', agent: 'claude', agentReady: true, spawn: { createdAt: 1 }, service: 'duet-bridge' });
    const r = await w.run(8);
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(w.heartbeat().state).toBe('standby');
    expect(pushes(w)).toEqual([]);
  });
});

// ---------------------------------------------------------------- the stop marker, the freeze, the stranded restart marker

test.describe('markers and the freeze', () => {
  const marker = (by, reason, at) => `${JSON.stringify(D.stopMarker({ by, reason, now: at }))}\n`;

  test('a `stop` marker (any age) is left alone: nothing is started or pushed; a `stop` the owner asked for is no outage', async () => {
    const w = await makeWorld();
    const clock = w.clock();
    fs.writeFileSync(w.lay.stopped, marker('duet-bridge stop', 'stopped on request', clock.now() - 10 * MIN));
    const r = await w.run(8, { clock });
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(fs.existsSync(w.lay.stopped)).toBe(true);
    expect(w.heartbeat().state).toBe('stopped');
    expect(w.heartbeat().stopped).toBe(true);
    expect(pushes(w)).toEqual([]);
  });

  test('a restart marker a DEAD restart left behind (older than 5 minutes, no claude) is removed, and the bridge is started ONCE', async () => {
    const w = await makeWorld();
    const clock = w.clock();
    fs.writeFileSync(w.lay.stopped, marker(D.RESTART_MARKER.by, D.RESTART_MARKER.reason, clock.now() - 6 * MIN));
    w.stub.onCreate = () => w.claudeUp();
    const r = await w.run(8, { clock });
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toHaveLength(1);
    expect(fs.existsSync(w.lay.stopped)).toBe(false);
    expect(w.log()).toMatch(/removed the restart marker/);
  });

  test('a restart marker younger than 5 minutes is a restart in flight: left alone', async () => {
    const w = await makeWorld();
    const clock = w.clock();
    fs.writeFileSync(w.lay.stopped, marker(D.RESTART_MARKER.by, D.RESTART_MARKER.reason, clock.now() - 2 * MIN));
    const r = await w.run(2, { clock }); // two polls: at most 4 minutes old
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(fs.existsSync(w.lay.stopped)).toBe(true);
  });

  test('29: the kit\'s own lock is held (a `start` or `move` in flight): the round is skipped, no attempt is counted, nothing is posted; when it is released the start follows', async () => {
    const w = await makeWorld();
    fs.writeFileSync(w.lay.lock, JSON.stringify({ pid: process.pid, at: Date.now() })); // a live start of this host
    w.stub.onCreate = () => w.claudeUp();
    const r = await w.run(8, { hooks: { 5: () => fs.rmSync(w.lay.lock, { force: true }) } });
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toHaveLength(1); // only after the lock went
    expect(w.heartbeat().restartsToday).toBe(1); // the skipped rounds were refunded
    expect(pushes(w)).toEqual([]);
  });

  test('29b: a `move` (a stop marker) or a freeze that arrives AFTER the keeper looked, before its start: the guard re-reads both under the kit\'s lock and nothing is posted', async () => {
    const w = await makeWorld();
    let armed = 'marker';
    const wrapped = { ...kit, startLocal: async (opts, out, o) => {
      if (armed === 'marker') fs.writeFileSync(w.lay.stopped, marker('duet-bridge move', 'moved to another host', Date.now()));
      else if (armed === 'freeze') { w.freezeOn(); const why = o.guard(); expect(why, 'the keeper\'s guard re-reads the freeze').toMatch(/usage freeze/); throw Object.assign(new Error(why), { skip: true }); } // what the kit does with a guard's answer
      return kit.startLocal(opts, out, o);
    } };
    const r1 = await w.run(3, { kitImpl: wrapped }); // restart attempted at poll 3: the marker lands first
    expect(r1.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(fs.readFileSync(w.lay.stopped, 'utf8')).toMatch(/duet-bridge move/); // the `move`'s marker stands
    expect(w.heartbeat().restartsToday).toBe(0); // refunded
    fs.rmSync(w.lay.stopped, { force: true });
    armed = 'freeze';
    const r2 = await w.run(4, { kitImpl: wrapped, clock: r1.clock });
    expect(r2.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(w.heartbeat().restartsToday).toBe(0);
  });

  test('14: a usage freeze: nothing is started, ONE push for the whole freeze, the start follows once it lifts; a RUNNING bridge is left alone', async () => {
    const w = await makeWorld();
    w.freezeOn();
    w.stub.onCreate = () => w.claudeUp();
    const r = await w.run(22, { hooks: { 7: () => w.freezeOff() } }); // lifted at 7, started at 9, alive for 10 minutes by 19
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toHaveLength(1);
    expect(pushes(w).map((p) => p.message)).toEqual([K.MESSAGES['frozen-wait'], K.MESSAGES.back]);
    const q = await makeWorld();
    q.claudeUp();
    q.freezeOn();
    expect((await q.run(6)).exit).toBe(0);
    expect(q.stub.posts()).toEqual([]);
    expect(pushes(q)).toEqual([]);
    expect(q.heartbeat().frozen).toBe(true);
  });

  test('#841: under a restart hold the keeper deletes nothing and posts nothing, never gives up, and starts once the hold is over', async () => {
    const w = await makeWorld();
    const own = w.stub.add({ gone: true }); // a restart would delete this row first
    w.stub.hold = { reason: 'a restart is coming', startedAt: Date.now() };
    w.stub.onCreate = () => w.claudeUp();
    let underHold = null;
    const r = await w.run(24, { hooks: { 14: () => { underHold = [w.stub.deletes().length, w.stub.posts().length]; w.stub.hold = null; } } });
    expect(r.exit).toBe(0);
    expect(underHold, 'deletes and posts while the hold was on').toEqual([0, 0]);
    expect(w.stub.deletes().map((c) => c.path)).toEqual([`/api/sessions/${own.id}`]);
    expect(w.stub.posts()).toHaveLength(1); // only after the hold: a held attempt is refunded, not counted toward giving up
    for (const gave of ['gave-up-failures', 'gave-up-cap']) {
      expect(K.MESSAGES[gave]).toBeTruthy();
      expect(pushes(w).map((p) => p.message)).not.toContain(K.MESSAGES[gave]);
    }
  });

  test('15: frozen AND stopped, bridge dead: nothing at all, no push (the marker wins)', async () => {
    const w = await makeWorld();
    w.freezeOn();
    fs.writeFileSync(w.lay.stopped, marker('duet-bridge stop', 'stopped on request', Date.now()));
    expect((await w.run(8)).exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(pushes(w)).toEqual([]);
  });
});

// ---------------------------------------------------------------- the alerts (25, 26)

test.describe('alerts', () => {
  test('25: a relay that refuses: the loop keeps its cadence, ONE retry, then "undelivered" and no third try', async () => {
    const w = await makeWorld();
    w.freezeOn(); // a trouble push at poll 1
    await w.relay.close(); // the port stays: connections are refused
    w.relay.requests = [];
    const stamps = [];
    const clock = w.clock();
    const r = await w.run(8, { clock, sleep: async (ms) => { clock.t += ms; stamps.push(w.heartbeat() && w.heartbeat().at); await realSleep(60); }, ntfyRetryMs: 80 });
    expect(r.exit).toBe(0);
    await realSleep(200);
    expect(w.heartbeat().alerts === 'undelivered' || /alert undelivered/.test(w.log())).toBe(true);
    expect(w.log().match(/one retry/g)).toHaveLength(1);
    expect(w.log().match(/given up/g)).toHaveLength(1);
    const times = stamps.filter(Boolean);
    expect(times.length).toBeGreaterThanOrEqual(7);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBe(MIN); // the clock the loop keeps is the poll interval, whatever the relay did
    // the relay was closed by this test: re-listen so afterEach can close it
    await w.relay.listen();
  });

  test('25b: a relay that never answers: the polls do not wait for it; exactly two requests (one retry) and the push is marked undelivered', async () => {
    const w = await makeWorld();
    w.freezeOn();
    w.relay.mode = 'hang';
    const at = [];
    const clock = w.clock();
    const t0 = Date.now();
    const r = await w.run(10, {
      clock, sleep: async (ms) => { clock.t += ms; await realSleep(100); }, ntfyTimeoutMs: 250, ntfyRetryMs: 80,
      hooks: { 2: () => at.push({ polls: 2, ms: Date.now() - t0, requests: w.relay.requests.length }) },
    });
    expect(r.exit).toBe(0);
    expect(at[0].ms).toBeLessThan(500); // poll 3 began before the two 250 ms timeouts (+ the retry wait) could have added up: the push is not awaited
    expect(w.relay.requests).toHaveLength(2); // the first, one retry, never a third
    await realSleep(500);
    expect(w.relay.requests).toHaveLength(2);
    expect(w.log()).toMatch(/alert undelivered/);
  });

  test('26: no alert target (a config without one, no config file, an unreadable one): the heartbeat says so, the loop runs, no request goes out, nothing is pushed', async () => {
    for (const ntfy of [false, 'missing', 'garbage']) {
      const w = await makeWorld({ ntfy });
      w.freezeOn();
      const r = await w.run(4);
      expect(r.exit, String(ntfy)).toBe(0);
      expect(w.heartbeat().alerts, String(ntfy)).toBe('not configured');
      expect(w.relay.requests, String(ntfy)).toEqual([]);
      expect(w.log(), String(ntfy)).toMatch(/no alert target/);
    }
  });

  test('26b: the alert topic and the relay address appear in no file of the bridge folder, and no secret in the keeper\'s own files', async () => {
    const w = await makeWorld({ loginIn: 3 * DAY, tokenIn: 10 * DAY });
    w.freezeOn();
    const r = await w.run(8);
    expect(r.exit).toBe(0);
    expect(pushes(w).length).toBeGreaterThan(0);
    const mine = [w.lay.keeperJson, w.lay.keeperLog].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    for (const s of [TOPIC, w.relay.url, EMAIL, HOME, ...w.secrets]) expect(mine.includes(s), 'a secret is in the keeper\'s files').toBe(false);
    const disk = allText(HOME);
    for (const s of [TOPIC, w.relay.url]) expect(disk.includes(s), 'the alert target is on disk').toBe(false);
  });

  test('21/20: a login within 7 days and a token within 14 days push ONCE each across many polls, in generic words', async () => {
    const w = await makeWorld({ loginIn: 5 * DAY, tokenIn: 10 * DAY });
    w.claudeUp();
    const r = await w.run(10);
    expect(r.exit).toBe(0);
    expect(pushes(w).map((p) => p.message).sort()).toEqual([K.MESSAGES['login-7d'], K.MESSAGES['token-14d']].sort());
    const tokenReads = w.stub.calls.filter((c) => c.path === '/api/scoped-token/self');
    expect(tokenReads).toHaveLength(1); // at start, then every 6 hours: not every poll
  });

  test('a refused bridge token (401) pushes once, naming nothing but "a bridge token"', async () => {
    const w = await makeWorld();
    w.claudeUp();
    w.stub.scoped = '401';
    expect((await w.run(6)).exit).toBe(0);
    expect(pushes(w).map((p) => p.message)).toEqual([K.MESSAGES['token-refused']]);
  });
});

// ---------------------------------------------------------------- the heartbeat (32), the log (33)

test.describe('heartbeat and log', () => {
  test('32: keeper.json is rewritten every poll, holds the documented keys and no token, topic, email or path, and a reader never sees a partial file', async () => {
    const w = await makeWorld({ loginIn: 5 * DAY });
    w.claudeUp();
    let done = false;
    let reads = 0;
    let bad = 0;
    const reader = (async () => {
      while (!done) {
        try { JSON.parse(fs.readFileSync(w.lay.keeperJson, 'utf8')); reads++; } catch (e) { if (e && e.code !== 'ENOENT' && e.code !== 'EBUSY' && e.code !== 'EPERM') bad++; }
        await new Promise((res) => setImmediate(res));
      }
    })();
    const clock = w.clock();
    const seen = new Set();
    const r = await w.run(200, { clock, sleep: async (ms) => { clock.t += ms; const h = w.heartbeat(); if (h) seen.add(h.at); await new Promise((res) => setImmediate(res)); } });
    done = true;
    await reader;
    expect(r.exit).toBe(0);
    expect(bad, 'a reader saw a partial heartbeat').toBe(0);
    expect(reads).toBeGreaterThan(50);
    expect(seen.size).toBeGreaterThanOrEqual(199); // a new heartbeat every poll
    const hb = w.heartbeat();
    for (const k of ['at', 'state', 'since', 'lastRestartAt', 'restartsToday', 'day', 'failures', 'nextAttemptAt', 'frozen', 'stopped', 'alerts']) expect(hb, k).toHaveProperty(k);
    const text = JSON.stringify(hb);
    for (const s of [TOPIC, EMAIL, HOME, TMP, os.hostname(), ...w.secrets, 'wts_']) expect(text.includes(s), `"${s.slice(0, 10)}" is in the heartbeat`).toBe(false);
  });

  test('32c: a heartbeat write that fails is logged and the keeper carries on: the next poll writes it again', async () => {
    const w = await makeWorld({ lastSession: false });
    let writes = 0;
    const flaky = { ...kit, writeAtomic: (file, text) => { if (file === w.lay.keeperJson && ++writes === 2) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return kit.writeAtomic(file, text); } };
    const clock = w.clock();
    const r = await w.run(5, { clock, kitImpl: flaky });
    expect(r.exit).toBe(0);
    expect(w.log()).toMatch(/heartbeat not written \(EPERM\)/);
    expect(w.heartbeat().at).toBe(clock.now() - MIN); // the last poll's heartbeat is there
  });

  test('33: keeper.log rotates at 1 MB and keeps three files; a token written to it is scrubbed', async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'log-'));
    const file = path.join(dir, 'logs', 'keeper.log');
    let t = Date.now();
    const log = keeper.makeLog(file, () => t);
    const line = `line ${'x'.repeat(250)}`;
    for (let i = 0; i < 4200; i++) { t += 1; log(`${line} ${i}`); } // about 1.1 MB: one rotation
    expect(fs.existsSync(`${file}.1`)).toBe(true);
    expect(fs.existsSync(`${file}.2`)).toBe(false);
    for (let i = 0; i < 9000; i++) { t += 1; log(`${line} ${i}`); } // several more
    expect(fs.existsSync(`${file}.2`)).toBe(true);
    expect(fs.existsSync(`${file}.3`)).toBe(false); // three files, never a fourth
    log(`a token ${wtsToken()} must never be written`); // last, so rotation cannot drop it before the check
    for (const f of [file, `${file}.1`, `${file}.2`]) expect(fs.statSync(f).size).toBeLessThanOrEqual(1024 * 1024);
    const kept = [file, `${file}.1`, `${file}.2`].map((f) => fs.readFileSync(f, 'utf8')).join('');
    expect(kept).toContain('wts_***'); // the token was written as the scrubbed placeholder
    expect(/wts_(?!\*\*\*)[A-Za-z0-9_-]/.test(kept), 'a bridge token is in the log').toBe(false);
  });
});

// ---------------------------------------------------------------- the lock (27), killed mid-restart (28), status

test.describe('single instance, a killed keeper, status', () => {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const deadPid = async () => { const c = spawn(process.execPath, ['-e', '0'], { windowsHide: true }); const pid = c.pid; await new Promise((r) => c.on('close', r)); return pid; };
  async function waitFor(fn, ms = 20000) { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await realSleep(50); } }

  test('27: a lock a live keeper holds: the second keeper returns 2 and touches nothing; a dead pid or a recycled pid (another start time) is taken over', async () => {
    const w = await makeWorld({ lastSession: false });
    fs.writeFileSync(w.lay.keeperLock, JSON.stringify({ pid: process.pid, startMs: START_MS }));
    const before = fs.statSync(w.lay.keeperLock);
    const held = await w.run(2);
    expect(held.exit).toBe(2);
    expect(held.pid).toBe(process.pid);
    expect(fs.existsSync(w.lay.keeperJson)).toBe(false);
    expect(fs.existsSync(w.lay.keeperLog)).toBe(false);
    expect(fs.statSync(w.lay.keeperLock).mtimeMs).toBe(before.mtimeMs);
    fs.writeFileSync(w.lay.keeperLock, JSON.stringify({ pid: await deadPid(), startMs: START_MS }));
    expect((await w.run(1)).exit).toBe(0); // a dead keeper's lock
    expect(fs.existsSync(w.lay.keeperLock)).toBe(false); // released at the end
    fs.writeFileSync(w.lay.keeperLock, JSON.stringify({ pid: process.pid, startMs: START_MS + 5000 }));
    expect((await w.run(1)).exit).toBe(0); // a recycled pid: alive, but it started at another time
  });

  test('27b: two real keepers: the second exits 2 saying whose it is and writes nothing; a status reads the first one\'s heartbeat as running', async () => {
    const w = await makeWorld({ lastSession: false });
    const env = { ...process.env, ...w.env, WT_KEEPER_POLL_MS: '150' };
    const first = spawn(process.execPath, [SCRIPT, 'keep'], { env, windowsHide: true, stdio: 'ignore' });
    try {
      await waitFor(() => fs.existsSync(w.lay.keeperJson) && fs.existsSync(w.lay.keeperLock));
      const lockBefore = fs.readFileSync(w.lay.keeperLock, 'utf8');
      const mtime = fs.statSync(w.lay.keeperLock).mtimeMs;
      const started = (w.log().match(/keeper started/g) || []).length;
      const second = await exec(['keep'], env);
      expect(second.status).toBe(2);
      expect(`${second.stdout}${second.stderr}`).toMatch(new RegExp(`a keeper already runs \\(pid ${first.pid}\\)`));
      expect(fs.readFileSync(w.lay.keeperLock, 'utf8')).toBe(lockBefore);
      expect(fs.statSync(w.lay.keeperLock).mtimeMs).toBe(mtime);
      expect((w.log().match(/keeper started/g) || []).length).toBe(started);
      for (const s of [TOPIC, ...w.secrets]) expect(`${second.stdout}${second.stderr}`.includes(s)).toBe(false);
      const st = await exec(['status', '--json'], env);
      expect(st.stdout, `status printed no JSON: exit ${st.status} ${st.stderr}`).toBeTruthy();
      const j = JSON.parse(st.stdout);
      expect(j.data.keeper.running).toBe(true);
    } finally { first.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 300)); }
  });

  test('32b: `status` says "keeper not running" when the heartbeat is older than three polls, and "no heartbeat yet" before the first', async () => {
    const w = await makeWorld({ lastSession: false });
    const run = async () => { const r = await exec(['status', '--json'], { ...process.env, ...w.env }); expect(r.stdout, `status printed no JSON: exit ${r.status} ${r.stderr}`).toBeTruthy(); const j = JSON.parse(r.stdout); return { text: j.lines.join('\n'), data: j.data }; };
    expect((await run()).text).toMatch(/keeper: no heartbeat yet/);
    fs.writeFileSync(w.lay.keeperJson, JSON.stringify({ at: Date.now() - 10 * MIN, state: 'up', restartsToday: 0 }));
    const old = await run();
    expect(old.text).toMatch(/keeper: not running \(its last heartbeat was 10 min ago\)/);
    expect(old.data.keeper.running).toBe(false);
    fs.writeFileSync(w.lay.keeperJson, JSON.stringify({ at: Date.now() - 1000, state: 'up', restartsToday: 2 }));
    expect((await run()).text).toMatch(/keeper: running \(up; 2 restarts today/);
  });

  test('28: a keeper killed in the middle of a restart (after the marker and the DELETE, before the POST): the attempt was recorded first, the stranded marker is cleared, and the next keeper starts the bridge ONCE', async () => {
    const w = await makeWorld();
    w.stub.add({ gone: true });
    w.stub.deleteMode = 'drop-answer'; // the server deletes the row; the keeper never hears
    const env = { ...process.env, ...w.env, WT_KEEPER_POLL_MS: '80', WT_CONFIG_FILE: w.configFile };
    fs.writeFileSync(w.configFile, JSON.stringify({ claudeAccountAutoSwitch: {} })); // no alerts: this test is about the restart
    const first = spawn(process.execPath, [SCRIPT, 'keep'], { env, windowsHide: true, stdio: 'ignore' });
    try {
      await waitFor(() => w.stub.deletes().length > 0);
      await waitFor(() => { const h = w.heartbeat(); return h && h.machine && h.machine.restartsToday === 1; });
    } finally { first.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 400)); }
    const persisted = w.heartbeat();
    expect(persisted.machine.restartsToday).toBe(1); // recorded BEFORE the DELETE
    expect(persisted.machine.attempt).toBeTruthy();
    expect(w.stub.posts()).toEqual([]); // it never got as far as the POST
    expect(JSON.parse(fs.readFileSync(w.lay.stopped, 'utf8')).by).toBe(D.RESTART_MARKER.by); // the kit's marker was left behind
    w.stub.deleteMode = 'ok';
    w.stub.onCreate = () => w.claudeUp();
    const clock = w.clock(Date.now() + 7 * MIN); // the next keeper starts a while later: the marker is older than the kit's start budget
    const r = await w.run(10, { clock, localDay: () => K.localDay(Date.now()) });
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toHaveLength(1); // exactly one start, not a restart per poll
    expect(fs.existsSync(w.lay.stopped)).toBe(false);
    expect(w.heartbeat().restartsToday).toBe(2); // both attempts count toward the cap
    expect(alive(first.pid)).toBe(false);
  });
});

// ---------------------------------------------------------------- the keeper never types (31)

test.describe('never types', () => {
  test('31: the keeper\'s code has no input, prompt or key path, and the gate catches one (positive control)', () => {
    const gate = /(\/input|\/prompt|\/answer|\/keys|typeInto\(|term\.write)/;
    for (const f of [KEEPER_SRC, path.join(ROOT, 'lib', 'duet-bridge-keeper.js')]) {
      const src = fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n'); // comments may name what is forbidden
      expect(gate.test(src), `${path.basename(f)} has a typing path`).toBe(false);
    }
    expect(gate.test('await api(t, "POST", `/api/sessions/${id}/input`, { data })')).toBe(true);
    expect(gate.test('runner.typeInto(t, id, text)')).toBe(true);
  });
});

// ---------------------------------------------------------------- the final gate's findings (#774)

test.describe('final gate', () => {
  const stopMarker = () => JSON.stringify({ at: Date.now(), by: 'duet-bridge stop', reason: 'stopped on purpose' });
  const marker = (by, reason, at) => JSON.stringify({ at, by, reason });

  test('G1: a live claude whose registry file holds `procStart` as claude writes it (a STRING of digits) is alive: nothing is restarted, no "cannot tell", no push', async () => {
    const w = await makeWorld();
    w.claudeUp();
    const file = readJson(path.join(HOME, 'claude-home', 'sessions', `${process.pid}.json`));
    expect(typeof file.procStart).toBe('string');
    const r = await w.run(8);
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(w.heartbeat().state).toBe('up');
    expect(w.heartbeat().lastSeenUpAt).not.toBeNull();
    expect(pushes(w)).toEqual([]);
  });

  test('G3: a restart whose create fails leaves NO stop marker (the keeper is not parked): it tries again after its backoff and the next one heals', async () => {
    const w = await makeWorld();
    w.stub.add({ gone: true });
    w.stub.failCreate = true;
    const r = await w.run(18, { hooks: { 3: () => { w.stub.failCreate = false; w.stub.onCreate = () => w.claudeUp(); } } }); // the first attempt fails, the one after its 1 minute backoff works
    expect(r.exit).toBe(0);
    expect(w.stub.posts().length).toBeGreaterThanOrEqual(2); // the failed one(s) and the one that worked
    expect(fs.existsSync(w.lay.stopped)).toBe(false);
    expect(['up', 'starting']).toContain(w.heartbeat().state);
    expect(w.log()).toMatch(/restart failed/);
    expect(w.log()).not.toMatch(/state \S+ -> stopped/);
    expect(pushes(w).map((p) => p.message)).toEqual([K.MESSAGES['start-failed'], K.MESSAGES.back]);
  });

  test('G4: a `stop` that lands while the keeper removes the old session is never overwritten: nothing is created, the owner\'s marker stays, no failure is counted', async () => {
    const w = await makeWorld();
    w.stub.add({ gone: true });
    w.stub.onDelete = () => fs.writeFileSync(w.lay.stopped, stopMarker());
    const r = await w.run(8);
    expect(r.exit).toBe(0);
    expect(w.stub.posts()).toEqual([]);
    expect(readJson(w.lay.stopped).by).toBe('duet-bridge stop');
    expect(w.heartbeat().state).toBe('stopped');
    expect(w.heartbeat().failures).toBe(0);
    expect(w.log()).toMatch(/a stop arrived during the restart/);
  });

  test('G4b: a `stop` that lands during the kit\'s cluster read (before the keeper\'s marker is written) wins too: no marker overwrite, no DELETE, no create', async () => {
    const w = await makeWorld();
    w.stub.add({ gone: true });
    let graphCalls = 0;
    w.stub.onGraph = () => { if (++graphCalls === 2) fs.writeFileSync(w.lay.stopped, stopMarker()); }; // the 1st read is the standby check, the 2nd is the start's own
    const r = await w.run(6);
    expect(r.exit).toBe(0);
    expect(w.stub.deletes()).toEqual([]);
    expect(w.stub.posts()).toEqual([]);
    expect(readJson(w.lay.stopped).by).toBe('duet-bridge stop');
  });

  test('G4c: a `stop` that lands while the new session is being created, and the create then fails, is never removed by the keeper\'s clean-up', async () => {
    const w = await makeWorld();
    w.stub.add({ gone: true });
    w.stub.failCreate = true;
    w.stub.onFailCreate = () => fs.writeFileSync(w.lay.stopped, stopMarker());
    const r = await w.run(5);
    expect(r.exit).toBe(0);
    expect(readJson(w.lay.stopped).by).toBe('duet-bridge stop');
    expect(w.heartbeat().state).toBe('stopped');
    expect(w.stub.posts()).toHaveLength(1); // one failed create, then the marker held it
  });

  test('G8: the keeper never follows a redirect of the relay: the topic goes to the configured address only', async () => {
    const w = await makeWorld();
    const other = new Relay();
    await other.listen();
    try {
      w.relay.mode = 'redirect';
      w.relay.redirectTo = `${other.url}/elsewhere`;
      w.stub.add({ gone: true });
      await w.run(12);
      expect(w.relay.requests.length).toBeGreaterThanOrEqual(1);
      expect(other.requests).toEqual([]);
      expect(w.log()).toMatch(/alert not delivered \(307\)/);
    } finally { await other.close(); }
  });

  test('G9: bridge.json "ntfy" names the config key that holds the alert target; the default key is not read when another one is named', async () => {
    const w = await makeWorld({ ntfy: false });
    fs.writeFileSync(w.configFile, JSON.stringify({ claudeAccountAutoSwitch: { ntfy: { server: 'http://127.0.0.1:9', topic: 'default-topic' } }, relogin: { ntfy: { server: w.relay.url, topic: TOPIC } } }));
    fs.writeFileSync(path.join(HOME, 'bridge.json'), JSON.stringify({ servers: [{ name: 'Home', url: w.stub.url }], ntfy: 'relogin.ntfy' }));
    w.stub.add({ gone: true });
    await w.run(10);
    expect(pushes(w).length).toBeGreaterThanOrEqual(1);
    expect(pushes(w).every((p) => p.topic === TOPIC)).toBe(true);
    expect(w.heartbeat().alerts).toBe('ok');
    const x = await makeWorld({ ntfy: false });
    fs.writeFileSync(x.configFile, JSON.stringify({ claudeAccountAutoSwitch: { ntfy: { server: x.relay.url, topic: TOPIC } } }));
    fs.writeFileSync(path.join(HOME, 'bridge.json'), JSON.stringify({ servers: [{ name: 'Home', url: x.stub.url }], ntfy: 'relogin.ntfy' })); // names a key that is not there
    x.stub.add({ gone: true });
    await x.run(10);
    expect(pushes(x)).toEqual([]);
    expect(x.heartbeat().alerts).toBe('not configured');
    for (const bad of ['__proto__.x', 'constructor.prototype', 'a..b']) expect(keeper.ntfyTargetOf(x.configFile, bad), bad).toBeNull();
    Object.defineProperty(Object.prototype, 'leak', { value: { server: x.relay.url, topic: TOPIC }, configurable: true }); // a key only the prototype has is no key of the config
    try { expect(keeper.ntfyTargetOf(x.configFile, 'leak')).toBeNull(); } finally { delete Object.prototype.leak; }
  });

  test('G10: a lock whose keeper never recorded its start time stays held while the heartbeat is fresh and is taken over once the heartbeat has stopped (a reboot recycled the pid)', async () => {
    const w = await makeWorld({ lastSession: false });
    const clock = w.clock();
    fs.writeFileSync(w.lay.keeperLock, JSON.stringify({ pid: process.pid, startMs: null }));
    fs.writeFileSync(w.lay.keeperJson, JSON.stringify({ at: clock.now() }));
    expect((await w.run(1, { clock })).exit).toBe(2);
    fs.writeFileSync(w.lay.keeperJson, JSON.stringify({ at: clock.now() - 10 * MIN }));
    expect((await w.run(1, { clock })).exit).toBe(0);
  });

  test('G10b: with no heartbeat yet, a lock of unknown identity is held while the lock file is young and taken over once it is older than three polls', async () => {
    const w = await makeWorld({ lastSession: false });
    fs.writeFileSync(w.lay.keeperLock, JSON.stringify({ pid: process.pid, startMs: null }));
    expect(fs.existsSync(w.lay.keeperJson)).toBe(false);
    expect((await w.run(1)).exit).toBe(2);
    const old = new Date(Date.now() - 10 * MIN);
    fs.utimesSync(w.lay.keeperLock, old, old);
    expect((await w.run(1)).exit).toBe(0);
  });

  test('G11: a stale restart marker is NOT removed while a kit start holds its lock', async () => {
    const w = await makeWorld();
    const clock = w.clock();
    fs.writeFileSync(w.lay.stopped, marker(D.RESTART_MARKER.by, D.RESTART_MARKER.reason, clock.now() - 6 * MIN));
    fs.writeFileSync(w.lay.lock, JSON.stringify({ pid: process.pid, at: clock.now() }));
    await w.run(3, { clock });
    expect(fs.existsSync(w.lay.stopped)).toBe(true);
    expect(w.stub.posts()).toEqual([]);
  });
});

// The suite's config sets these keys in every worker and the specs that run after this file read them (usage-freeze, handoff-routes, maintenance-routes):
// a test of ours that builds no world must leave them as it found them.
test.describe.serial('the environment the suite set survives a test that builds no world', () => {
  let before;
  test('a test that builds no world sets a key the cleanup knows', () => {
    before = process.env.WT_USAGE_FREEZE_FILE;
    process.env.WT_USAGE_FREEZE_FILE = 'set-by-the-suite-config';
  });
  test('the cleanup after it left the key alone', () => {
    try { expect(process.env.WT_USAGE_FREEZE_FILE).toBe('set-by-the-suite-config'); } finally { if (before === undefined) delete process.env.WT_USAGE_FREEZE_FILE; else process.env.WT_USAGE_FREEZE_FILE = before; }
  });
});
