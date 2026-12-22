// @ts-check
// #773 - scripts/duet-bridge.js as a SUBPROCESS, against stub web-terminal servers (each stub is one "host" of a cluster, with its
// own bridge folder) and a stub claude. Edge cases 18-34, 37, 38 and 40 of handoffs/brief-763-G1-kit.md, plus restart and the
// `--host` paths. The RULES are proven in tests/duet-bridge-kit.spec.js; this file proves the script applies them in the right
// ORDER (every check before the first DELETE, the marker before the DELETE, the lock, the duplicate guard) and prints no token.
// ACLs are REAL (icacls on Windows, modes elsewhere): every world starts from a folder the script's own `install` made.
// A remote verb runs through the peer stub's /api/exec, which really runs the script in bash with that peer's own environment.
// EVERY process here is pointed at temp token stores (api, cluster, scoped) and at a stub's port or a closed one: `install`
// registers tokens (#846), and without that it would write the checkout's real scoped-tokens.json or ask a real server.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const D = require('../lib/duet-bridge');
const rt = require('../lib/scoped-tokens');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'duet-bridge.js');
const WIN = process.platform === 'win32';
const DAY = 86400000;
const ICACLS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
const BASH = [process.env.WT_TEST_BASH, 'C:/Program Files/Git/usr/bin/bash.exe', '/bin/bash', '/usr/bin/bash'].find((b) => b && fs.existsSync(b));
const uuid = () => crypto.randomUUID();
const hex = (n) => crypto.randomBytes(n).toString('hex');

// ---------------------------------------------------------------- the stub claude (a node script: WT_BRIDGE_CLAUDE runs a .js under node)

const STUB_CLAUDE = `
const fs = require('fs'); const path = require('path');
const dir = process.env.STUB_DIR; const argv = process.argv.slice(2); const env = {};
for (const k of ['CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'WT_MCP_CONFIG', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_API_KEY']) if (process.env[k] !== undefined) env[k] = process.env[k];
const home = process.env.CLAUDE_CONFIG_DIR; const lastFile = path.join(path.dirname(home), 'last-session');
const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
fs.appendFileSync(path.join(dir, 'claude-calls.jsonl'), JSON.stringify({ argv, env, cwd: process.cwd(), pid: process.pid, lastSession: read(lastFile) }) + '\\n');
const i = Math.max(argv.indexOf('--session-id'), argv.indexOf('--resume'));
if (i >= 0) { const d = path.join(home, 'projects', 'p'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, argv[i + 1] + '.jsonl'), '{}\\n'); }
(async () => {
  for (const s of JSON.parse(process.env.STUB_STEPS || '[]')) {
    if (s.wait) await new Promise((r) => setTimeout(r, s.wait));
    if (s.write) { fs.mkdirSync(path.join(home, 'sessions'), { recursive: true }); fs.writeFileSync(path.join(home, 'sessions', process.pid + '.json'), JSON.stringify({ pid: s.pid || process.pid, sessionId: s.sessionId, procStart: s.procStart })); if (s.age) { const t = new Date(Date.now() - s.age); fs.utimesSync(path.join(home, 'sessions', process.pid + '.json'), t, t); } }
    if (s.observe) fs.appendFileSync(path.join(dir, 'observed.jsonl'), JSON.stringify({ tag: s.observe, lastSession: read(lastFile) }) + '\\n');
  }
  process.exit(Number(process.env.STUB_EXIT || 0));
})();
`;

// ---------------------------------------------------------------- processes

function runProcess(file, args, env, ms = 90000) {
  return new Promise((resolve) => {
    const c = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, ms); // our own child, by the handle we hold
    c.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
const script = (args, env, ms) => runProcess(process.execPath, [SCRIPT, ...args], env, ms);

// ---------------------------------------------------------------- one stub web-terminal server

class Fake {
  constructor(world, name) {
    this.world = world;
    this.name = name;
    this.up = true; // as the OTHER servers' cluster graphs see it
    this.version = '1.190.0 (abc1234)';
    this.rows = [];
    this.calls = [];
    this.ready = true; // true | false | 'blocked': what a session this server creates reports
    this.createStatus = 200;
    this.deleteStatus = 200;
    this.keepOnDelete = false; // DELETE answers ok but the row stays
    this.resurrect = false; // a deleted row comes back when anyone creates a session
    this.scoped = 'ok'; // what /api/scoped-token/self does: ok | 401 | drop | redirect (to `redirectTo`)
    this.refusesPeer = false; // the OTHER servers' cluster graphs show this one as {online, needsAuth, no sessions}: it refused their cluster token
    this.hideOwnRows = false; // this server's own cluster graph leaves out its own rows (a read that missed the new session)
    this.redirectTo = null;
    this.scopedTokens = new Map();
    this.execStatus = 200;
    this.onExec = null; // `async ({command, run, req, res}) => answer | null` (null: the hook dealt with the response itself)
    this.execResults = []; // what the commands this stub ran printed
    this.selfAs = null; // overrides on what /self answers about a token it knows
    this.hold = null; // a restart hold (#359): `{reason, startedAt}`; a server under it refuses a new session
    this.holdStatus = 200; // what /api/maintenance/status answers with
    this.downAfterCreateRefused = false; // the other servers stop seeing this one once it refused a create
    this.keeperInstall = { exit: 0, lines: ['started it: the keeper is running'] }; // what the stub answers for `keeper-install`: never run for real
    this.screen = '';
    this.inject = null; // a row added to ANOTHER fake right after this one creates a session
    this.markerAtDelete = [];
    this.fullToken = `full-${name}-${hex(8)}`;
    this.peerToken = `peer-${name}-${hex(8)}`;
  }

  get url() { return `http://127.0.0.1:${this.port}`; }
  posts() { return this.calls.filter((c) => c.method === 'POST' && c.path === '/api/sessions'); }
  deletes() { return this.calls.filter((c) => c.method === 'DELETE'); }

  add({ ready = true, age = 0, gone = false, blocked = null, title = 'Duet bridge', createdAt } = {}) {
    const row = {
      id: uuid(), name: title, cwd: this.bridgeHome, status: 'idle', agent: 'claude', service: 'duet-bridge', agentReady: ready,
      blockedPrompt: blocked ? { id: blocked, options: [], at: Date.now() } : null, spawn: { createdAt: createdAt || Date.now() - age },
    };
    if (gone) row.agentGone = true;
    this.rows.push(row);
    return row;
  }

  graph() {
    const sessions = [];
    for (const f of this.world.fakes) if ((f === this || f.up) && !(f !== this && f.refusesPeer) && !(f === this && this.hideOwnRows)) for (const r of f.rows) sessions.push({ ...r, server: f.name, serverUrl: f === this ? null : f.url });
    const servers = this.world.fakes.map((f) => ({ name: f.name, url: f === this ? null : f.url, online: f === this || f.up, needsAuth: f !== this && f.refusesPeer, version: f.version, sessionsRead: f === this ? true : (f.up ? null : false) }));
    return { sessions, servers };
  }

  listen() {
    this.server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => this.handle(req, res, Buffer.concat(chunks).toString('utf8')).catch((e) => { try { res.writeHead(500); res.end(String(e && e.message)); } catch { /* closed */ } }));
    });
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; resolve(undefined); }));
  }

  close() { return new Promise((resolve) => { this.server.closeAllConnections(); this.server.close(() => resolve(undefined)); }); }

  async handle(req, res, raw) {
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* not JSON: body stays null */ }
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
    this.calls.push({ method: req.method, path: p, query: u.search, body, auth });
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/api/scoped-token/self') {
      if (!auth.startsWith('wts_')) return send(404, { error: 'Not a scoped token' });
      if (this.scoped === 'drop') return req.socket.destroy();
      if (this.scoped === 'redirect') { res.writeHead(302, { Location: `${this.redirectTo}/api/scoped-token/self` }); return res.end(); }
      const e = rt.verify(rt.createStore(this.storeFile).load(), auth); // the store this server reads, as the real auth gate does
      if (this.scoped === '401' || !e) return send(401, { error: 'invalid token' });
      return send(200, { id: e.id, label: e.label, grants: e.grants, expires: e.expires, ...this.selfAs });
    }
    if (!auth || auth.startsWith('wts_')) return send(403, { error: 'a bridge token never creates or lists sessions' }); // D17: only the host's own credential does
    let m;
    if (req.method === 'GET' && p === '/api/cluster/sessions') return send(200, this.graph());
    if (req.method === 'GET' && p === '/api/maintenance/status') return this.holdStatus === 200 ? send(200, { hold: this.hold, safeToRestart: this.hold ? true : null, sessions: [] }) : send(this.holdStatus, { error: 'worker did not answer' });
    if (req.method === 'GET' && p === '/api/sessions') return send(200, this.rows.map((r) => ({ id: r.id, name: r.name, status: r.status, agentReady: r.agentReady, blockedPrompt: r.blockedPrompt, ...(r.agentGone ? { agentGone: true } : {}) })));
    if (req.method === 'POST' && p === '/api/sessions') {
      if (this.hold) return send(503, { error: 'Restart hold on this machine' });
      if (this.createStatus !== 200) { if (this.downAfterCreateRefused) this.up = false; return send(this.createStatus, { error: 'cannot create' }); }
      const row = {
        id: uuid(), name: body.name, cwd: body.cwd, status: 'idle', agent: body.agent, service: body.service, agentReady: this.ready === true,
        blockedPrompt: this.ready === 'blocked' ? { id: 'folder-trust', options: [], at: Date.now() } : null, spawn: { createdAt: Date.now() },
      };
      this.rows.push(row);
      for (const z of this.world.zombies.splice(0)) z.fake.rows.push(z.row);
      if (this.inject) { const { into, extra } = this.inject; this.inject = null; into.add(extra); }
      return send(200, { id: row.id, agent: row.agent, agentReady: row.agentReady, service: row.service });
    }
    if ((m = /^\/api\/sessions\/([^/]+)\/brief$/.exec(p)) && req.method === 'PATCH') return send(200, { ok: true });
    if ((m = /^\/api\/sessions\/([^/]+)$/.exec(p)) && req.method === 'DELETE') {
      if (this.deleteStatus !== 200) return send(this.deleteStatus, { error: 'cannot delete' });
      const i = this.rows.findIndex((r) => r.id === m[1]);
      if (i < 0) return send(404, { error: 'no such session' });
      this.markerAtDelete.push(fs.existsSync(path.join(this.bridgeHome, 'stopped')));
      if (!this.keepOnDelete) { const [gone] = this.rows.splice(i, 1); if (this.resurrect) this.world.zombies.push({ fake: this, row: gone }); }
      return send(200, { ok: true });
    }
    if ((m = /^\/api\/sessions\/([^/]+)\/scrollback$/.exec(p)) && req.method === 'GET') return send(200, { total: this.screen.length, data: this.screen });
    if (req.method === 'POST' && p === '/api/exec') {
      if (this.execStatus !== 200) return send(this.execStatus, { error: 'remote exec is off' });
      if (/duet-bridge\.js' keeper-install /.test(body.command)) return send(200, { stdout: `${JSON.stringify({ verb: 'keeper-install', ...this.keeperInstall, data: {} })}\n`, stderr: '', exitCode: this.keeperInstall.exit });
      const run = async () => {
        const r = await runProcess(BASH, ['-c', body.command], this.env);
        const answer = { stdout: r.stdout, stderr: r.stderr, exitCode: r.code };
        this.execResults.push(answer);
        return answer;
      };
      const answer = this.onExec ? await this.onExec({ command: body.command, run, req, res }) : await run();
      return answer === null ? undefined : send(200, answer);
    }
    return send(404, { error: 'not found' });
  }
}

// ---------------------------------------------------------------- the world: stub servers + one installed bridge folder per host

/** @type {string} */ let TMP;
const HOMES = {};
const worlds = [];

