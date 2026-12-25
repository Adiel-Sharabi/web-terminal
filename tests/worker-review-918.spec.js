// @ts-check
// Faults found by reading pty-worker.js and its pipe (#918, #920, #922, #924, #926), each driven
// through the real worker, monitor-free, on a private pipe and data folder.
const { test, expect } = require('@playwright/test');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ipc = require('../lib/ipc');
const { WorkerClient } = require('../lib/worker-client');
const { rotateLog } = require('../lib/log-rotate');
const { isTerminalReply } = require('../lib/submit-frames');
const store = require('../lib/session-store');
const { resolveRestoreRunCommand } = require('../lib/restore-command');
const { connectClient, rpc, stopWorker } = require('./worker-ipc');

const ESC = String.fromCodePoint(27);
const DAY = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newPipe = () => (process.platform === 'win32' ? '\\\\.\\pipe\\' : '/tmp/') + 'wt-worker-test-' + crypto.randomUUID();
const record = (name, cwd) => ({ id: crypto.randomUUID(), name, cwd, autoCommand: '', agent: null, claudeSessionId: null });

let dir, procs, servers;
test.beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-review-')); procs = []; servers = []; });
test.afterEach(async () => {
  for (const p of procs) if (p.exitCode === null) await stopWorker(p);
  for (const s of servers) s.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const listFile = () => path.join(dir, 'sessions.json');
const names = () => JSON.parse(fs.readFileSync(listFile(), 'utf8')).map((s) => s.name);
function start(pipe, env = {}) {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'pty-worker.js')], {
    env: { ...process.env, WT_TEST: '1', WT_WORKER_PIPE: pipe, WT_WORKER_DATA_DIR: dir, WT_WORKER_NO_DEFAULT: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  proc.stdout.resume(); proc.stderr.resume();
  procs.push(proc);
  return proc;
}

test.describe('#918 the saved session list', () => {
  test('a second worker that cannot take the pipe leaves the list alone', async () => {
    const pipe = newPipe();
    start(pipe);
    const c = await connectClient(pipe);
    await rpc(c, 'createSession', { cwd: dir, name: 'one' });
    await rpc(c, 'createSession', { cwd: dir, name: 'two' });
    const second = start(pipe);
    expect(await new Promise((r) => second.on('exit', r))).toBe(1);
    expect(names()).toEqual(['one', 'two']);
    c.close();
  });

  test('a session that cannot be restored keeps its record, the others start', async () => {
    fs.writeFileSync(listFile(), JSON.stringify([record('a', dir), record('gone', path.join(dir, 'nowhere')), record('b', dir)]));
    const pipe = newPipe();
    start(pipe);
    const c = await connectClient(pipe);
    await expect.poll(async () => (await rpc(c, 'listSessions')).sessions.map((s) => s.name)).toEqual(['a', 'b']);
    await rpc(c, 'createSession', { cwd: dir, name: 'later' }); // a later save keeps it too
    expect(names()).toEqual(['a', 'b', 'later', 'gone']);
    c.close();
  });

  test('an unreadable list is put aside, never written over', async () => {
    fs.writeFileSync(listFile(), '[{"id":"x","na');
    const pipe = newPipe();
    start(pipe);
    const c = await connectClient(pipe);
    await rpc(c, 'createSession', { cwd: dir, name: 'new' });
    const aside = fs.readdirSync(dir).filter((f) => f.startsWith('sessions.json.unreadable-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, aside[0]), 'utf8')).toBe('[{"id":"x","na');
    expect(names()).toEqual(['new']);
    c.close();
  });

  test('a bad list that cannot be moved is not to be saved over', () => {
    const rename = fs.renameSync;
    fs.writeFileSync(listFile(), 'zeros');
    fs.renameSync = () => { throw new Error('EPERM'); };
    try { expect(store.loadSessionList(listFile())).toMatchObject({ sessions: [], safeToSave: false }); } finally { fs.renameSync = rename; }
    expect(store.loadSessionList(path.join(dir, 'absent.json'))).toEqual({ sessions: [], safeToSave: true });
  });

  // Another process holds the file with no sharing, as a scanner or a backup does.
  async function lock() {
    const ps = path.join(process.env.SystemRoot || '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const holder = spawn(ps, ['-NoProfile', '-Command', "$f = [IO.File]::Open($env:LOCK_FILE, 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $f.Close()"],
      { env: { ...process.env, LOCK_FILE: listFile() }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('exit', () => reject(new Error('the lock was not taken'))); });
    return () => new Promise((r) => { holder.removeAllListeners('exit'); holder.once('exit', r); holder.stdin.end('\n'); });
  }

  test('a list locked for a moment is waited for and restored', async () => {
    test.skip(process.platform !== 'win32', 'a Windows sharing lock');
    fs.writeFileSync(listFile(), JSON.stringify([record('a', dir)]));
    const release = await lock();
    const pipe = newPipe();
    start(pipe);
    const c = await connectClient(pipe);
    setTimeout(release, 1000);
    expect((await rpc(c, 'listSessions')).sessions.map((s) => s.name)).toEqual(['a']);
    expect(fs.readdirSync(dir).filter((f) => f.includes('unreadable'))).toEqual([]);
    c.close();
  });

  test('a list still locked after the wait is not written over, and saving resumes once it is free', async () => {
    test.skip(process.platform !== 'win32', 'a Windows sharing lock');
    const old = JSON.stringify([record('a', dir)]);
    fs.writeFileSync(listFile(), old);
    const release = await lock();
    const pipe = newPipe();
    start(pipe);
    const c = await connectClient(pipe);
    await rpc(c, 'createSession', { cwd: dir, name: 'while locked' }); // answered after the 5 s wait
    await release();
    expect(fs.readFileSync(listFile(), 'utf8')).toBe(old);
    await rpc(c, 'createSession', { cwd: dir, name: 'after' });
    expect(names()).toEqual(['while locked', 'after']);
    const aside = fs.readdirSync(dir).filter((f) => f.includes('unreadable'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, aside[0]), 'utf8')).toBe(old);
    c.close();
  });

  test('a broken entry does not stop the others, and a wrong conversation id is dropped (#924)', async () => {
    fs.writeFileSync(listFile(), JSON.stringify([null, { ...record('a', dir), claudeSessionId: '--da' }]));
    const pipe = newPipe();
    start(pipe);
    const c = await connectClient(pipe);
    expect((await rpc(c, 'listSessions')).sessions.map((s) => [s.name, s.claudeSessionId])).toEqual([['a', null]]);
    c.close();
  });

  test('a write that cannot be renamed into place still lands, and leaves no temp file', () => {
    const rename = fs.renameSync;
    fs.renameSync = () => { throw new Error('EPERM'); };
    try { store.saveSessionList(listFile(), [{ name: 'x' }]); } finally { fs.renameSync = rename; }
    expect(names()).toEqual(['x']);
    expect(fs.readdirSync(dir)).toEqual(['sessions.json']);
  });

  test('a failed restore is given up after 30 days, counted from the first failure', () => {
    const now = Date.now();
    expect(store.unrestoredRecord({ id: 'x' }, now)).toEqual({ id: 'x', restoreFailedAt: now });
    expect(store.unrestoredRecord({ id: 'x', restoreFailedAt: now - 29 * DAY }, now)).toEqual({ id: 'x', restoreFailedAt: now - 29 * DAY });
    expect(store.unrestoredRecord({ id: 'x', restoreFailedAt: now - 31 * DAY }, now)).toBe(null);
  });
});

test('#920 the worker starts when its readline file cannot be written', async () => {
  const pipe = newPipe();
  start(pipe, { WT_INPUTRC_FILE: path.join(dir, 'no-such-folder', 'inputrc') });
  const c = await connectClient(pipe);
  expect((await rpc(c, 'ping')).ok).toBe(true);
  c.close();
});

test.describe('#922 a rename during start-up', () => {
  const COMPOSER = String.fromCodePoint(0x276f, 0xa0);
  const SETTLED = ESC + '[>0q' + ESC + '[?u'; // as in worker-agent-ready.spec.js
  let c;
  const writes = async (id) => (await rpc(c, '__testGetWrites', { id })).writes.map((w) => (typeof w === 'string' ? w : Buffer.from(w.data).toString('utf8')));
  const renames = async (id) => (await writes(id)).filter((w) => w.startsWith('/rename'));
  const one = async (id) => (await rpc(c, 'listSessions')).sessions.find((s) => s.id === id);
  async function starting(env) {
    const pipe = newPipe();
    start(pipe, env);
    c = await connectClient(pipe);
    const { id, agentReady } = await rpc(c, 'createSession', { cwd: dir, name: 'n', agent: 'claude', autoCommand: 'echo claude' });
    expect(agentReady).toBe(false);
    await rpc(c, 'renameSession', { id, name: 'First' });
    await rpc(c, 'renameSession', { id, name: 'Second' });
    await expect.poll(async () => (await writes(id)).join('').includes('echo claude'), { timeout: 10000 }).toBe(true);
    expect(await renames(id)).toEqual([]);
    return id;
  }
  test.afterEach(() => c.close());

  test('the latest name is typed when the composer is up, and leaves it untouched', async () => {
    const id = await starting({});
    await rpc(c, '__testInjectOutput', { id, data: COMPOSER });
    expect(await renames(id)).toEqual([]); // drawn, not settled (#404)
    await rpc(c, '__testInjectOutput', { id, data: SETTLED });
    await sleep(600);
    expect((await writes(id)).slice(-2)).toEqual(['/rename Second', '\r']);
    expect((await one(id)).composerUp).toBe(true); // #844 - nobody has used it
    // Two at once: the second waits behind the first one's Enter, and both are still ours.
    await rpc(c, 'renameSession', { id, name: 'A' });
    await rpc(c, 'renameSession', { id, name: 'B' });
    await sleep(1200);
    expect((await writes(id)).slice(-4)).toEqual(['/rename A', '\r', '/rename B', '\r']);
    expect((await one(id)).composerUp).toBe(true);
  });

  test('ready by a hook of a turn already running: never typed, then or at its end', async () => {
    const id = await starting({ WT_HOOK_STOP_DEBOUNCE_MS: '20' });
    await rpc(c, 'hookEvent', { id, event: 'UserPromptSubmit', prompt: 'x' });
    await rpc(c, 'renameSession', { id, name: 'Third' });
    await rpc(c, 'hookEvent', { id, event: 'Stop' });
    await expect.poll(async () => (await one(id)).status).toBe('idle');
    await sleep(200);
    expect(await renames(id)).toEqual([]);
  });

  test('ready only by the fallback: no composer was seen, so nothing is typed', async () => {
    const id = await starting({ WT_READY_FALLBACK_MS: '7000' });
    await expect.poll(async () => (await one(id)).agentReady, { timeout: 12000 }).toBe(true);
    await rpc(c, 'renameSession', { id, name: 'After the fallback' }); // still nothing says Claude is there
    await sleep(200);
    expect(await renames(id)).toEqual([]);
  });
});

test('#924 only a whole conversation id counts after --resume', async () => {
  const pipe = newPipe();
  start(pipe);
  const c = await connectClient(pipe);
  const idOf = async (autoCommand) => (await rpc(c, '__testOwnClaudeSessionId', { cwd: path.join(dir, 'none'), autoCommand })).sessionId;
  const uuid = crypto.randomUUID();
  expect(await idOf(`claude --resume ${uuid} --verbose`)).toBe(uuid);
  expect(await idOf(`claude --resume "${uuid}"`)).toBe(uuid);
  expect(await idOf('claude --resume --dangerously-skip-permissions')).toBe(null);
  expect(await idOf('claude "why does --resume fail"')).toBe(null);
  c.close();
  // ...and a restore strips the bare flag without eating the one behind it.
  expect(resolveRestoreRunCommand({ autoCommand: 'claude --resume --dangerously-skip-permissions', claudeSessionId: uuid }))
    .toBe(`claude --dangerously-skip-permissions --resume ${uuid}`);
});

test.describe('#926 the pipe reports a closed connection once, and only when it matters', () => {
  async function serve(onConn) {
    const pipe = newPipe();
    const s = ipc.createServer(pipe, { authToken: null });
    servers.push(s);
    await s.listening();
    s.on('connection', (c) => { c.on('error', () => {}); onConn(c); });
    return pipe;
  }
  const answer = (c) => c.on('frame', (f) => c.send(ipc.encodeJson({ id: JSON.parse(f.payload).id, result: { ok: true } })));

  test('a connection dropped for its full queue still says close', async () => {
    let closes = 0;
    const pipe = await serve((c) => { c.on('close', () => closes++); c._maxInflight = 10; c.send(Buffer.alloc(100)); });
    const client = ipc.createClient(pipe, { authToken: null });
    client.on('error', () => {});
    await expect.poll(() => closes).toBe(1);
    client.close();
  });

  test('a corrupt frame ends the connection, so the loss is acted on', async () => {
    let exits = 0, live;
    const pipe = await serve((c) => { live = c; answer(c); });
    const w = new WorkerClient();
    w.onExit(() => exits++);
    await w.connect(pipe, { maxAttempts: 4, delayMs: 50 });
    live.send(Buffer.alloc(8)); // a frame of length 0
    await expect.poll(() => exits).toBe(1);
  });

  test('a first ping that times out is retried without running the exit handlers', async () => {
    let n = 0, exits = 0;
    let live;
    const pipe = await serve((c) => { live = c; if (++n > 1) answer(c); });
    const w = new WorkerClient();
    w.onExit(() => exits++);
    await w.connect(pipe, { maxAttempts: 4, delayMs: 50 });
    await sleep(200);
    expect({ n, exits, up: w.isConnected() }).toEqual({ n: 2, exits: 0, up: true });
    live.close(); // the real loss still ends the server
    await expect.poll(() => exits).toBe(1);
  });

  test('a worker that refuses the connection is retried too (#581)', async () => {
    let n = 0, exits = 0;
    const pipe = await serve((c) => { if (++n === 1) c.close(); else answer(c); });
    const w = new WorkerClient();
    w.onExit(() => exits++);
    await w.connect(pipe, { maxAttempts: 4, delayMs: 50 });
    expect({ n, exits, up: w.isConnected() }).toEqual({ n: 2, exits: 0, up: true });
    w.close();
  });
});

test('#929 log rotation shifts every file and keeps the newest ones', () => {
  const log = path.join(dir, 'x.log');
  for (const body of ['one', 'two', 'three', 'four']) { fs.writeFileSync(log, body); expect(rotateLog(log, 3, 3)).toBe(true); }
  expect(['.1', '.2', '.3'].map((s) => fs.readFileSync(log + s, 'utf8'))).toEqual(['four', 'three', 'two']);
  expect(fs.existsSync(log)).toBe(false);
  fs.writeFileSync(log, 'x');
  expect(rotateLog(log, 3, 3)).toBe(false);
});

test('#931 what counts as a terminal answering for itself', () => {
  for (const s of ['[I', '[O', '[12;40R', '[0n', '[?1;2c', '[>0;276;0c']) expect(isTerminalReply(Buffer.from(ESC + s, 'latin1')), s).toBe(true);
  for (const s of ['h', '\r', ESC, ESC + '[A', ESC + '[200~x' + ESC + '[201~', ESC + '[Ih', '']) expect(isTerminalReply(Buffer.from(s, 'latin1')), JSON.stringify(s)).toBe(false);
});
