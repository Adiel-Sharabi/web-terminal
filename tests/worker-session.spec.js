// @ts-check
// Phase 3: Session management RPCs via worker
//
// These tests spawn pty-worker.js as a child process with an isolated pipe path
// and a temp directory for sessions.json/scrollback/. They verify the session
// management surface that server.js will use over IPC.

const { test, expect } = require('@playwright/test');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const ipc = require('../lib/ipc');
const { claudeProjectDirName } = require('../lib/transcript');
const { connectClient, rpc, stopWorker } = require('./worker-ipc');   // #262 - one owner for the budget

function workerPipePath() {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\wt-worker-test-${crypto.randomUUID()}`
    : `/tmp/wt-worker-test-${crypto.randomUUID()}.sock`;
}

function makeTempDataDir() {
  const dir = path.join(os.tmpdir(), 'wt-worker-data-' + crypto.randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'scrollback'), { recursive: true });
  return dir;
}

function rmRf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

/** Spawn pty-worker.js with an isolated pipe + data dir. Returns { proc, stop() }. */
function spawnWorker(pipePath, dataDir, extraEnv = {}) {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'pty-worker.js')], {
    env: {
      ...process.env,
      WT_TEST: '1',
      WT_WORKER_PIPE: pipePath,
      WT_WORKER_DATA_DIR: dataDir,
      WT_WORKER_QUIET: '1',
      WT_PERSIST_SCROLLBACK: '1',
      WT_WORKER_NO_DEFAULT: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '', stderr = '';
  proc.stdout.on('data', d => { stdout += d.toString(); });
  proc.stderr.on('data', d => { stderr += d.toString(); });
  return {
    proc,
    getStdout: () => stdout,
    getStderr: () => stderr,
    stop: () => stopWorker(proc),
  };
}

/** Collect events from the worker for a period of time. */
function collectEvents(client, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('frame', onFrame);
      reject(new Error(`timed out waiting for event`));
    }, timeoutMs);
    function onFrame(frame) {
      if (frame.type !== ipc.TYPE_JSON) return;
      let msg;
      try { msg = JSON.parse(frame.payload.toString('utf8')); } catch { return; }
      if (msg.event && predicate(msg)) {
        clearTimeout(timer);
        client.off('frame', onFrame);
        resolve(msg);
      }
    }
    client.on('frame', onFrame);
  });
}

test.describe('pty-worker session RPCs', () => {
  test('createSession returns {id,name}; listSessions shows it', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir);
    try {
      const client = await connectClient(pipe);
      const { id, name } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'test-create', autoCommand: '',
      });
      expect(id).toBeTruthy();
      expect(name).toBe('test-create');

      const { sessions } = await rpc(client, 'listSessions');
      expect(Array.isArray(sessions)).toBe(true);
      const found = sessions.find(s => s.id === id);
      expect(found).toBeTruthy();
      expect(found.name).toBe('test-create');

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  // #669 - node-pty reports an exit only once the console's output pipe closes: ~3 s after spawn at the
  // earliest, and on the CI runners sometimes never. A kill that waited for it left a session neither
  // live nor closed: no closed record, its leases never released.
  test('killSession reports sessionExited itself, before its reply and only once; a shell that exits by itself still reports', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir, { WT_WORKER_QUIET: '' }); // its log says when node-pty reported
    try {
      const client = await connectClient(pipe);
      const events = [];
      client.on('frame', (frame) => {
        if (frame.type !== ipc.TYPE_JSON) return;
        const msg = JSON.parse(frame.payload.toString('utf8'));
        if (msg.event === 'sessionExited') events.push(msg.params);
      });
      const of = (id) => events.filter((e) => e.id === id);
      const CONV = '0f0e0d0c-1111-2222-3333-444455556666';
      const killed = await rpc(client, 'createSession', { cwd: dataDir, name: 'killed', autoCommand: `claude --resume ${CONV}` });
      const own = await rpc(client, 'createSession', { cwd: dataDir, name: 'own-exit', autoCommand: '' });

      // Killed inside the console's startup (~3 s), when node-pty's own exit is still seconds away.
      expect(await rpc(client, 'killSession', { id: killed.id })).toEqual({ ok: true });
      expect(of(killed.id)).toEqual([{ id: killed.id, claudeSessionId: CONV }]);

      client.send(ipc.encodePtyIn(own.id, Buffer.from('exit\r', 'utf8')));
      await expect.poll(() => of(own.id).length, { timeout: 20000 }).toBe(1);
      // node-pty reports the killed one too, later (or never - the bug): it must not be told twice.
      const late = Date.now() + 6000;
      while (Date.now() < late && !worker.getStdout().includes(`session ${killed.id} shell exited`)) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 200));
      expect(of(killed.id)).toHaveLength(1);
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  // #669 - the end is now reported while the process is still going away, and what it prints then
  // must not be read: an "API Error" in it pushed an alert for a session that was already closed.
  test('a killed session says nothing after sessionExited, whatever its shell still prints', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir);
    try {
      const client = await connectClient(pipe);
      const printing = new Set();
      const ended = new Set();
      let late = 0;
      client.on('frame', (frame) => {
        if (frame.type === ipc.TYPE_PTY_OUT) {
          const { sessionId, data } = ipc.parsePtyFrame(frame);
          if (ended.has(sessionId)) late++;
          else if (data.includes('tick-7')) printing.add(sessionId); // the loop's output, not its echo
          return;
        }
        if (frame.type !== ipc.TYPE_JSON) return;
        const msg = JSON.parse(frame.payload.toString('utf8'));
        if (msg.event === 'sessionExited') ended.add(msg.params.id);
      });
      // Printing flat out, three at once: a quiet shell often has nothing left to deliver after its kill.
      const ids = [];
      for (let i = 0; i < 3; i++) {
        const { id } = await rpc(client, 'createSession', { cwd: dataDir, name: `loud-${i}`, autoCommand: '' });
        await rpc(client, 'attachSession', { id, scrollbackLimit: 1024 });
        client.send(ipc.encodePtyIn(id, Buffer.from('while :; do echo tick-$((3+4)); done\r', 'utf8')));
        ids.push(id);
      }
      await expect.poll(() => printing.size, { timeout: 20000 }).toBe(ids.length);
      for (const id of ids) await rpc(client, 'killSession', { id });
      await new Promise((r) => setTimeout(r, 2000));
      expect(late).toBe(0);
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('getScrollback eventually shows shell output', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir);
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'test-scrollback', autoCommand: '',
      });

      // Poll scrollback until it contains something (shell prompt).
      let sawOutput = false;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const { data } = await rpc(client, 'getScrollback', { id, limit: 1024 * 1024 });
        if (data && data.length > 0) {
          sawOutput = true;
          break;
        }
        await new Promise(r => setTimeout(r, 200));
      }
      expect(sawOutput).toBe(true);

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('renameSession changes name', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir);
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'original', autoCommand: '',
      });

      await rpc(client, 'renameSession', { id, name: 'renamed' });
      const { sessions } = await rpc(client, 'listSessions');
      const found = sessions.find(s => s.id === id);
      expect(found.name).toBe('renamed');

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('a rename keeps the conversation id the session\'s own hook gave, not the newest one in a folder it shares', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const home = makeTempDataDir();
    const cwd = makeTempDataDir();
    const mine = crypto.randomUUID();
    const other = crypto.randomUUID();
    const projects = path.join(home, '.claude', 'projects', claudeProjectDirName(cwd));
    fs.mkdirSync(projects, { recursive: true });
    fs.writeFileSync(path.join(projects, `${mine}.jsonl`), '{}\n');
    fs.writeFileSync(path.join(projects, `${other}.jsonl`), '{}\n');
    fs.utimesSync(path.join(projects, `${mine}.jsonl`), new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    const worker = spawnWorker(pipe, dataDir, { USERPROFILE: home, HOME: home });
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', { cwd, name: 'worker', autoCommand: 'echo claude', agent: 'claude' });
      await rpc(client, 'hookEvent', { sessionId: id, id, event: 'UserPromptSubmit', claudeSessionId: mine, body: { prompt: 'work' } });
      await rpc(client, 'renameSession', { id, name: 'worker #24815' });
      expect(await rpc(client, 'getSession', { id })).toMatchObject({ name: 'worker #24815', claudeSessionId: mine });
      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      for (const d of [dataDir, home, cwd]) rmRf(d);
    }
  });

  test('updateSessionAutoCommand updates autoCommand', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir);
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'auto-cmd', autoCommand: 'initial',
      });

      const { autoCommand } = await rpc(client, 'updateSessionAutoCommand', {
        id, autoCommand: 'updated-cmd',
      });
      expect(autoCommand).toBe('updated-cmd');

      const { sessions } = await rpc(client, 'listSessions');
      const found = sessions.find(s => s.id === id);
      expect(found.autoCommand).toBe('updated-cmd');

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('killSession removes session from list', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir);
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'to-kill', autoCommand: '',
      });

      await rpc(client, 'killSession', { id });

      // Poll briefly — worker may clean up asynchronously via term.onExit.
      let stillPresent = true;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const { sessions } = await rpc(client, 'listSessions');
        if (!sessions.find(s => s.id === id)) { stillPresent = false; break; }
        await new Promise(r => setTimeout(r, 100));
      }
      expect(stillPresent).toBe(false);

      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('hookEvent UserPromptSubmit sets status to working', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir);
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'hook-work', autoCommand: '',
      });

      const { status } = await rpc(client, 'hookEvent', { id, event: 'UserPromptSubmit' });
      expect(status).toBe('working');

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('hookEvent Stop sets status to idle — debounced (#61: the flip lives in the worker)', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    // Stop is held briefly so a Stop *between* agentic turns never flashes "stopped".
    // The debounce moved out of server.js into the worker, which owns status and is
    // the only component that can see whether subagents are still in flight.
    const worker = spawnWorker(pipe, dataDir, { WT_HOOK_STOP_DEBOUNCE_MS: '80' });
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'hook-stop', autoCommand: '',
      });

      await rpc(client, 'hookEvent', { id, event: 'UserPromptSubmit' });
      // The RPC answers with the status right now — the flip is still pending.
      const { status } = await rpc(client, 'hookEvent', { id, event: 'Stop' });
      expect(status).toBe('working');

      await new Promise(r => setTimeout(r, 400));
      const after = await rpc(client, 'getSession', { id });
      expect(after.status).toBe('idle');

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('a working event inside the debounce window cancels the idle flip (#61)', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();
    const worker = spawnWorker(pipe, dataDir, { WT_HOOK_STOP_DEBOUNCE_MS: '250' });
    try {
      const client = await connectClient(pipe);
      const { id } = await rpc(client, 'createSession', {
        cwd: os.tmpdir(), name: 'hook-stop-cancel', autoCommand: '',
      });

      await rpc(client, 'hookEvent', { id, event: 'UserPromptSubmit' });
      await rpc(client, 'hookEvent', { id, event: 'Stop' });
      // The next agentic turn starts before the window closes — no idle flash.
      await rpc(client, 'hookEvent', { id, event: 'PreToolUse' });

      await new Promise(r => setTimeout(r, 500));
      const after = await rpc(client, 'getSession', { id });
      expect(after.status).toBe('working');

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('session configs persist across worker restarts', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();

    // First worker: create a session and gracefully shut down so sessions.json is saved.
    let worker = spawnWorker(pipe, dataDir);
    let client = await connectClient(pipe);
    const { id } = await rpc(client, 'createSession', {
      cwd: os.tmpdir(), name: 'persist-me', autoCommand: '',
    });
    // Flush state so sessions.json is written even if Windows kill skips handlers.
    await rpc(client, 'flushState');
    await client.close();
    await worker.stop();

    // sessions.json should exist in the data dir with our session
    const sessionsFile = path.join(dataDir, 'sessions.json');
    expect(fs.existsSync(sessionsFile)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
    expect(saved.find(s => s.id === id)).toBeTruthy();

    // Second worker: should restore the session automatically on startup.
    const pipe2 = workerPipePath();
    worker = spawnWorker(pipe2, dataDir);
    try {
      client = await connectClient(pipe2);
      // Give it a moment to restore
      let restored = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const { sessions } = await rpc(client, 'listSessions');
        if (sessions.find(s => s.id === id && s.name === 'persist-me')) { restored = true; break; }
        await new Promise(r => setTimeout(r, 100));
      }
      expect(restored).toBe(true);

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });

  test('scrollback persists across worker restarts', async () => {
    const pipe = workerPipePath();
    const dataDir = makeTempDataDir();

    let worker = spawnWorker(pipe, dataDir);
    let client = await connectClient(pipe);
    const { id } = await rpc(client, 'createSession', {
      cwd: os.tmpdir(), name: 'scrollback-persist', autoCommand: '',
    });

    // Wait for shell to emit some output so there's something in the scrollback.
    const deadline1 = Date.now() + 10000;
    let baseline = '';
    while (Date.now() < deadline1) {
      const { data } = await rpc(client, 'getScrollback', { id, limit: 1024 * 1024 });
      if (data && data.length > 50) { baseline = data; break; }
      await new Promise(r => setTimeout(r, 200));
    }
    expect(baseline.length).toBeGreaterThan(0);

    // Flush state to disk before shutting down — on Windows, proc.kill is synchronous
    // and doesn't let signal handlers run.
    await rpc(client, 'flushState');

    await client.close();
    await worker.stop();

    // Scrollback file should exist
    const sbFile = path.join(dataDir, 'scrollback', id + '.json');
    expect(fs.existsSync(sbFile)).toBe(true);

    // Restart worker on a fresh pipe, confirm the session's scrollback was preserved.
    const pipe2 = workerPipePath();
    worker = spawnWorker(pipe2, dataDir);
    try {
      client = await connectClient(pipe2);
      let restoredData = '';
      const deadline2 = Date.now() + 5000;
      while (Date.now() < deadline2) {
        const { sessions } = await rpc(client, 'listSessions');
        if (sessions.find(s => s.id === id)) {
          const { data } = await rpc(client, 'getScrollback', { id, limit: 1024 * 1024 });
          if (data && data.length > 0) { restoredData = data; break; }
        }
        await new Promise(r => setTimeout(r, 100));
      }
      expect(restoredData.length).toBeGreaterThan(0);

      await rpc(client, 'killSession', { id });
      await client.close();
    } finally {
      await worker.stop();
      rmRf(dataDir);
    }
  });
});