// A test that makes a folder readable by others restores it afterwards: the bridge folders are shared by every world.
const LOOSE = new Set();
function loosen(dir) {
  LOOSE.add(dir);
  if (WIN) spawnSync(ICACLS, [dir, '/grant', '*S-1-5-32-545:(OI)(CI)R'], { encoding: 'utf8' });
  else fs.chmodSync(dir, 0o755);
}
function tighten() {
  for (const d of LOOSE) { if (WIN) spawnSync(ICACLS, [d, '/remove:g', '*S-1-5-32-545'], { encoding: 'utf8' }); else fs.chmodSync(d, 0o700); }
  LOOSE.clear();
}
const rmChildren = (dir) => { for (const e of fs.existsSync(dir) ? fs.readdirSync(dir) : []) fs.rmSync(path.join(dir, e), { recursive: true, force: true }); };
const wtsToken = () => `wts_${crypto.randomBytes(32).toString('base64url')}`; // the real shape: wts_ + 43 base64url characters (lib/wt-grants.js)

const readStore = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
/** Register [token] in [fake]'s own store, to expire [ms] from now. */
function seed(fake, token, ms = 60 * DAY, label = D.TOKEN_LABEL) {
  const store = readStore(fake.storeFile);
  rt.register(store, rt.hashOf(token), label, ['bridge']);
  store[rt.hashOf(token)].expires = Date.now() + ms;
  fs.writeFileSync(fake.storeFile, JSON.stringify(store));
  fake.scopedTokens.set(token, Date.now() + ms);
}

/** The environment of a run with no stub server: temp stores only, and a port nothing listens on. */
const isolated = () => ({
  ...process.env,
  WT_API_TOKENS_FILE: path.join(TMP, 'none.api-tokens.json'), WT_CLUSTER_TOKENS_FILE: path.join(TMP, 'none.cluster-tokens.json'),
  WT_SCOPED_TOKENS_FILE: path.join(TMP, 'none.scoped-tokens.json'), WT_SESSION_PORT: '9',
});

