#!/usr/bin/env node
'use strict';
// The wt-mcp dev loop: edit scripts/wt-mcp.js, lib/wt-mcp-server.js or lib/wt-mcp-tools.js, run ONE command, and the
// Duet bridge (the session an MCP client drives over Remote Control) runs the new code.
//
//   node scripts/wt-mcp-dev.js --bridge <the bridge folder>   specs, smoke, then restart the bridge
//   node scripts/wt-mcp-dev.js --check                         specs + smoke only; the bridge is untouched
//   --force                                                    restart even while the bridge is mid-turn
//
// 1. specs  - tests/wt-mcp*.spec.js without the shared test server (scripts/wt-mcp-dev.playwright.config.js).
//             The block that needs the real test server is left to the full suite; step 2 covers the live server.
// 2. smoke  - spawns wt-mcp.js exactly as <bridge>/mcp.json does (same env) and calls every tool read-only
//             against this machine's real server. Only counts are printed, never session content.
// 3. bridge - only if 1 and 2 passed: delete the bridge session and create it again from
//             <bridge>/start-command.txt (the MCP is spawned once, at claude startup).
// Any failure before step 3 aborts with the bridge untouched. The bridge folder holds the launch command and
// mcp.json; it is an argument (or WT_DUET_BRIDGE_DIR), never a path in this file.

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const api = require('./wt-api');
const T = require('../lib/wt-mcp-tools');

const SCRIPT = path.join(__dirname, 'wt-mcp.js');
const CONFIG = path.join(__dirname, 'wt-mcp-dev.playwright.config.js');
const SPECS = ['tests/wt-mcp-tools.spec.js', 'tests/wt-mcp.spec.js'];
const DEFAULT_BRIDGE_NAME = 'Duet bridge';
const CALL_TIMEOUT_MS = 30000;
const IDLE_WAIT_MS = 90000;

class Abort extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (p) => path.resolve(String(p || '')).toLowerCase();

function parseArgs(argv) {
  const o = { bridge: process.env.WT_DUET_BRIDGE_DIR || null, check: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bridge') o.bridge = argv[++i];
    else if (a === '--check') o.check = true;
    else if (a === '--force') o.force = true;
    else throw new Abort(`unknown argument ${a} (use --bridge <dir>, --check, --force)`);
  }
  if (!o.check && !o.bridge) throw new Abort('give --bridge <the bridge folder> (or WT_DUET_BRIDGE_DIR), or --check to leave the bridge alone');
  return o;
}

/** The `wt` entry of <bridge>/mcp.json: what the bridge really spawns. null without a bridge folder. */
function bridgeWtEntry(bridge) {
  if (!bridge) return null;
  const j = api.readJson(path.join(bridge, 'mcp.json'));
  const wt = j && j.mcpServers && j.mcpServers.wt;
  if (!wt) throw new Abort(`${path.join(bridge, 'mcp.json')} has no mcpServers.wt entry`);
  return wt;
}

// ---------------------------------------------------------------- 1. specs

function runSpecs() {
  const cli = require.resolve('@playwright/test/cli');
  const r = spawnSync(process.execPath, [cli, 'test', '-c', CONFIG, ...SPECS, '--grep-invert', 'real test server', '--reporter=line'],
    { cwd: api.ROOT, encoding: 'utf8', windowsHide: true, timeout: 180000 });
  const lines = `${r.stdout || ''}${r.stderr || ''}`.split(/\r?\n/);
  if (r.status !== 0) throw new Abort(`the specs failed (exit ${r.status}):\n${lines.slice(-40).join('\n')}`);
  return lines.filter((l) => /\b\d+ (passed|failed|skipped)\b/.test(l)).map((l) => l.trim()).join(', ');
}

// ---------------------------------------------------------------- 2. smoke

/** wt-mcp.js as a child speaking newline-delimited JSON-RPC over stdio. */
function startMcp(env) {
  const child = spawn(process.execPath, [SCRIPT], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const waiters = new Map();
  let buf = '';
  let stderr = '';
  let next = 1;
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!l.trim()) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      const w = waiters.get(m.id);
      if (w) { waiters.delete(m.id); w(m); }
    }
  });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const ask = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Abort(`${method} got no answer in ${CALL_TIMEOUT_MS / 1000} s${stderr ? `; stderr: ${stderr.slice(0, 300)}` : ''}`)); }, CALL_TIMEOUT_MS);
    waiters.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const stop = async () => {
    try { child.stdin.end(); } catch { /* already closed */ }
    const code = await Promise.race([exited, sleep(5000).then(() => 'timeout')]);
    if (code === 'timeout') child.kill();   // our own child: the PID we spawned
  };
  return { ask, stop };
}

