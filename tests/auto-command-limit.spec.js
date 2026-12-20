// @ts-check
// A launch command over the limit is REFUSED by every writer, never stored cut (lib/auto-command.js).
// The Duet bridge's line lost its closing quote to a silent 500-character cut, and each cold restart
// typed the broken rest into bash: "syntax error near unexpected token `('".
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { connectClient, rpc, stopWorker } = require('./worker-ipc');
const { BASE, authCtx } = require('./test-helpers');
const { dispatcherConfig } = require('../lib/supervisor-cases');

const LIMIT = 500; // the contract, on purpose not imported
// The bridge's shape: a quoted text, then a flag that a cut would lose.
const command = (len) => { const head = 'echo "', tail = '" --remote-control'; return head + 'x'.repeat(len - head.length - tail.length) + tail; };

test('POST /api/sessions: over the limit is a 400 and creates nothing; exactly the limit is stored whole', async () => {
  const ctx = await authCtx();
  const ids = [];
  try {
    const rows = async () => (await ctx.get(`${BASE}/api/sessions`)).json();
    const make = async (autoCommand) => {
      const r = await ctx.post(`${BASE}/api/sessions`, { data: { name: `limit-${crypto.randomUUID()}`, autoCommand } });
      const body = await r.json();
      if (body.id) ids.push(body.id);
      return { status: r.status(), body };
    };
    const before = (await rows()).length;
    const over = await make(command(LIMIT + 1));
    expect(over.status).toBe(400);
    expect(over.body.error).toMatch(/501 characters; the limit is 500/);
    expect((await rows()).length).toBe(before);

    const fits = await make(command(LIMIT));
    expect(fits.status).toBe(200);
    expect((await rows()).find((s) => s.id === fits.body.id).autoCommand).toBe(command(LIMIT));
  } finally {
    for (const id of ids) await ctx.delete(`${BASE}/api/sessions/${id}`);
    await ctx.dispose();
  }
});

test('PATCH /api/sessions/:id: over the limit is a 400 that changes neither the command nor the name', async () => {
  const ctx = await authCtx();
  let id = null;
  try {
    const name = `limit-patch-${crypto.randomUUID()}`;
    id = (await (await ctx.post(`${BASE}/api/sessions`, { data: { name, autoCommand: 'echo first' } })).json()).id;
    const row = async () => (await (await ctx.get(`${BASE}/api/sessions`)).json()).find((s) => s.id === id);

    const over = await ctx.patch(`${BASE}/api/sessions/${id}`, { data: { name: 'renamed', autoCommand: command(LIMIT + 1) } });
    expect(over.status()).toBe(400);
    expect((await over.json()).error).toMatch(/the limit is 500/);
    expect(await row()).toMatchObject({ name, autoCommand: 'echo first' });

    const fits = await ctx.patch(`${BASE}/api/sessions/${id}`, { data: { autoCommand: command(LIMIT) } });
    expect(fits.status()).toBe(200);
    expect((await row()).autoCommand).toBe(command(LIMIT));
    const cleared = await ctx.patch(`${BASE}/api/sessions/${id}`, { data: { autoCommand: '' } });
    expect(cleared.status()).toBe(200);
    expect((await row()).autoCommand).toBe('');
  } finally {
    if (id) await ctx.delete(`${BASE}/api/sessions/${id}`);
    await ctx.dispose();
  }
});

test('the worker refuses it too: hand-offs and the dispatcher reach it without the route', async () => {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\wt-worker-test-${crypto.randomUUID()}` : `/tmp/wt-worker-test-${crypto.randomUUID()}.sock`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-worker-data-'));
  fs.mkdirSync(path.join(dataDir, 'scrollback'));
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'pty-worker.js')], {
    env: { ...process.env, WT_TEST: '1', WT_WORKER_PIPE: pipe, WT_WORKER_DATA_DIR: dataDir, WT_WORKER_QUIET: '1', WT_WORKER_NO_DEFAULT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let client = null;
  try {
    client = await connectClient(pipe);
    await expect(rpc(client, 'createSession', { cwd: dataDir, name: 'over', autoCommand: command(LIMIT + 1) })).rejects.toThrow(/the limit is 500/);
    expect((await rpc(client, 'listSessions')).sessions).toEqual([]);

    const { id } = await rpc(client, 'createSession', { cwd: dataDir, name: 'fits', autoCommand: command(LIMIT) });
    await expect(rpc(client, 'updateSessionAutoCommand', { id, autoCommand: command(LIMIT + 1) })).rejects.toThrow(/the limit is 500/);
    expect((await rpc(client, 'getSession', { id })).autoCommand).toBe(command(LIMIT));
  } finally {
    try { client && client.close(); } catch { /* already closed */ }
    await stopWorker(proc);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a configured dispatcher command is handed over whole, so the worker can refuse it', () => {
  const long = command(LIMIT + 50);
  expect(dispatcherConfig({ dispatcher: { autoCommand: long, model: false } }).autoCommand).toBe(long);
});