function writeLogin(home, { expiresIn = 25 * DAY } = {}) {
  const ch = path.join(home, 'claude-home');
  fs.writeFileSync(path.join(ch, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', subscriptionType: 'max', refreshTokenExpiresAt: Date.now() + expiresIn } }));
  fs.writeFileSync(path.join(ch, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner@example.test', organizationName: 'Fixture Org' }, projects: { [home.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }));
}

/** [names]: the servers of one cluster (the first is the host the commands run on). [opts.entry]: entry-server names (default: the first). */
async function makeWorld(names = ['Home'], opts = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'w-'));
  const w = { dir, fakes: [], zombies: [], secrets: [], freeze: path.join(dir, 'usage-freeze.json') };
  worlds.push(w);
  for (const n of names) { const f = new Fake(w, n); await f.listen(); f.storeFile = path.join(dir, `${n}.scoped-tokens.json`); w.fakes.push(f); }
  w.fake = (n) => w.fakes.find((f) => f.name === n);
  w.writeConfig = (f, obj) => fs.writeFileSync(path.join(f.bridgeHome, 'bridge.json'), JSON.stringify(obj, null, 2));
  w.home = w.fakes[0];
  w.xps = w.fakes[1];
  const entry = (opts.entry || [names[0]]).map((n) => w.fake(n));
  for (const f of w.fakes) {
    f.bridgeHome = HOMES[f.name];
    f.stubDir = path.join(dir, `stub-${f.name}`);
    fs.mkdirSync(f.stubDir);
    for (const d of ['tokens', 'claude-home']) rmChildren(path.join(f.bridgeHome, d)); // the folders stay: they carry the ACL install gave them
    for (const x of ['stopped', 'lock', 'last-session', 'seen.json', 'bridge.json', 'keeper.json', ...D.FILE_NAMES]) fs.rmSync(path.join(f.bridgeHome, x), { force: true });
    const api = path.join(dir, `${f.name}.api-tokens.json`);
    fs.writeFileSync(api, JSON.stringify({ [f.fullToken]: { label: 'test', expires: new Date(Date.now() + 30 * DAY).toISOString() } }));
    const peers = {};
    for (const o of w.fakes) if (o !== f) peers[o.url] = { name: o.name, token: o.peerToken };
    const cluster = path.join(dir, `${f.name}.cluster-tokens.json`);
    fs.writeFileSync(cluster, JSON.stringify(peers));
    w.secrets.push(f.fullToken, f.peerToken);
    f.env = {
      ...process.env, WT_BRIDGE_HOME: f.bridgeHome, WT_API_TOKENS_FILE: api, WT_CLUSTER_TOKENS_FILE: cluster, WT_SESSION_PORT: String(f.port),
      WT_SCOPED_TOKENS_FILE: f.storeFile, WT_USAGE_FREEZE_FILE: w.freeze, WT_BRIDGE_CLAUDE: path.join(TMP, 'stub-claude.js'), STUB_DIR: f.stubDir, WT_BRIDGE_POLL_MS: '50', WT_BRIDGE_READY_MS: '1500', WT_BRIDGE_ADMIN_MEMBERS: '', WT_KEEPER_TASK_NAME: 'no such task!',
    };
    delete f.env.WT_MCP_CONFIG;
    for (const e of entry) {
      const tok = wtsToken();
      seed(e, tok);
      fs.writeFileSync(path.join(f.bridgeHome, 'tokens', `${e.name}.token`), `${tok}\n`);
      w.secrets.push(tok);
    }
    w.writeConfig(f, { servers: entry.map((e) => ({ name: e.name, url: e.url })), ...(opts.config || {}), ...(opts.authority ? { authority: w.fake(opts.authority).url } : {}) });
    writeLogin(f.bridgeHome);
  }
  /** Run the script on [on] (default: the first host). JSON mode unless [raw]. A token in anything it printed fails the test. */
  w.cli = async (args, { on = w.home, env = {}, raw = false } = {}) => {
    const r = await script(raw ? args : [...args, '--json'], { ...on.env, ...env });
    w.guard(r);
    if (raw) return { ...r, lines: [], text: `${r.stdout}${r.stderr}`, data: {} };
    let j;
    try { j = JSON.parse(r.stdout.trim()); } catch { throw new Error(`not one JSON object (exit ${r.code}): ${r.stdout.slice(0, 300)} ${r.stderr.slice(0, 300)}`); }
    expect(j.exit).toBe(r.code);
    return { code: r.code, stdout: r.stdout, stderr: r.stderr, lines: j.lines, text: j.lines.join('\n'), data: j.data };
  };
  w.guard = (r) => {
    const all = `${r.stdout}\n${r.stderr}`;
    expect(/wts_(?!\*\*\*)[A-Za-z0-9]/.test(all), 'a bridge token was printed').toBe(false);
    for (const s of w.secrets) expect(all.includes(s), 'a token or credential was printed').toBe(false);
  };
  w.run = async (steps, { on = w.home, env = {} } = {}) => {
    const r = await script(['run'], { ...on.env, STUB_STEPS: JSON.stringify(steps || []), ...env });
    w.guard(r);
    return r;
  };
  w.claudeCalls = (f = w.home) => { try { return fs.readFileSync(path.join(f.stubDir, 'claude-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  w.lay = (f = w.home) => D.layout(f.bridgeHome);
  w.freezeOn = () => fs.writeFileSync(w.freeze, JSON.stringify({ since: new Date().toISOString(), reason: 'test freeze', by: 'test' }));
  return w;
}

test.beforeAll(async () => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-bridge-cli-'));
  fs.writeFileSync(path.join(TMP, 'stub-claude.js'), STUB_CLAUDE);
  // A folder with a space in its path, made by the script's own install: every later verb then passes the REAL ACL check.
  for (const [name, dir] of [['Home', 'host a'], ['Xps', 'host b'], ['Third', 'host c']]) {
    HOMES[name] = path.join(TMP, dir, 'bridge home');
    const r = await script(['install', '--server', 'Seed=http://127.0.0.1:9'], { ...isolated(), WT_BRIDGE_HOME: HOMES[name] });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }
});
test.afterEach(async () => { tighten(); for (const w of worlds.splice(0)) for (const f of w.fakes) await f.close(); });
test.afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });
test.setTimeout(120000);

const refused = (r, re) => { expect(r.code, r.text).toBe(1); expect(r.text).toMatch(re); };

// ---------------------------------------------------------------- install (37, 40)

test.describe('install', () => {
  const bare = (home, extra = {}) => ({ ...isolated(), WT_BRIDGE_HOME: home, ...extra });

  test('37: with no server running here, install prints one token command per entry server that lacks a token and writes no token', async () => {
    const home = path.join(TMP, 'inst-37');
    const out = await script(['install', '--server', 'Alpha=http://127.0.0.1:9', '--server', 'Beta=http://127.0.0.1:10', '--json'], bare(home));
    const j = JSON.parse(out.stdout);
    expect(j.exit).toBe(0);
    expect(j.data.tokenCommands.map((c) => c.server)).toEqual(['Alpha', 'Beta']);
    for (const c of j.data.tokenCommands) {
      // no server is known to be this machine: minted there into a temporary file (#846: the path on THIS host means nothing there)
      expect(c.command).toMatch(/^node scripts\/wt-scoped-token\.js create --label client:duet-bridge --grant bridge --days 90 --out "\$HOME\/duet-bridge-(Alpha|Beta)\.token"$/);
      expect(c.command).not.toMatch(/wts_/);
    }
    expect(fs.readdirSync(path.join(home, 'tokens'))).toEqual([]);
    fs.writeFileSync(path.join(home, 'tokens', 'Alpha.token'), `${wtsToken()}\n`);
    const again = JSON.parse((await script(['install', '--json'], bare(home))).stdout);
    expect(again.data.tokenCommands.map((c) => c.server)).toEqual(['Beta']); // only the missing one; bridge.json is left as it is
    expect(JSON.parse(fs.readFileSync(path.join(home, 'bridge.json'), 'utf8')).servers.map((s) => s.name)).toEqual(['Alpha', 'Beta']);
  });

  test('40: install writes nothing into ~/.claude, and a bridge folder inside it is refused', async () => {
    const user = path.join(TMP, 'user-40');
    fs.mkdirSync(user);
    const env = { USERPROFILE: user, HOME: user };
    const ok = await script(['install', '--server', 'Alpha=http://127.0.0.1:9', '--json'], bare(path.join(TMP, 'inst-40'), env));
    expect(JSON.parse(ok.stdout).exit).toBe(0);
    expect(fs.readdirSync(user)).toEqual([]); // no .claude, no .claude.json: the host's account switch has nothing of the bridge's to touch
    const inside = path.join(user, '.claude', 'wt-bridge');
    const bad = await script(['install', '--json'], bare(inside, env));
    const j = JSON.parse(bad.stdout);
    expect(j.exit).toBe(1);
    expect(j.lines.join(' ')).toMatch(/own ~\/\.claude/);
    expect(fs.existsSync(path.join(user, '.claude'))).toBe(false);
  });

  test('35: install leaves an owner-only folder: no inherited entry, no Users or Everyone, re-read with icacls', async () => {
    test.skip(!WIN, 'icacls is Windows-only; the POSIX branch is the mode check below');
    const home = path.join(TMP, 'inst-35');
    expect(JSON.parse((await script(['install', '--server', 'Alpha=http://127.0.0.1:9', '--json'], bare(home))).stdout).exit).toBe(0);
    for (const d of [home, path.join(home, 'tokens'), path.join(home, 'claude-home')]) {
      const acl = spawnSync(ICACLS, [d], { encoding: 'utf8' }).stdout;
      expect(acl, d).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users|CodexSandboxUsers/);
      expect(acl, d).not.toMatch(/\(I\)/); // inheritance is off: a parent's grants never arrive
    }
  });

  test('35: on POSIX install sets mode 0700 and status/start notice a looser one', async () => {
    test.skip(WIN, 'the Windows branch is the icacls case above');
    const home = path.join(TMP, 'inst-35p');
    expect(JSON.parse((await script(['install', '--server', 'Alpha=http://127.0.0.1:9', '--json'], bare(home))).stdout).exit).toBe(0);
    expect(fs.statSync(path.join(home, 'tokens')).mode & 0o077).toBe(0);
  });
});

// ---------------------------------------------------------------- start (19-25, 21)

test.describe('start', () => {
  test('21: the POST body, the opt-out, the credential used, and the lock released', async () => {
    const w = await makeWorld(['Home'], { config: { title: 'שלום גשר' } });
    const r = await w.cli(['start']);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/the bridge is running on Home/);
    const [post] = w.home.posts();
    expect(post.body).toEqual({ name: 'שלום גשר', cwd: w.home.bridgeHome, autoCommand: D.launchCommand(ROOT), agent: 'claude', probe: false, service: 'duet-bridge' }); // no parentId; the Hebrew title byte-identical
    expect('parentId' in post.body).toBe(false);
    const brief = w.home.calls.find((c) => c.method === 'PATCH');
    expect(brief.path).toBe(`/api/sessions/${w.home.rows[0].id}/brief`);
    expect(brief.body).toEqual({ optOut: true });
    for (const c of w.home.calls) expect(c.auth, `${c.method} ${c.path}`).toBe(w.home.fullToken); // D17: the host's own credential, never a bridge token
    expect(fs.existsSync(w.lay().lock)).toBe(false);
    expect(/[^\x00-\x7f]/.test(r.stdout)).toBe(false); // --json output is ASCII (escaped)
  });

  test('19: start refuses while ANY reachable server lists a live bridge, and creates nothing', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    const other = w.xps.add({});
    const r = await w.cli(['start']);
    refused(r, /Xps already runs a bridge session \(/);
    expect(r.text).toContain(other.id.slice(0, 8));
    expect(w.home.posts()).toHaveLength(0);
    expect(w.xps.posts()).toHaveLength(0);
    expect(fs.existsSync(w.lay().lock)).toBe(false);
  });

  test('S2: a peer that refused our cluster token (online, needsAuth, no rows) is DOWN: start refuses and creates nothing, is never recorded as "no bridge", and the override names it', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.xps.refusesPeer = true;
    w.xps.add({}); // a bridge Home's graph cannot show
    refused(await w.cli(['start']), /Xps does not answer and nothing is known about it/);
    expect(w.home.posts()).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(w.lay().seen, 'utf8')).Xps).toBeUndefined();
    const over = await w.cli(['start', '--ignore-down', 'Xps']);
    expect(over.code, over.text).toBe(0);
    expect(over.text).toMatch(/warning: Xps does not answer: ignored by your request/);
  });

  test('N2: when this host\'s own new row is missing from the cluster list, the duplicate check says it did not run', async () => {
    const w = await makeWorld(['Home']);
    w.home.hideOwnRows = true;
    const r = await w.cli(['start']);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/warning: this bridge \([0-9a-f]{8}\) was not in the cluster list when the duplicate check ran, so the check did not run/);
    expect(w.home.posts()).toHaveLength(1);
  });

  test('N4: a token file holds the real token shape (wts_ + 43): a shorter run with the right prefix is refused', async () => {
    const w = await makeWorld(['Home']);
    fs.writeFileSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'), `wts_${'a'.repeat(30)}\n`);
    refused(await w.cli(['start']), /the token file for Home does not hold a bridge token/);
    expect(w.home.posts()).toHaveLength(0);
  });

  test('23: a listed bridge whose claude has ended still blocks, and names the stop command', async () => {
    const w = await makeWorld(['Home']);
    w.home.add({ gone: true });
    const r = await w.cli(['start']);
    refused(r, /whose claude has ended: run "duet-bridge\.js stop --host Home" first/);
    expect(w.home.posts()).toHaveLength(0);
  });

  test.describe('20: every precondition refuses with its own message, before anything is created', () => {
    /** @param {string} name @param {RegExp} re @param {(w: any) => any} [arrange] */
    const cause = (name, re, arrange) => test(name, async () => {
      const w = await makeWorld(['Home', 'Xps']);
      await arrange(w);
      const r = await w.cli(['start']);
      refused(r, re);
      expect(w.home.posts()).toHaveLength(0);
      expect(w.home.deletes()).toHaveLength(0);
    });
    cause('claude missing (WT_BRIDGE_CLAUDE names no file)', /WT_BRIDGE_CLAUDE does not name an existing file/, (w) => { w.home.env.WT_BRIDGE_CLAUDE = path.join(w.dir, 'nope.js'); });
    cause('claude not on PATH', /claude was not found on PATH/, (w) => {
      const user = path.join(w.dir, 'nouser');
      fs.mkdirSync(user);
      delete w.home.env.WT_BRIDGE_CLAUDE;
      for (const k of Object.keys(w.home.env)) if (k.toLowerCase() === 'path') delete w.home.env[k];
      Object.assign(w.home.env, { USERPROFILE: user, HOME: user, PATH: WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/nonexistent' });
    });
    cause('a token file is missing', /the token for Home is missing/, (w) => { fs.rmSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token')); });
    cause('a token file holds something that is not a bridge token', /the token file for Home does not hold a bridge token/, (w) => { fs.writeFileSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'), 'hello\n'); });
    cause('claude-home holds no login', /claude-home holds no login/, (w) => { fs.rmSync(path.join(w.home.bridgeHome, 'claude-home', '.credentials.json')); });
    cause('the bridge login has expired', /the bridge login has expired/, (w) => { writeLogin(w.home.bridgeHome, { expiresIn: -DAY }); });
    cause('a usage freeze is on', /usage freeze on this machine \(test freeze\)/, (w) => { w.freezeOn(); });
    cause('the host\'s own server is older than 1.187.0', /Home runs 1\.186\.0: the host's server needs 1\.187\.0 or later/, (w) => { w.home.version = '1.186.0 (abc)'; });
    cause('bridge.json holds an unknown key', /unknown key "x"/, (w) => { w.writeConfig(w.home, { servers: [{ name: 'Home', url: w.home.url }], x: 1 }); });
    cause('the bridge folder is missing', /the bridge folder does not exist on this host: run "duet-bridge\.js install"/, (w) => { w.home.env.WT_BRIDGE_HOME = path.join(w.dir, 'never-installed'); });
    cause('the tokens folder is readable by others (ACL)', /the tokens folder is not owner-only/, (w) => {
      loosen(path.join(w.home.bridgeHome, 'tokens'));
    });

    test('a refusal lists EVERY problem at once, and an older peer is only a warning', async () => {
      const w = await makeWorld(['Home', 'Xps']);
      fs.rmSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'));
      w.freezeOn();
      const r = await w.cli(['start']);
      refused(r, /2 problems/);
      expect(r.text).toMatch(/token for Home is missing/);
      expect(r.text).toMatch(/usage freeze/);
      const ok = await makeWorld(['Home', 'Xps']);
      ok.xps.version = '1.185.0 (abc)';
      const s = await ok.cli(['start']);
      expect(s.code, s.text).toBe(0);
      expect(s.text).toMatch(/warning: Xps runs 1\.185\.0: it cannot report a bridge session/);
    });
  });

  test('22: a server that does not answer (D10): refuse when its last reading showed a bridge or nothing is known, warn when it showed none, override by name', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.xps.up = false;
    const unknown = await w.cli(['start']);
    refused(unknown, /Xps does not answer and nothing is known about it/);
    expect(w.home.posts()).toHaveLength(0);
    fs.writeFileSync(w.lay().seen, JSON.stringify({ Xps: { at: Date.now(), bridges: 1 } }));
    refused(await w.cli(['start']), /Xps does not answer and its last reading showed a bridge/);
    refused(await w.cli(['start', '--ignore-down', 'Other']), /Xps does not answer/); // overrides only the name it is given
    expect(w.home.posts()).toHaveLength(0);
    const over = await w.cli(['start', '--ignore-down', 'Xps']);
    expect(over.code, over.text).toBe(0);
    expect(over.text).toMatch(/warning: Xps does not answer: ignored by your request/);
    expect(w.home.posts()).toHaveLength(1);
    // a server whose last reading showed NO bridge is a warning: an earlier start remembers what it saw while Xps answered
    const w2 = await makeWorld(['Home', 'Xps']);
    expect((await w2.cli(['start'])).code).toBe(0);
    expect(JSON.parse(fs.readFileSync(w2.lay().seen, 'utf8')).Xps.bridges).toBe(0);
    expect((await w2.cli(['stop'])).code).toBe(0);
    w2.xps.up = false;
    const warn = await w2.cli(['start']);
    expect(warn.code, warn.text).toBe(0);
    expect(warn.text).toMatch(/warning: Xps does not answer; its last reading showed no bridge/);
  });

  test('24: two starts at once: a live lock refuses, a dead pid or an old lock is taken over', async () => {
    const w = await makeWorld(['Home']);
    const lock = w.lay().lock;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    refused(await w.cli(['start']), /another start or install is running on this host/);
    expect(w.home.posts()).toHaveLength(0);
    expect(fs.existsSync(lock)).toBe(true); // the live holder's lock is not touched
    const gone = spawnSync(process.execPath, ['-e', '0']);
    fs.writeFileSync(lock, JSON.stringify({ pid: gone.pid, at: Date.now() }));
    expect((await w.cli(['start'])).code).toBe(0);
    expect(fs.existsSync(lock)).toBe(false);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 11 * 60 * 1000 })); // older than the lock's age limit
    w.home.rows.length = 0;
    expect((await w.cli(['start'])).code).toBe(0);
  });

  test('25: two starts on two hosts (D14): the LATER bridge removes itself, the earlier does nothing', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.inject = { into: w.xps, extra: { createdAt: Date.now() - 60000 } }; // an earlier bridge appears on Xps after our POST
    const later = await w.cli(['start']);
    expect(later.code, later.text).toBe(1);
    expect(later.text).toMatch(/is the earlier one: this new session [0-9a-f]{8} was removed/);
    expect(w.home.deletes()).toHaveLength(1);
    expect(w.home.rows).toHaveLength(0);
    expect(w.xps.rows).toHaveLength(1);
    const w2 = await makeWorld(['Home', 'Xps']);
    w2.home.inject = { into: w2.xps, extra: { createdAt: Date.now() + 60000 } }; // a LATER one: this one stays, the other side removes itself
    const earlier = await w2.cli(['start']);
    expect(earlier.code, earlier.text).toBe(0);
    expect(w2.home.deletes()).toHaveLength(0);
    expect(w2.home.rows).toHaveLength(1);
  });

  test('20: a start that is not ready says so and leaves the session; a blocked start screen is reported and never answered', async () => {
    const w = await makeWorld(['Home']);
    w.home.ready = false;
    w.home.screen = 'Welcome\nChoose the text style\n';
    const slow = await w.cli(['start']);
    expect(slow.code).toBe(1);
    expect(slow.text).toMatch(/not ready after \d+ s: the session [0-9a-f]{8} stays/);
    expect(slow.text).toMatch(/screen: Welcome \| Choose the text style/);
    expect(w.home.rows).toHaveLength(1);
    expect(w.home.deletes()).toHaveLength(0);
    const w2 = await makeWorld(['Home']);
    w2.home.ready = 'blocked';
    const stuck = await w2.cli(['start']);
    expect(stuck.code).toBe(1);
    expect(stuck.text).toMatch(/stuck: the start screen "folder-trust" is waiting for the owner; this tool never answers it/);
    expect(w2.home.calls.filter((c) => /input|answer|keys/.test(c.path))).toHaveLength(0); // no key is ever typed
  });

  test('29: --host / --to: an unknown cluster name and a name outside a "hosts" list are refused; a known peer starts through its exec', async () => {
    test.skip(!BASH, 'a remote verb runs through bash');
    const w = await makeWorld(['Home', 'Xps']);
    refused(await w.cli(['start', '--host', 'Nope']), /"Nope" is not a server of this cluster \(Home, Xps\)/);
    w.writeConfig(w.home, { servers: [{ name: 'Home', url: w.home.url }], hosts: ['Home'] });
    refused(await w.cli(['start', '--host', 'Xps']), /Xps is not in bridge\.json "hosts" \(Home\)/);
    w.writeConfig(w.home, { servers: [{ name: 'Home', url: w.home.url }], hosts: 'any' });
    const r = await w.cli(['start', '--host', 'Xps']);
    expect(r.code, r.text).toBe(0);
    expect(w.xps.rows).toHaveLength(1);
    expect(w.home.rows).toHaveLength(0);
    const exec = w.xps.calls.find((c) => c.path === '/api/exec');
    expect(exec.auth).toBe(w.xps.peerToken); // the peer's own token from cluster-tokens.json
    expect(exec.body.command).toMatch(/^node '.*\/scripts\/duet-bridge\.js' start .*'--ready-ms' '75000'.* --json$/);
    expect(exec.body.timeout).toBe(115000);
    w.xps.execStatus = 403;
    w.xps.rows.length = 0;
    refused(await w.cli(['start', '--host', 'Xps']), /Xps did not run the command .*remote exec must be on there/);
  });
});