async function runSmoke(wt) {
  const env = { ...process.env, ...((wt && wt.env) || {}) };
  const mcp = startMcp(env);
  const report = [];
  const tool = async (name, args, check) => {   // pushes its line at call time; rounds below run in parallel
    const t0 = Date.now();
    const m = await mcp.ask('tools/call', { name, arguments: args });
    if (m.error) throw new Abort(`${name}: protocol error ${m.error.code} ${m.error.message}`);
    const text = (m.result && m.result.content && m.result.content[0] && m.result.content[0].text) || '';
    if (m.result.isError) throw new Abort(`${name} returned an error: ${text.slice(0, 300)}`);
    if (!text) throw new Abort(`${name} returned no text`);
    if (check) check(text);
    report.push(`${name} ${text.length} chars ${Date.now() - t0} ms`);
    return text;
  };
  try {
    const init = await mcp.ask('initialize', { protocolVersion: T.PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 'wt-mcp-dev', version: '0' } });
    const v = init.result && init.result.serverInfo && init.result.serverInfo.version;
    if (v !== T.WT_MCP_VERSION) throw new Abort(`serverInfo.version is ${v}, expected ${T.WT_MCP_VERSION}`);
    const list = await mcp.ask('tools/list', {});
    const names = ((list.result && list.result.tools) || []).map((t) => t.name).join(',');
    const want = T.TOOLS.map((t) => t.name).join(',');
    if (names !== want) throw new Abort(`tools/list is ${names}, expected ${want}`);

    // Two rounds of parallel calls: one cluster read can take seconds when a peer is offline.
    const [sessions] = await Promise.all([
      tool('wt_sessions', {}, (text) => {
        if (text.split('\n')[0] !== `wt-mcp ${T.WT_MCP_VERSION}`) throw new Abort('wt_sessions does not start with the version line');
      }),
      tool('wt_sessions', { status: 'needs-you' }),
      tool('wt_wait', { ids: [crypto.randomUUID()], until: 'gone', timeoutSec: 10 }, (text) => {
        if (!/already gone/.test(text)) throw new Abort('wt_wait on an unknown full id did not answer "already gone"');
      }),
    ]);
    const id = (/^\S+ ([0-9a-f]{8}) \S+ "/m.exec(sessions) || [])[1];
    if (!id) throw new Abort('wt_sessions listed no session to read (is the server up and the token valid?)');
    await Promise.all([
      tool('wt_session', { id }),
      tool('wt_read', { id, what: 'transcript', limit: 2 }),
      tool('wt_read', { id, what: 'terminal', limit: 200 }),
    ]);
  } finally {
    await mcp.stop();
  }
  return `${T.WT_MCP_VERSION} | ${report.join(' | ')}`;
}

// ---------------------------------------------------------------- 3. the bridge

/** The first non-comment line of start-command.txt. */
function launchCommand(bridge) {
  const file = path.join(bridge, 'start-command.txt');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw new Abort(`cannot read ${file}`); }
  const cmd = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  if (!cmd) throw new Abort(`${file} holds no command`);
  return cmd;
}

async function restartBridge(bridge, force) {
  const t = api.target();
  const bridgeCwd = norm(bridge);
  const sessions = async () => {
    const r = await api.call(t, 'GET', '/api/sessions');
    if (r.status !== 200 || !Array.isArray(r.json)) throw new Abort(`GET /api/sessions answered ${r.status}`);
    return r.json;
  };
  // The bridge is the session whose folder is the bridge folder (its name is the owner's to change).
  const old = (await sessions()).filter((s) => norm(s.cwd) === bridgeCwd);
  if (old.length > 1) throw new Abort(`${old.length} sessions run in the bridge folder: close the extras first`);
  const command = launchCommand(bridge);
  if (old.length === 1 && !force) {
    const until = Date.now() + IDLE_WAIT_MS;
    let cur = old[0];
    while (cur && cur.status === 'working' && Date.now() < until) {
      await sleep(3000);
      cur = (await sessions()).find((s) => s.id === old[0].id);
    }
    if (cur && cur.status === 'working') throw new Abort(`the bridge is mid-turn (answering a question); not restarted. Run again later or pass --force`);
  }
  const name = old.length ? old[0].name : DEFAULT_BRIDGE_NAME;
  if (old.length) {
    const d = await api.call(t, 'DELETE', `/api/sessions/${old[0].id}`);
    if (d.status >= 300) throw new Error(`DELETE of the old bridge answered ${d.status}`);
  }
  const c = await api.call(t, 'POST', '/api/sessions', { name, cwd: path.resolve(bridge), favorite: true, autoCommand: command });
  const id = c.json && c.json.id;
  if (c.status >= 300 || !id) throw new Error(`creating the bridge answered ${c.status} ${JSON.stringify(c.json).slice(0, 200)}: the old one is deleted, create it by hand`);
  const p = await api.call(t, 'PATCH', `/api/sessions/${id}/brief`, { optOut: true });
  if (p.status >= 300) console.error(`warning: dashboard opt-out answered ${p.status}`);
  // Informational: the MCP is spawned at claude startup, so a live row means the new code is running.
  let status = 'not listed';
  for (let i = 0; i < 20; i++) {
    const row = (await sessions()).find((s) => s.id === id);
    if (row) { status = row.agentReady === false ? 'starting' : row.status; if (row.agentReady !== false) break; }
    await sleep(2000);
  }
  return `restarted as ${id.slice(0, 8)} "${name}" (${status})${old.length ? `, was ${old[0].id.slice(0, 8)}` : ''}; it runs wt-mcp ${T.WT_MCP_VERSION}`;
}

// ---------------------------------------------------------------- main

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const wt = bridgeWtEntry(o.bridge);
  if (wt && wt.env) for (const [k, v] of Object.entries(wt.env)) if (process.env[k] === undefined) process.env[k] = v;   // the same tokens file the bridge uses
  if (wt) {
    const ran = (wt.args || [])[0];
    if (!ran || norm(ran) !== norm(SCRIPT)) {
      const msg = `${path.join(o.bridge, 'mcp.json')} runs ${ran}, not ${SCRIPT}: the bridge would not run the code tested here`;
      if (o.check) console.error(`warning: ${msg}`); else throw new Abort(msg);
    }
  }
  console.log(`[1/3] specs   ${runSpecs()}`);
  console.log(`[2/3] smoke   ${await runSmoke(wt)}`);
  if (o.check) return console.log('[3/3] bridge  untouched (--check)');
  return console.log(`[3/3] bridge  ${await restartBridge(o.bridge, o.force)}`);
}

main().catch((e) => {
  console.error(e instanceof Abort ? `\nABORT: ${e.message}\nThe bridge was not touched.` : `\nFAILED: ${e && e.stack || e}`);
  process.exitCode = 1;
});