// ---------------------------------------------------------------- stop, the marker and the wrapper (30, 18, 38)

test.describe('stop and the stop marker', () => {
  test('30: stop writes the marker BEFORE the delete, proves the stop by the list, and the wrapper then refuses to launch claude', async () => {
    const w = await makeWorld(['Home']);
    w.home.add({});
    const r = await w.cli(['stop']);
    expect(r.code, r.text).toBe(0);
    expect(w.home.markerAtDelete).toEqual([true]);
    expect(w.home.rows).toHaveLength(0);
    const marker = JSON.parse(fs.readFileSync(w.lay().stopped, 'utf8'));
    expect(marker.by).toBe('duet-bridge stop');
    const run = await w.run([]);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/stopped on purpose.*not starting claude/);
    expect(w.claudeCalls()).toHaveLength(0); // the stub claude was never invoked
    const st = await w.cli(['status']);
    expect(st.text).toMatch(/stopped on purpose.* it stays down until "duet-bridge\.js start"/);
    expect((await w.cli(['start'])).code).toBe(0);
    expect(fs.existsSync(w.lay().stopped)).toBe(false); // cleared ONLY by start
  });

  test('30: a delete the server answered but did not do is a failed stop, not a silent one; with no bridge the marker is still set', async () => {
    const w = await makeWorld(['Home']);
    w.home.add({});
    w.home.keepOnDelete = true;
    const r = await w.cli(['stop']);
    refused(r, /the server said it was removed, but the session is still listed/);
    const w2 = await makeWorld(['Home']);
    const none = await w2.cli(['stop']);
    expect(none.code).toBe(0);
    expect(none.text).toMatch(/no bridge session on Home; the stop marker is set/);
    expect(fs.existsSync(w2.lay().stopped)).toBe(true);
  });

  test('stop --host Xps runs through the peer and relays what it said', async () => {
    test.skip(!BASH, 'a remote verb runs through bash');
    const w = await makeWorld(['Home', 'Xps']);
    w.xps.add({});
    const r = await w.cli(['stop', '--host', 'Xps']);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/stopped the bridge session [0-9a-f]{8} on Xps/);
    expect(w.xps.rows).toHaveLength(0);
    expect(fs.existsSync(w.lay(w.xps).stopped)).toBe(true); // the marker is written ON the host that was stopped
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
  });
});

test.describe('run: the session wrapper', () => {
  const calls = (w) => w.claudeCalls();

  test('3, 13, 14: claude gets the argv array, the Hebrew title byte-identical, its own config dir, no other identity, and never --continue', async () => {
    const w = await makeWorld(['Home'], { config: { title: 'גשר Duet', model: 'opus' } });
    const r = await w.run([], { env: { ANTHROPIC_API_KEY: 'sk-fixture-key', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' } });
    expect(r.code, r.stderr).toBe(0);
    const [c] = calls(w);
    const i = c.argv.indexOf('--name');
    expect(c.argv[i + 1]).toBe('גשר Duet');
    expect(c.argv[c.argv.indexOf('--model') + 1]).toBe('opus');
    for (const a of ['--remote-control', '--no-chrome', '--strict-mcp-config']) expect(c.argv).toContain(a);
    expect(c.argv).not.toContain('--continue');
    expect(c.argv).not.toContain('-c');
    expect(c.argv).toContain('--session-id');
    expect(c.env.CLAUDE_CONFIG_DIR).toBe(path.join(w.home.bridgeHome, 'claude-home'));
    expect(c.env.DISABLE_AUTOUPDATER).toBe('1');
    expect(c.env.WT_MCP_CONFIG).toBe(w.lay().wtMcp);
    expect(c.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(c.env.CLAUDECODE).toBeUndefined();
    expect(c.cwd.toLowerCase()).toBe(w.home.bridgeHome.toLowerCase());
    // the derived files exist, hold token FILE paths only, and the settings carry hooks and no statusLine
    const settings = JSON.parse(fs.readFileSync(w.lay().settings, 'utf8'));
    expect(settings.hooks).toBeTruthy();
    expect('statusLine' in settings).toBe(false);
    const wt = fs.readFileSync(w.lay().wtMcp, 'utf8');
    expect(wt).toContain('Home.token');
    expect(wt).not.toMatch(/wts_/);
  });

  test('18: last-session is written before the spawn and follows the claude registry: its own pid and start time only', async () => {
    const w = await makeWorld(['Home']);
    const [S1, S2, S3, S4] = [uuid(), uuid(), uuid(), uuid()];
    const r = await w.run([
      { observe: 'start' },
      { write: true, sessionId: S1, procStart: 'T1' }, { wait: 400 }, { observe: 'after-S1' },
      { write: true, sessionId: S2, procStart: 'T1' }, { wait: 400 }, { observe: 'after-S2' },
      { write: true, sessionId: S3, procStart: 'T2' }, { wait: 400 }, { observe: 'another-start-time' }, // the pid was reused: never ours
      { write: true, pid: 1, sessionId: S4, procStart: 'T1' }, { wait: 400 }, { observe: 'another-pid' },
    ]);
    expect(r.code, r.stderr).toBe(0);
    const [c] = calls(w);
    const fresh = c.argv[c.argv.indexOf('--session-id') + 1];
    expect(c.lastSession).toBe(fresh); // written BEFORE the spawn
    const seen = Object.fromEntries(fs.readFileSync(path.join(w.home.stubDir, 'observed.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((o) => [o.tag, o.lastSession]));
    expect(seen).toEqual({ start: fresh, 'after-S1': S1, 'after-S2': S2, 'another-start-time': S2, 'another-pid': S2 });
    expect(fs.readFileSync(w.lay().lastSession, 'utf8').trim()).toBe(S2);
  });

  test('N1: a registry file for this pid that is OLDER than the spawn is a leftover: never pinned, never recorded', async () => {
    const w = await makeWorld(['Home']);
    const [LEFT, REAL] = [uuid(), uuid()];
    const r = await w.run([
      { write: true, sessionId: LEFT, procStart: 'OLD', age: 60000 }, { wait: 400 }, { observe: 'leftover' },
      { write: true, sessionId: REAL, procStart: 'NEW' }, { wait: 400 }, { observe: 'real' }, // the file claude writes after the spawn is taken
    ]);
    expect(r.code, r.stderr).toBe(0);
    const [c] = calls(w);
    const fresh = c.argv[c.argv.indexOf('--session-id') + 1];
    const seen = Object.fromEntries(fs.readFileSync(path.join(w.home.stubDir, 'observed.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((o) => [o.tag, o.lastSession]));
    expect(seen).toEqual({ leftover: fresh, real: REAL });
  });

  test('38: a restore re-runs the wrapper: --session-id the first time, --resume <the same id> every time after, never --continue', async () => {
    const w = await makeWorld(['Home']);
    expect((await w.run([])).code).toBe(0);
    const id = calls(w)[0].argv[calls(w)[0].argv.indexOf('--session-id') + 1];
    expect((await w.run([])).code).toBe(0);
    expect((await w.run([])).code).toBe(0);
    const [, second, third] = calls(w);
    for (const c of [second, third]) { expect(c.argv[c.argv.indexOf('--resume') + 1]).toBe(id); expect(c.argv).not.toContain('--session-id'); expect(c.argv).not.toContain('--continue'); }
    // a corrupt last-session starts a NEW conversation; it never falls back to --continue
    fs.writeFileSync(w.lay().lastSession, 'garbage\n');
    expect((await w.run([])).code).toBe(0);
    const last = calls(w)[3];
    expect(last.argv).toContain('--session-id');
    expect(last.argv[last.argv.indexOf('--session-id') + 1]).not.toBe(id);
    expect(last.argv).not.toContain('--continue');
  });

  test('the wrapper passes claude\'s exit code on and never loops a dead claude; a refusal starts nothing', async () => {
    const w = await makeWorld(['Home']);
    const r = await w.run([], { env: { STUB_EXIT: '7' } });
    expect(r.code).toBe(7);
    expect(calls(w)).toHaveLength(1);
    fs.rmSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'));
    const no = await w.run([]);
    expect(no.code).toBe(1);
    expect(no.stderr).toMatch(/not starting claude: .*the token for Home is missing/);
    expect(calls(w)).toHaveLength(1);
    w.freezeOn();
    fs.writeFileSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'), `${wtsToken()}\n`);
    expect((await w.run([])).stderr).toMatch(/usage freeze/);
  });
});

// ---------------------------------------------------------------- restart, move (26-28)

test.describe('restart', () => {
  test('restart stops the old session, clears the marker, starts a new one with --resume of the same conversation', async () => {
    const w = await makeWorld(['Home']);
    const old = w.home.add({});
    const id = uuid();
    fs.writeFileSync(w.lay().lastSession, `${id}\n`);
    fs.mkdirSync(path.join(w.home.bridgeHome, 'claude-home', 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(w.home.bridgeHome, 'claude-home', 'projects', 'p', `${id}.jsonl`), '{}\n');
    const r = await w.cli(['restart']);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/restarted with --resume: the bridge's own conversation continues/);
    expect(w.home.calls.filter((c) => c.method === 'DELETE' || (c.method === 'POST' && c.path === '/api/sessions')).map((c) => c.method)).toEqual(['DELETE', 'POST']);
    expect(w.home.rows.map((x) => x.id)).not.toContain(old.id);
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
    expect((await w.run([])).code).toBe(0);
    const [c] = w.claudeCalls();
    expect(c.argv[c.argv.indexOf('--resume') + 1]).toBe(id);
  });

  test('27: every precondition is checked BEFORE the old session is stopped (zero DELETE), and --ignore-down is accepted', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    fs.rmSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'));
    refused(await w.cli(['restart']), /the token for Home is missing/);
    expect(w.home.deletes()).toHaveLength(0);
    fs.writeFileSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'), `${[...w.home.scopedTokens.keys()][0]}\n`);
    w.xps.up = false;
    refused(await w.cli(['restart']), /Xps does not answer and nothing is known about it/);
    expect(w.home.deletes()).toHaveLength(0);
    const ok = await w.cli(['restart', '--ignore-down', 'Xps']);
    expect(ok.code, ok.text).toBe(0);
    expect(w.home.deletes()).toHaveLength(1);
  });

  test('S3: restart proves the stop by the list: a DELETE answered ok while the row stays is a failed stop - nothing is created, the marker is as it was', async () => {
    const w = await makeWorld(['Home']);
    w.home.add({});
    w.home.keepOnDelete = true;
    refused(await w.cli(['restart']), /could not stop the old bridge session [0-9a-f]{8} \(the server said it was removed, but the session is still listed\): nothing new was started/);
    expect(w.home.posts()).toHaveLength(0);
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
  });

  test('a failed stop starts nothing and leaves the marker as it was; a failed create leaves the marker set', async () => {
    const w = await makeWorld(['Home']);
    w.home.add({});
    w.home.deleteStatus = 500;
    refused(await w.cli(['restart']), /could not stop the old bridge session [0-9a-f]{8} .*nothing new was started/);
    expect(w.home.posts()).toHaveLength(0);
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
    w.home.deleteStatus = 200;
    w.home.createStatus = 500;
    refused(await w.cli(['restart']), /the server refused to create the bridge session/);
    expect(fs.existsSync(w.lay().stopped)).toBe(true); // the old one is gone and no new one exists: stay down on purpose
  });
});

test.describe('move', () => {
  test.skip(!BASH, 'a remote verb runs through bash');

  test('28: move checks B first, stops A with the marker, starts B with the marker cleared there, and says it is a NEW Duet thread', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    const old = w.home.add({});
    const r = await w.cli(['move', '--to', 'Xps']);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/moved the bridge from Home to Xps: a NEW Duet thread/);
    expect(w.home.rows).toHaveLength(0);
    expect(w.xps.rows).toHaveLength(1);
    expect(w.home.markerAtDelete).toEqual([true]);
    expect(fs.existsSync(w.lay().stopped)).toBe(true); // A stays down on purpose
    expect(fs.existsSync(w.lay(w.xps).stopped)).toBe(false);
    const order = [...w.xps.calls.filter((c) => c.path === '/api/exec').map((c) => c.body.command.match(/duet-bridge\.js' ([\w-]+)/)[1])];
    expect(order).toEqual(['check', 'start', 'keeper-install']);
    expect(w.xps.calls.find((c) => c.path === '/api/exec' && /start/.test(c.body.command)).body.command).toContain(`'--except' '${old.id}'`);
  });

  test('27, 26: a target that is not ready leaves A untouched (zero DELETE), whatever fails there', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    fs.rmSync(path.join(w.lay(w.xps).tokens, 'Home.token'));
    const r = await w.cli(['move', '--to', 'Xps']);
    refused(r, /Xps is not ready, so Home is left running/);
    expect(r.text).toMatch(/problem: the token for Home is missing/);
    expect(w.home.deletes()).toHaveLength(0);
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
    fs.writeFileSync(path.join(w.lay(w.xps).tokens, 'Home.token'), `${[...w.home.scopedTokens.keys()][0]}\n`);
    w.freezeOn(); // the freeze holds for the whole machine: move refuses too, and a running bridge is not stopped
    refused(await w.cli(['move', '--to', 'Xps']), /usage freeze/);
    expect(w.home.deletes()).toHaveLength(0);
    expect(w.home.rows).toHaveLength(1);
  });

  test('M1: a THIRD server that does not answer, or a B whose own server is too old, is found by B\'s check before A is stopped: zero DELETE on A', async () => {
    const w = await makeWorld(['Home', 'Xps', 'Third']);
    w.home.add({});
    w.fake('Third').up = false;
    const r = await w.cli(['move', '--to', 'Xps']);
    refused(r, /Xps is not ready, so Home is left running/);
    expect(r.text).toMatch(/problem: Third does not answer and nothing is known about it/);
    expect(w.home.deletes()).toHaveLength(0);
    expect(w.xps.posts()).toHaveLength(0);
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
    const ok = await w.cli(['move', '--to', 'Xps', '--ignore-down', 'Third']); // the owner's override reaches B's check AND B's start
    expect(ok.code, ok.text).toBe(0);
    expect(w.home.deletes()).toHaveLength(1);
    const w2 = await makeWorld(['Home', 'Xps']);
    w2.home.add({});
    w2.xps.version = '1.150.0 (abc1234)'; // B's own server does not know service sessions
    const old = await w2.cli(['move', '--to', 'Xps']);
    refused(old, /Xps is not ready, so Home is left running/);
    expect(old.text).toMatch(/problem: .*Xps runs 1\.150\.0: the host's server needs 1\.187\.0/);
    expect(w2.home.deletes()).toHaveLength(0);
  });

  test('S1: move forwards to each verb only the options that verb takes (--ignore-down to check and start, --ready-ms to start, --reason to stop)', async () => {
    const w = await makeWorld(['Home', 'Xps', 'Third']);
    const old = w.xps.add({});
    const r = await w.cli(['move', '--to', 'Third', '--host', 'Xps', '--ignore-down', 'Ghost', '--ready-ms', '3000']);
    expect(r.code, r.text).toBe(0);
    expect(w.xps.rows).toHaveLength(0);
    expect(w.fake('Third').rows).toHaveLength(1);
    const cmds = (fake, verb) => fake.calls.filter((c) => c.path === '/api/exec' && new RegExp(`duet-bridge\\.js' ${verb} `).test(c.body.command)).map((c) => c.body.command);
    const [stop] = cmds(w.xps, 'stop');
    expect(stop).toContain("'--reason' 'moved to Third'");
    expect(stop).not.toMatch(/--ignore-down|--ready-ms/);
    const [check] = cmds(w.fake('Third'), 'check');
    expect(check).toContain("'--ignore-down' 'Ghost'");
    expect(check).toContain(`'--except' '${old.id}'`);
    expect(check).not.toMatch(/--ready-ms|--reason/);
    const [start] = cmds(w.fake('Third'), 'start');
    expect(start).toContain("'--ignore-down' 'Ghost'");
    expect(start).toContain("'--ready-ms' '3000'");
  });

  test('28: an A that cannot be stopped means B is not started; B that cannot start says A is stopped too', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    w.home.keepOnDelete = true;
    refused(await w.cli(['move', '--to', 'Xps']), /could not stop the bridge on Home; Xps was not started/);
    expect(w.xps.posts()).toHaveLength(0);
    const w2 = await makeWorld(['Home', 'Xps']);
    w2.home.add({});
    w2.xps.createStatus = 500;
    const r = await w2.cli(['move', '--to', 'Xps']);
    refused(r, /the bridge did not start on Xps; it is stopped on Home too. Bring it back with "duet-bridge\.js start --host Home"/);
  });

  test('28: B up but A listed again (D13): TWO BRIDGES, both ids, the stop command, exit 3', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    const old = w.home.add({});
    w.home.resurrect = true; // a restore brings A's row back once B has started
    const r = await w.cli(['move', '--to', 'Xps']);
    expect(r.code, r.text).toBe(3);
    expect(r.text).toMatch(/TWO BRIDGES: Home [0-9a-f]{8} is still listed beside the new one on Xps \([0-9a-f]{8}\)\./);
    expect(r.text).toContain(old.id.slice(0, 8));
    expect(r.text).toMatch(/Stop the old one now: duet-bridge\.js stop --host Home/);
    const st = await w.cli(['status']);
    expect(st.code).toBe(3);
    expect(st.text).toMatch(/TWO BRIDGES are listed/);
  });

  test('29: move with no --to, an unknown name, a name outside "hosts", the same host, or nothing to move is refused', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    refused(await w.cli(['move']), /move needs --to <machine>/);
    refused(await w.cli(['move', '--to', 'Xps']), /no bridge session is running/);
    w.home.add({});
    refused(await w.cli(['move', '--to', 'Nope']), /"Nope" is not a server of this cluster/);
    refused(await w.cli(['move', '--to', 'Home']), /the bridge already runs on Home/);
    w.writeConfig(w.home, { servers: [{ name: 'Home', url: w.home.url }], hosts: ['Home'] });
    refused(await w.cli(['move', '--to', 'Xps']), /Xps is not in bridge\.json "hosts"/);
    expect(w.home.deletes()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- status (26, 31-34, 36)

test.describe('status', () => {
  test('31: a bridge that is starting is "starting", not down; an old or blocked one is "stuck"', async () => {
    const w = await makeWorld(['Home']);
    w.home.add({ ready: false, age: 5000 });
    const a = await w.cli(['status']);
    expect(a.code).toBe(0);
    expect(a.text).toMatch(/bridge: Home [0-9a-f]{8} - starting \(since \d+ s\)/);
    expect(a.text).not.toMatch(/not running/);
    w.home.rows.length = 0;
    w.home.add({ ready: false, age: 120000 });
    expect((await w.cli(['status'])).text).toMatch(/- not ready after 1\d\d s/);
    w.home.rows.length = 0;
    w.home.add({ ready: false, age: 1000, blocked: 'folder-trust' });
    expect((await w.cli(['status'])).text).toMatch(/- stuck: a start screen \(folder-trust\) is waiting for the owner/);
    w.home.rows.length = 0;
    w.home.add({});
    expect((await w.cli(['status'])).text).toMatch(/- running/);
    w.home.rows.length = 0;
    expect((await w.cli(['status'])).text).toMatch(/bridge: not running on any server/);
  });

  test('33: status prints the days left of the login and of each token, and a refused token says so with no fallback', async () => {
    const w = await makeWorld(['Home']);
    writeLogin(w.home.bridgeHome, { expiresIn: 20.5 * DAY });
    const tok = [...w.home.scopedTokens.keys()][0];
    seed(w.home, tok, 59.5 * DAY);
    const ok = await w.cli(['status']);
    expect(ok.text).toMatch(/login: max, 20 days left/);
    expect(ok.text).toMatch(/token for Home: 59 days left/);
    expect(ok.text).toMatch(/reads: ok/);
    expect(ok.text).toMatch(/requests: ok/);
    expect(ok.text).not.toContain('owner@example.test'); // status never names the account
    w.home.scoped = '401';
    const bad = await w.cli(['status']);
    expect(bad.text).toMatch(/token for Home refused \(revoked or expired\)/);
    expect(bad.text).toMatch(/reads: no entry server answers with a valid token/);
    const lookups = w.home.calls.filter((c) => c.path === '/api/scoped-token/self');
    expect(lookups.length).toBe(2);
    for (const c of lookups) expect(c.auth).toBe(tok); // only the bridge token: no fallback to the host's own credential
    fs.rmSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'));
    expect((await w.cli(['status'])).text).toMatch(/token for Home: missing/);
  });

  test('34: the authority down with an entry server up: reads ok, requests say the authority is unreachable', async () => {
    const w = await makeWorld(['Home', 'Xps'], { entry: ['Home', 'Xps'], authority: 'Xps' });
    w.xps.scoped = 'drop';
    const r = await w.cli(['status']);
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/token for Xps: Xps did not answer/);
    expect(r.text).toMatch(/reads: ok/);
    expect(r.text).toMatch(/requests: authority unreachable \(Xps\)/);
  });

  test('N8: the token probe never follows a redirect: the line says so and the server it pointed to is never asked', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.scoped = 'redirect';
    w.home.redirectTo = w.xps.url;
    const r = await w.cli(['status']);
    expect(r.text).toMatch(/token for Home: Home answered with a redirect, which is refused/);
    expect(w.xps.calls.filter((c) => c.path === '/api/scoped-token/self')).toHaveLength(0);
  });

  test('N10: a stop marker whose time is not a date is still read: status and the wrapper say "stopped on purpose" and do not crash', async () => {
    const w = await makeWorld(['Home']);
    fs.writeFileSync(w.lay().stopped, `${JSON.stringify({ at: 'garbage', by: 'someone' })}\n`);
    const st = await w.cli(['status']);
    expect(st.code, st.text).toBe(0);
    expect(st.text).toMatch(/stopped on purpose by someone: it stays down/);
    const run = await w.run([]);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/stopped on purpose: not starting claude/);
    fs.writeFileSync(w.lay().stopped, `${JSON.stringify({ at: 1e20, by: 'x' })}\n`); // a number outside the range of a date
    expect((await w.cli(['status'])).code).toBe(0);
    expect((await w.run([])).stderr).toMatch(/stopped on purpose: not starting claude/);
  });

  test('26: status while frozen says a running bridge keeps running', async () => {
    const w = await makeWorld(['Home']);
    w.home.add({});
    w.freezeOn();
    const r = await w.cli(['status']);
    expect(r.text).toMatch(/frozen: test freeze\. A running bridge keeps running; none is started while the freeze holds/);
    expect(w.home.deletes()).toHaveLength(0);
  });

  test('36, 35: a shared Administrators group warns once; a folder others can read is reported', async () => {
    const w = await makeWorld(['Home']);
    const me = os.userInfo().username;
    const shared = await w.cli(['status'], { env: { WT_BRIDGE_ADMIN_MEMBERS: `${me},Administrator,SOMEBODY\\other` } });
    expect(shared.text.match(/Administrators group on this host has other members/g)).toHaveLength(1);
    expect(shared.text).toMatch(/other\)/);
    expect((await w.cli(['status'])).text).not.toMatch(/Administrators group/);
    loosen(path.join(w.home.bridgeHome, 'tokens'));
    const loose = await w.cli(['status']);
    expect(loose.text).toMatch(/ACL: the tokens folder is not owner-only/);
    expect(loose.text).toMatch(/no bridge starts on this host until "duet-bridge\.js install" is run again/);
  });

  test('a hand-edited derived file is reported; status through --host relays the peer; no token is ever printed on any path', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    expect((await w.run([])).code).toBe(0); // writes the derived files
    expect((await w.cli(['status'])).text).not.toMatch(/note: /);
    fs.writeFileSync(w.lay().settings, `${fs.readFileSync(w.lay().settings, 'utf8').replace('"dontAsk"', '"default"')}`);
    expect((await w.cli(['status'])).text).toMatch(/note: settings\.json differs from what the next start writes/);
    expect((await w.cli(['status'])).text).toMatch(/conversation: [0-9a-f]{8} \(a restart resumes it\)/);
    if (BASH) {
      const remote = await w.cli(['status', '--host', 'Xps']);
      expect(remote.text).toMatch(/host: Xps/);
    }
    // every path above went through w.guard; the paths that fail are the ones most likely to echo a value
    w.home.scoped = '401';
    await w.cli(['status']);
    fs.writeFileSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'), `${[...w.home.scopedTokens.keys()][0]}\n`);
    fs.appendFileSync(path.join(w.home.bridgeHome, 'tokens', 'Home.token'), 'garbage');
    refused(await w.cli(['start']), /does not hold a bridge token/);
  });
});

// ---------------------------------------------------------------- usage

test('usage errors exit 2 with the usage line on stderr', async () => {
  const w = await makeWorld(['Home']);
  for (const args of [[], ['frobnicate'], ['status', '--nope'], ['start', '--ready-ms', 'x'], ['start', '--host']]) {
    const r = await w.cli(args, { raw: true });
    expect(r.code, args.join(' ')).toBe(2);
    expect(r.stderr).toMatch(/usage: duet-bridge\.js install/);
  }
});

// ---------------------------------------------------------------- #841, #847: what `move` sees and says

const keeperCalls = (fake) => fake.calls.filter((c) => c.path === '/api/exec' && /duet-bridge\.js' keeper-install /.test(c.body.command));
const HOLD = { reason: 'a fix that needs a restart', startedAt: Date.now() };

test.describe('a restart hold (#841)', () => {
  test('check reports it, and move leaves the old bridge running', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    w.xps.hold = HOLD;
    const c = await w.cli(['check'], { on: w.xps, env: {} });
    expect(c.code, c.text).toBe(1);
    expect(c.text).toMatch(/problem: Xps is under a restart hold \(a fix that needs a restart\)/);
    const r = await w.cli(['move', '--to', 'Xps']);
    refused(r, /Xps is not ready, so Home is left running/);
    expect(r.text).toMatch(/restart hold/);
    expect(w.home.deletes()).toHaveLength(0);
    expect(w.xps.posts()).toHaveLength(0);
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
  });

  test('start creates nothing and restart deletes nothing while the hold is on', async () => {
    const w = await makeWorld(['Home']);
    w.home.hold = HOLD;
    refused(await w.cli(['start']), /restart hold/);
    expect(w.home.posts()).toHaveLength(0);
    w.home.add({});
    refused(await w.cli(['restart']), /restart hold/);
    expect(w.home.deletes()).toHaveLength(0);
    expect(w.home.posts()).toHaveLength(0);
    expect(fs.existsSync(w.lay().stopped)).toBe(false);
    w.home.hold = null; // the control: the same restart goes through once it is cancelled
    const ok = await w.cli(['restart']);
    expect(ok.code, ok.text).toBe(0);
    expect(w.home.deletes()).toHaveLength(1);
  });

  test('a server that does not say whether a hold is on is not read as "no hold"', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    w.xps.holdStatus = 500;
    const r = await w.cli(['move', '--to', 'Xps']);
    refused(r, /Xps is not ready, so Home is left running/);
    expect(r.text).toMatch(/Xps did not say whether a restart hold is on \(worker did not answer\)/);
    expect(w.home.deletes()).toHaveLength(0);
  });
});

test.describe('move: the way back after a failed start (#847)', () => {
  test('a session left on the target is stopped first', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    w.xps.ready = false;
    const r = await w.cli(['move', '--to', 'Xps']);
    refused(r, /the bridge did not start on Xps; it is stopped on Home too\./);
    expect(r.text).toContain('A bridge session is still listed on Xps: keep the bridge there, or bring it back with "duet-bridge.js stop --host Xps" and then "duet-bridge.js start --host Home"');
    refused(await w.cli(['start', '--host', 'Home']), /Xps already runs a bridge session/); // why the old advice failed
    expect((await w.cli(['stop', '--host', 'Xps'])).code).toBe(0);
    const back = await w.cli(['start', '--host', 'Home']);
    expect(back.code, back.text).toBe(0);
  });

  test('a target that stops answering may hold a session: the advice says to stop it first', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    w.xps.createStatus = 500;
    w.xps.downAfterCreateRefused = true;
    const r = await w.cli(['move', '--to', 'Xps']);
    refused(r, /Whether a session was left on Xps is not known: bring it back with "duet-bridge\.js stop --host Xps"/);
  });
});

// ---------------------------------------------------------------- #846: a new host, and the keeper after a move

test.describe('move installs the keeper where there is none (#846)', () => {
  test('no heartbeat on the target: keeper-install runs there, once', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    const r = await w.cli(['move', '--to', 'Xps']);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain('installed the keeper on Xps');
    expect(keeperCalls(w.xps)).toHaveLength(1);
    expect(keeperCalls(w.home)).toHaveLength(0);
  });

  test('a keeper with a fresh heartbeat is left alone; an install that fails is a warning, the move stands', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.home.add({});
    fs.writeFileSync(w.lay(w.xps).keeperJson, JSON.stringify({ at: Date.now(), state: 'watching' }));
    const r = await w.cli(['move', '--to', 'Xps']);
    expect(r.code, r.text).toBe(0);
    expect(keeperCalls(w.xps)).toHaveLength(0);
    const w2 = await makeWorld(['Home', 'Xps']);
    w2.home.add({});
    w2.xps.keeperInstall = { exit: 1, lines: ['the boot task was not registered'] };
    const s2 = await w2.cli(['move', '--to', 'Xps']);
    expect(s2.code, s2.text).toBe(0);
    expect(s2.text).toContain('warning: the keeper install on Xps was not confirmed');
    expect(s2.text).toContain('the boot task was not registered');
    expect(s2.text).toContain('moved the bridge from Home to Xps');
  });
});

test.describe('install --from: the settings of a host that has a bridge (#846)', () => {
  const PAT = 'abcdefghij0123456789abcdefghij0123456789abcdefghij01'; // the shape of an Azure DevOps PAT, not one
  const settings = (w, ado) => ({ title: 'Duet of the house', model: 'opus', servers: [{ name: 'Home', url: w.home.url }], hosts: ['Home', 'Xps'], ado });

  test('writes the other host\'s settings, and no token or login', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.writeConfig(w.xps, settings(w, { mode: 'read', command: 'node', args: ['ado.js', 'some-org', '--authentication', 'envvar'] }));
    fs.rmSync(w.lay().config);
    fs.rmSync(w.lay().tokens, { recursive: true, force: true });
    const r = await w.cli(['install', '--from', 'Xps']);
    expect(r.code, r.text).toBe(0);
    expect(JSON.parse(fs.readFileSync(w.lay().config, 'utf8'))).toEqual(JSON.parse(fs.readFileSync(w.lay(w.xps).config, 'utf8')));
    expect(fs.readdirSync(w.lay().tokens)).toEqual(['Home.token']); // #846: the entry server is this one: registered in place
    expect(r.data.tokenCommands).toEqual([]);
    expect(r.data.enrolled.map((e) => [e.server, e.state])).toEqual([['Home', 'published']]);
  });

  test('an ado command line that holds a credential stays where it is, and is never printed', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    w.writeConfig(w.xps, settings(w, { mode: 'card', command: 'node', args: ['ado.js', '--pat', PAT] }));
    fs.rmSync(w.lay().config);
    const r = await w.cli(['install', '--from', 'Xps']);
    expect(r.code, r.text).toBe(0);
    const got = JSON.parse(fs.readFileSync(w.lay().config, 'utf8'));
    expect(got.ado).toEqual({ mode: 'card' });
    expect(got.title).toBe('Duet of the house');
    expect(r.text).toContain('are not copied, because a part of them could be a credential: set them by hand');
    expect(r.text).toContain('Azure DevOps reads are off');
    expect(`${r.stdout}${r.stderr}`).not.toContain(PAT);
  });

  test('refusals: --from this machine, --from with --server, a source with no bridge.json; an existing file is left', async () => {
    const w = await makeWorld(['Home', 'Xps']);
    const before = fs.readFileSync(w.lay().config, 'utf8');
    const kept = await w.cli(['install', '--from', 'Xps']);
    expect(kept.text).toContain('bridge.json exists: left as it is, --from ignored');
    expect(fs.readFileSync(w.lay().config, 'utf8')).toBe(before);
    refused(await w.cli(['install', '--from', 'Xps', '--server', 'A=http://127.0.0.1:9']), /give --from or --server, not both/);
    fs.rmSync(w.lay().config);
    refused(await w.cli(['install', '--from', 'Home']), /--from names this machine/);
    fs.rmSync(w.lay(w.xps).config);
    refused(await w.cli(['install', '--from', 'Xps']), /could not read bridge\.json from Xps[\s\S]*no bridge\.json on this machine/);
    expect(fs.existsSync(w.lay().config)).toBe(false);
  });

  test('a token for ANOTHER entry server is minted there, into a temporary file that is carried by hand', async () => {
    const w = await makeWorld(['Home', 'Xps'], { entry: ['Xps'] });
    fs.rmSync(path.join(w.lay().tokens, 'Xps.token'));
    w.xps.execStatus = 404; // remote exec is off there, so the by-hand way is what is left
    const r = await w.cli(['install']);
    expect(r.code, r.text).toBe(0);
    expect(r.data.tokenCommands[0].command).toBe('node scripts/wt-scoped-token.js create --label client:duet-bridge --grant bridge --days 90 --out "$HOME/duet-bridge-Xps.token"');
    expect(r.text).toContain('run this ON Xps, in its web-terminal checkout');
    expect(r.text).toMatch(/copy that file over a private channel to .*\/tokens\/Xps\.token on this machine, and delete it on Xps/);
  });
});

// ---------------------------------------------------------------- #846: `install` sets the bridge token up itself

test.describe('install sets the token up: made here, only its hash sent (#846)', () => {
  test.skip(!BASH, 'a remote enrol runs through bash');

  /** Home runs the install; [entry] servers (default Xps) have an empty store and Home holds no token for them. */
  async function fresh(names = ['Home', 'Xps'], entry = ['Xps']) {
    const w = await makeWorld(names, { entry });
    for (const e of entry) {
      fs.rmSync(path.join(w.lay().tokens, `${e}.token`));
      fs.rmSync(w.fake(e).storeFile, { force: true });
      w.fake(e).scopedTokens.clear();
    }
    return w;
  }
  const tokenFile = (w, name = 'Xps') => path.join(w.lay().tokens, `${name}.token`);
  const pendingFile = (w, name = 'Xps') => `${tokenFile(w, name)}.pending`;
  const entries = (fake) => Object.entries(readStore(fake.storeFile));
  const execs = (fake) => fake.calls.filter((c) => c.path === '/api/exec');
  const selfCalls = (fake) => fake.calls.filter((c) => c.path === '/api/scoped-token/self');
  /** Run `install` on Home; whatever it says, `data` holds no token and no hash, and nothing printed holds a hash. */
  async function install(w, args = [], opts = {}) {
    const r = await w.cli(['install', ...args], opts);
    expect(JSON.stringify(r.data)).not.toMatch(/wts_|[0-9a-f]{64}/i);
    expect(r.text).not.toMatch(/[0-9a-f]{64}/i);
    return r;
  }
  const states = (r) => r.data.enrolled.map((e) => [e.server, e.state]);
  const hashSent = (call) => /--hash ([0-9a-f]{64})/.exec(call.body.command)[1];
  const tempDir = (w, name) => { const d = path.join(w.dir, name); fs.mkdirSync(d); return d; };

  test('1, 11, 22, 24, 30: the token file is written, only its hash travels, no temp file stays, and a re-run does nothing', async () => {
    const w = await fresh();
    const stubHome = tempDir(w, 'exec-home');
    const tmp = tempDir(w, 'cli-tmp');
    const stubTmp = tempDir(w, 'exec-tmp');
    Object.assign(w.xps.env, { HOME: stubHome, USERPROFILE: stubHome, TEMP: stubTmp, TMP: stubTmp });
    const r = await install(w, [], { env: { TEMP: tmp, TMP: tmp } });
    expect(r.code, r.text).toBe(0);
    expect(states(r)).toEqual([['Xps', 'published']]);
    expect(r.data.tokenCommands).toEqual([]);
    const token = fs.readFileSync(tokenFile(w), 'utf8').trim();
    expect(token).toMatch(/^wts_[A-Za-z0-9_-]{43}$/);
    const [[hash, entry]] = entries(w.xps);
    expect(hash).toBe(rt.hashOf(token));
    expect(entry).toMatchObject({ label: 'client:duet-bridge', grants: ['bridge'] });
    expect(r.text).toContain(rt.idOf(hash));

    // nowhere but the published file: no request body, no exec output (w.guard already checked what the CLI printed)
    expect(JSON.stringify([...w.home.calls, ...w.xps.calls].map((c) => c.body))).not.toContain(token);
    expect(JSON.stringify(w.xps.execResults)).not.toContain(token);
    const [exec] = execs(w.xps);
    expect(exec.auth).toBe(w.xps.peerToken);
    expect(exec.body.timeout).toBe(30000);
    expect(hashSent(exec)).toBe(hash);
    expect(w.xps.calls.map((c) => c.path)).toEqual(['/api/exec', '/api/scoped-token/self']); // the token goes out only after the enrol, to the same server
    expect(selfCalls(w.xps)[0].auth).toBe(token);

    expect(fs.readdirSync(w.lay().tokens)).toEqual(['Xps.token']);
    for (const d of [tmp, stubTmp, stubHome]) expect(fs.readdirSync(d), d).toEqual([]);
    if (WIN) {
      const acl = spawnSync(ICACLS, [tokenFile(w)], { encoding: 'utf8' }).stdout;
      expect(acl).not.toMatch(/BUILTIN\\Users|Everyone|Authenticated Users/i);
    } else expect(fs.statSync(tokenFile(w)).mode & 0o777).toBe(0o600);

    const calls = w.xps.calls.length;
    const again = await install(w);
    expect(again.code, again.text).toBe(0);
    expect(w.xps.calls.length).toBe(calls);
    expect(entries(w.xps)).toHaveLength(1);
  });

  test('2, 11: what the other machine printed is shown scrubbed; exit 1 with empty stdout is "unknown" and the pending file stays', async () => {
    const w = await fresh();
    const echoed = `wts_${'Z'.repeat(43)}`;
    w.xps.onExec = async ({ command }) => ({ stdout: '', stderr: `boom ${echoed}\n${command}`, exitCode: 1 });
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    expect(r.text).toContain('wts_***');
    expect(r.text).toContain('run "duet-bridge.js install" again');
    expect(states(r)).toEqual([['Xps', 'pending']]);
    expect(fs.existsSync(pendingFile(w))).toBe(true);
    expect(fs.existsSync(tokenFile(w))).toBe(false);
  });

  const NOT_RUN = [[404, /remote exec is off there/], [401, /refused this server's cluster token/], [403, /refused this server's cluster token/], [429, /limit for remote commands/]];
  for (const [status, why] of NOT_RUN) {
    test(`4, 12, 16: an exec that answers ${status} registered nothing: one call, no /self, the by-hand command, exit 0`, async () => {
      const w = await fresh();
      w.xps.execStatus = status;
      const r = await install(w);
      expect(r.code, r.text).toBe(0);
      expect(r.text).toMatch(why);
      expect(r.text).toContain('run this ON Xps');
      expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Xps']);
      expect(execs(w.xps)).toHaveLength(1);
      expect(selfCalls(w.xps)).toHaveLength(0);
      expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
    });
  }

  test('5: the server is picked by the ORIGIN of its url, never by its name', async () => {
    const w = await fresh();
    w.writeConfig(w.home, { servers: [{ name: 'Xps', url: 'http://127.0.0.1:9' }] }); // named like the peer, at another address
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Xps']);
    expect(w.xps.calls).toEqual([]);
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  test('6: a redirect from the exec is not followed', async () => {
    const w = await fresh(['Home', 'Xps', 'Third']);
    w.xps.onExec = async ({ res }) => { res.writeHead(307, { Location: `${w.fake('Third').url}/api/exec` }); res.end(); return null; };
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain('a redirect, which is not followed');
    expect(w.fake('Third').calls).toEqual([]);
    expect(selfCalls(w.xps)).toHaveLength(0);
  });

  test('7, 27: registered in a store the server does not read: that one id is revoked, nothing is published, exit 1', async () => {
    const w = await fresh();
    const other = { storeFile: path.join(w.dir, 'worktree.scoped-tokens.json'), scopedTokens: new Map() };
    seed(other, wtsToken()); // another token of the same label, which must survive
    const [kept] = Object.keys(readStore(other.storeFile));
    w.xps.env.WT_SCOPED_TOKENS_FILE = other.storeFile;
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    expect(states(r)).toEqual([['Xps', 'revoked']]);
    expect(r.text).toContain('scripts/wt-scoped-token.js');
    expect(r.text).toContain('--remote-repo');
    const id = r.data.enrolled[0].id;
    expect(execs(w.xps).map((c) => c.body.command.replace(/^.*wt-scoped-token\.js' /, '').split(' ')[0])).toEqual(['enroll', 'revoke']);
    expect(execs(w.xps)[1].body.command).toContain(`revoke --id ${id}`);
    expect(Object.keys(readStore(other.storeFile))).toEqual([kept]);
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  test('7: the same on this machine, when the script run here is not the one the server reads', async () => {
    const w = await fresh(['Home'], ['Home']);
    const other = path.join(w.dir, 'worktree.scoped-tokens.json');
    const r = await install(w, [], { env: { WT_SCOPED_TOKENS_FILE: other } });
    expect(r.code, r.text).toBe(1);
    expect(r.text).toContain('from the checkout the server runs from');
    expect(readStore(other)).toEqual({});
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  test('an entry that is this server is registered here, with no exec at all', async () => {
    const w = await fresh(['Home'], ['Home']);
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(states(r)).toEqual([['Home', 'published']]);
    expect(execs(w.home)).toEqual([]);
    expect(entries(w.home).map(([h]) => h)).toEqual([rt.hashOf(fs.readFileSync(tokenFile(w, 'Home'), 'utf8').trim())]);
  });

  for (const [what, as] of [['another id', { id: 'ffffffffffff' }], ['no bridge grant', { grants: ['read'] }]]) {
    test(`8: /self answers 200 with ${what}: nothing is published, the pending file stays, exit 1`, async () => {
      const w = await fresh();
      w.xps.selfAs = as;
      const r = await install(w);
      expect(r.code, r.text).toBe(1);
      expect(states(r)).toEqual([['Xps', 'pending']]);
      expect(fs.readdirSync(w.lay().tokens)).toEqual(['Xps.token.pending']);
    });
  }

  test('9: a --remote-repo with shell characters stays one word, and no name or url is in the command', async () => {
    const w = await fresh();
    w.writeConfig(w.home, { servers: [{ name: 'Big Box', url: w.xps.url }] });
    const marker = path.join(w.dir, 'injected').replace(/\\/g, '/');
    const r = await install(w, ['--remote-repo', `${w.dir.replace(/\\/g, '/')}/a'b; touch ${marker}`]);
    // no script there: nothing ran, so this is a "no" with the way out, never "run install again" for ever
    expect(r.code, r.text).toBe(0);
    expect(states(r)).toEqual([['Big Box', 'manual']]);
    expect(r.text).toContain('there is no scripts/wt-scoped-token.js at that path');
    expect(r.text).toContain('--remote-repo');
    expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Big Box']);
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
    const { command } = execs(w.xps)[0].body;
    expect(command).not.toContain('Big Box');
    expect(command).not.toContain(w.xps.url);
  });

  test('9: no node on the PATH of the other machine\'s remote commands: the same', async () => {
    const w = await fresh();
    w.xps.onExec = async () => ({ stdout: '', stderr: 'bash: line 1: node: command not found\n', exitCode: 127 });
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain('node is not on the PATH');
    expect(r.text).toContain('--remote-repo');
    expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Xps']);
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  // The first run's answer is lost with /self down, so the entry server holds the token and only the pending file knows it.
  async function lostFirstRun() {
    const w = await fresh();
    w.xps.onExec = async ({ run, req }) => { await run(); req.socket.destroy(); return null; };
    w.xps.scoped = 'drop';
    expect((await install(w)).code).toBe(1);
    w.xps.onExec = null;
    w.xps.scoped = 'ok';
    return { w, id: rt.idOf(entries(w.xps)[0][0]), pending: fs.readFileSync(pendingFile(w), 'utf8') };
  }

  for (const [what, breakIt, mend] of [
    ['its remote commands are used up (429)', (w) => { w.xps.execStatus = 429; }, (w) => { w.xps.execStatus = 200; }],
    ['it cannot be reached', (w) => { return w.xps.close(); }, (w) => new Promise((ok) => w.xps.server.listen(w.xps.port, '127.0.0.1', ok))],
  ]) {
    test(`25: a re-run that registers nothing because ${what} keeps the pending token and says which id and how to remove it`, async () => {
      const { w, id, pending } = await lostFirstRun();
      await breakIt(w);
      const r = await install(w);
      expect(r.code, r.text).toBe(1);
      expect(states(r)).toEqual([['Xps', 'pending']]);
      expect(r.data.enrolled[0].id).toBe(id);
      expect(r.text).toMatch(new RegExp(`may have registered the token ${id}[\\s\\S]*revoke --id ${id}`));
      expect(fs.readFileSync(pendingFile(w), 'utf8')).toBe(pending);
      await mend(w);
      const again = await install(w);
      expect(again.code, again.text).toBe(0);
      expect(entries(w.xps)).toHaveLength(1);
      expect(fs.readdirSync(w.lay().tokens)).toEqual(['Xps.token']);
    });
  }

  test('25: a re-run the script itself refuses (the token there has expired) drops the pending file, naming the id and the revoke command', async () => {
    const { w, id } = await lostFirstRun();
    const store = readStore(w.xps.storeFile);
    for (const e of Object.values(store)) e.expires = Date.now() - 1000;
    fs.writeFileSync(w.xps.storeFile, JSON.stringify(store));
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(new RegExp(`token ${id} from an earlier run is dropped[\\s\\S]*revoke --id ${id}`));
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  test('4: the entry that is this server is confirmed on loopback: the address bridge.json gives for it gets no request', async () => {
    const w = await fresh(['Home'], ['Home']);
    const elsewhere = new Fake(w, 'Elsewhere'); // not of this cluster: a url copied from another machine, or a typo
    await elsewhere.listen();
    try {
      w.writeConfig(w.home, { servers: [{ name: 'Home', url: elsewhere.url }] });
      const r = await install(w);
      expect(r.code, r.text).toBe(0);
      expect(states(r)).toEqual([['Home', 'published']]);
      expect(elsewhere.calls).toEqual([]);
      expect(selfCalls(w.home).map((c) => c.auth)).toEqual([fs.readFileSync(tokenFile(w, 'Home'), 'utf8').trim()]);
    } finally { await elsewhere.close(); }
  });

  test('13: a script without "enroll": say to update the checkout, print the by-hand command', async () => {
    const w = await fresh();
    w.xps.onExec = async () => ({ stdout: '', stderr: 'usage: wt-scoped-token.js create --label <label> ... | list | revoke --id <xxxxxxxxxxxx>\n', exitCode: 2 });
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain('update the checkout on Xps');
    expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Xps']);
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  test('14: a server the cluster shows as too old is not asked', async () => {
    const w = await fresh();
    w.xps.version = '1.180.0 (old1234)';
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain('update it');
    expect(w.xps.calls).toEqual([]);
    expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Xps']);
  });

  test('15, 31: two entry servers, one unreachable: the other gets its token, only the failed one is left to do by hand', async () => {
    const w = await fresh(['Home', 'Xps', 'Third'], ['Third', 'Xps']);
    await w.fake('Third').close();
    const r = await install(w);
    expect(r.code, r.text).toBe(0);
    expect(states(r)).toEqual([['Third', 'manual'], ['Xps', 'published']]);
    expect(r.text).toContain('could not be reached');
    expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Third']);
    expect(fs.readdirSync(w.lay().tokens)).toEqual(['Xps.token']);
  });

  test('17: no cluster link to the entry, or no server here: the by-hand command, exit 0, nothing asked', async () => {
    const w = await fresh();
    const none = path.join(w.dir, 'no-links.json');
    for (const env of [{ WT_CLUSTER_TOKENS_FILE: none }, { WT_SESSION_PORT: '9' }]) {
      const r = await install(w, [], { env });
      expect(r.code, r.text).toBe(0);
      expect(r.data.tokenCommands.map((c) => c.server)).toEqual(['Xps']);
      expect(w.xps.calls).toEqual([]);
      expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
    }
  });

  test('20: a token file that appears during the set-up is left as it is, and our token is revoked', async () => {
    const w = await fresh();
    const theirs = `${wtsToken()}\n`;
    w.xps.onExec = async ({ command, run }) => {
      const answer = await run();
      if (command.includes(' enroll ')) fs.writeFileSync(tokenFile(w), theirs);
      return answer;
    };
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    expect(fs.readFileSync(tokenFile(w), 'utf8')).toBe(theirs);
    expect(execs(w.xps)[1].body.command).toContain('revoke --id ');
    expect(entries(w.xps)).toEqual([]);
    expect(fs.existsSync(pendingFile(w))).toBe(false);
  });

  for (const [what, text] of [['empty', ''], ['not a token', 'hello\n']]) {
    test(`21: an existing token file that is ${what} is left, with one line about it, and nothing is asked for it`, async () => {
      const w = await fresh();
      fs.writeFileSync(tokenFile(w), text);
      const r = await install(w);
      expect(r.code, r.text).toBe(1);
      expect(r.text).toContain('does not hold a bridge token: it is left as it is; delete');
      expect(fs.readFileSync(tokenFile(w), 'utf8')).toBe(text);
      expect(w.xps.calls).toEqual([]);
    });
  }

  test('22: a pending file that others can read is deleted and nothing is enrolled', async () => {
    const w = await fresh();
    const token = wtsToken();
    fs.writeFileSync(pendingFile(w), JSON.stringify({ token, origin: w.xps.url }), { mode: 0o600 });
    if (WIN) spawnSync(ICACLS, [pendingFile(w), '/grant', '*S-1-5-32-545:(R)'], { encoding: 'utf8' });
    else fs.chmodSync(pendingFile(w), 0o644);
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    expect(r.text).toContain('was not owner-only');
    expect(r.text).toContain(`revoke --id ${rt.idOf(rt.hashOf(token))}`); // deleted, so this line is the last that names it
    expect(w.xps.calls).toEqual([]);
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  test('22: a published file that others can read is deleted and the token revoked', async () => {
    test.skip(!WIN, 'only an inherited ACL can make the new file loose; POSIX sets mode 0600 as it creates it');
    const w = await fresh();
    w.xps.onExec = async ({ command, run }) => { if (command.includes(' enroll ')) loosen(w.lay().tokens); return run(); };
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    expect(r.text).toContain('it was deleted');
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
    expect(entries(w.xps)).toEqual([]);
  });

  // The folder is moved away (not denied by ACL: an elevated node opens files with backup rights and writes anyway).
  test('23: the token file cannot be written: the pending file stays and a re-run publishes the same token', async () => {
    const w = await fresh();
    const dir = w.lay().tokens;
    const away = `${dir}.away`;
    w.xps.onExec = async ({ run }) => { fs.renameSync(dir, away); return run(); };
    try {
      const r = await install(w);
      expect(r.code, r.text).toBe(1);
      expect(r.text).toContain('could not write the token file for Xps');
      expect(states(r)).toEqual([['Xps', 'pending']]);
      expect(fs.readdirSync(away)).toEqual(['Xps.token.pending']);
    } finally { if (fs.existsSync(away)) fs.renameSync(away, dir); }
    w.xps.onExec = null;
    const again = await install(w);
    expect(again.code, again.text).toBe(0);
    expect(fs.readdirSync(dir)).toEqual(['Xps.token']);
    expect(new Set(execs(w.xps).map(hashSent)).size).toBe(1);
    expect(entries(w.xps)).toHaveLength(1);
  });

  test('25: a lost answer with /self down keeps the pending token; a re-run finishes it with ONE store entry', async () => {
    const w = await fresh();
    w.xps.onExec = async ({ run, req }) => { await run(); req.socket.destroy(); return null; };
    w.xps.scoped = 'drop';
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    expect(fs.readdirSync(w.lay().tokens)).toEqual(['Xps.token.pending']);
    expect(entries(w.xps)).toHaveLength(1);
    w.xps.onExec = null;
    w.xps.scoped = 'ok';
    const again = await install(w);
    expect(again.code, again.text).toBe(0);
    expect(new Set(execs(w.xps).map(hashSent)).size).toBe(1);
    expect(entries(w.xps)).toHaveLength(1);
    expect(fs.readdirSync(w.lay().tokens)).toEqual(['Xps.token']);
  });

  test('a lost answer while /self accepts the token is published; an accepted enrol with /self down is published as unproven', async () => {
    const lost = await fresh();
    lost.xps.onExec = async ({ run, req }) => { await run(); req.socket.destroy(); return null; };
    const a = await install(lost);
    expect(a.code, a.text).toBe(0);
    expect(states(a)).toEqual([['Xps', 'published']]);
    const down = await fresh();
    down.xps.scoped = 'drop';
    const b = await install(down);
    expect(b.code, b.text).toBe(0);
    expect(states(b)).toEqual([['Xps', 'published-unproven']]);
    expect(b.text).toContain('run "duet-bridge.js status"');
    expect(fs.readdirSync(down.lay().tokens)).toEqual(['Xps.token']);
  });

  for (const [what, make] of [
    ['not JSON', () => '{half'],
    ['the wrong shape', (url) => JSON.stringify({ token: 'nope', origin: url })],
    ['made for another address', () => JSON.stringify({ token: wtsToken(), origin: 'http://127.0.0.1:9' })],
  ]) {
    test(`26: a pending file that is ${what} is thrown away; its token is never sent`, async () => {
      const w = await fresh();
      const text = make(w.xps.url);
      fs.writeFileSync(pendingFile(w), text, { mode: 0o600 });
      const old = /wts_[A-Za-z0-9_-]{43}/.exec(text);
      const r = await install(w);
      expect(r.code, r.text).toBe(0);
      expect(fs.readdirSync(w.lay().tokens)).toEqual(['Xps.token']);
      if (old) {
        expect(fs.readFileSync(tokenFile(w), 'utf8')).not.toContain(old[0]);
        expect(w.xps.calls.some((c) => c.auth === old[0])).toBe(false);
        expect(hashSent(execs(w.xps)[0])).not.toBe(rt.hashOf(old[0]));
      }
    });
  }

  test('28: the revoke fails too: the secret is deleted and the exact command is printed', async () => {
    const w = await fresh();
    w.xps.env.WT_SCOPED_TOKENS_FILE = path.join(w.dir, 'worktree.scoped-tokens.json');
    w.xps.onExec = async ({ command, run }) => (command.includes(' revoke ') ? { stdout: '', stderr: 'no', exitCode: 1 } : run());
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    const { id } = r.data.enrolled[0];
    expect(r.text).toContain('nobody can use it');
    expect(r.text).toContain('expires in 90 days');
    expect(r.text).toMatch(new RegExp(`run on Xps:\\s+node '.*scripts/wt-scoped-token\\.js' revoke --id ${id}`));
    expect(fs.readdirSync(w.lay().tokens)).toEqual([]);
  });

  test('29: while a start or another install holds the lock, nothing is asked', async () => {
    const w = await fresh();
    fs.writeFileSync(w.lay().lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const r = await install(w);
    expect(r.code, r.text).toBe(1);
    expect(r.text).toContain('another start or install is running');
    expect(w.xps.calls).toEqual([]);
    expect(fs.existsSync(w.lay().lock)).toBe(true);
    fs.rmSync(w.lay().lock);
    expect((await install(w)).code).toBe(0);
    expect(fs.existsSync(w.lay().lock)).toBe(false);
  });
});

// ---------------------------------------------------------------- #820: Azure DevOps reads

test.describe('Azure DevOps reads that are off are said (#820)', () => {
  const OFF = 'Azure DevOps reads are off: bridge.json has no "ado.command"';

  test('install, check, start and status all say it, and none of them refuses for it', async () => {
    const w = await makeWorld(['Home']);
    for (const verb of ['install', 'check', 'status', 'start']) {
      const r = await w.cli([verb]);
      expect(r.code, `${verb}: ${r.text}`).toBe(0);
      expect(r.text, verb).toContain(OFF);
    }
    expect((await w.cli(['status'])).data.ado).toEqual({ mode: 'card', reads: false });
  });

  test('with a command they are on; one that names a file this machine does not have is said', async () => {
    const w = await makeWorld(['Home']);
    const config = (args) => w.writeConfig(w.home, { servers: [{ name: 'Home', url: w.home.url }], ado: { command: process.execPath, args } });
    config([path.join(ROOT, 'scripts', 'duet-bridge.js')]);
    const on = await w.cli(['status']);
    expect(on.text).toContain('Azure DevOps: reads on, mode card');
    expect(on.data.ado).toEqual({ mode: 'card', reads: true });
    // `/c` is an option, not a file that is missing
    w.writeConfig(w.home, { servers: [{ name: 'Home', url: w.home.url }], ado: { command: 'cmd', args: ['/c', 'npx', '-y', '@azure-devops/mcp', 'org'] } });
    expect((await w.cli(['status'])).data.ado).toEqual({ mode: 'card', reads: true });
    config([path.join(w.dir, 'not-here.js')]);
    const gone = await w.cli(['check']);
    expect(gone.code, gone.text).toBe(0);
    expect(gone.text).toContain('Azure DevOps reads will not work: "ado" in bridge.json names a file that is not on this machine');
  });
});
