// @ts-check
// #941: a push held for quiet hours must survive a reload of the web server (the worker stays),
// and is sent afterwards only if the session still calls for it.
const { test, expect, request: pwRequest } = require('@playwright/test');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ROOT, sleep, until, startServer, bearer } = require('./supervisor-rig');
const { connectClient, rpc, stopWorker } = require('./worker-ipc');
const held = require('../lib/quiet-held');

test.describe('#941 held pushes on disk (pure)', () => {
  const entry = (kind, extra = {}) => ({ id: 's1', kind, name: 'n', reason: 'r', att: { kind, cleared: false }, at: 1, ...extra });

  test('save and load round-trip; no held push leaves no file', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wt941-')), 'held.json');
    held.save(file, [entry('approval')]);
    expect(held.load(file)).toEqual([entry('approval')]);
    held.save(file, []);
    expect(fs.existsSync(file)).toBe(false);
    expect(held.load(file)).toEqual([]);
    fs.writeFileSync(file, '{not json');
    expect(held.load(file)).toEqual([]);
    fs.writeFileSync(file, JSON.stringify([null, entry('clear'), entry('idle', { att: { kind: 'idle', cleared: true } }),
      entry('idle', { id: 7 }), entry('idle')]));
    expect(held.load(file)).toEqual([entry('idle')]);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  test('a restored push holds only while the session still calls for it', () => {
    const holds = (kind, s) => held.stillHolds(entry(kind), s);
    expect(holds('approval', { status: 'waiting' })).toBe(true);
    expect(holds('approval', { status: 'working' })).toBe(false);
    expect(holds('idle', { status: 'idle' })).toBe(true);
    expect(holds('idle', { status: 'working' })).toBe(false);
    expect(holds('apierror', { status: 'idle', apiError: true })).toBe(true);
    expect(holds('apierror', { status: 'idle', apiError: false })).toBe(false);
    expect(holds('autoresume', { status: 'working' })).toBe(true);
    expect(holds('autoresume', { status: 'idle' })).toBe(false);
    expect(holds('autoresume', { status: 'active' })).toBe(false); // restored by a cold restart
    expect(holds('approval', undefined)).toBe(false); // the session is gone
  });
});

test.describe('#941 a reload while quiet', () => {
  test.setTimeout(120000);
  const port = 18360 + Math.floor(Math.random() * 30);
  const url = `http://127.0.0.1:${port}`;
  const token = crypto.randomBytes(32).toString('hex');
  const suffix = crypto.randomUUID().slice(0, 8);
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\wt-941-${suffix}` : `/tmp/wt-941-${suffix}.sock`;
  const ipcToken = crypto.randomBytes(32).toString('base64');
  let dir; let worker; let server; let ctx;

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt941-'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'alpha', publicUrl: url }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: 'spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(path.join(dataDir, 'scrollback'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    // The worker is this spec's own, so it outlives the web server as it does under monitor.js.
    worker = spawn(process.execPath, [path.join(ROOT, 'pty-worker.js')], {
      env: {
        ...process.env, WT_TEST: '1', WT_CONFIG_FILE: path.join(dir, 'config.json'), WT_WORKER_PIPE: pipe,
        WT_IPC_TOKEN: ipcToken, WT_WORKER_DATA_DIR: dataDir, WT_WORKER_QUIET: '1', WT_WORKER_NO_DEFAULT: '1',
      },
      stdio: 'ignore', windowsHide: true,
    });
  });
  test.afterAll(async () => {
    try { await ctx.dispose(); } catch { /* gone */ }
    try { await server.stop(); } catch { /* gone */ }
    if (worker) await stopWorker(worker);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  // The worker takes ONE client at a time: connect only while no web server is up.
  const sayToWorker = async (method, params) => {
    const was = process.env.WT_IPC_TOKEN;
    process.env.WT_IPC_TOKEN = ipcToken;
    let client;
    try { client = await connectClient(pipe); } finally {
      if (was === undefined) delete process.env.WT_IPC_TOKEN; else process.env.WT_IPC_TOKEN = was;
    }
    try { await rpc(client, method, params); } finally { client.close(); }
  };
  const boot = async (label, quiet) => {
    server = await startServer(dir, port, label, {
      WT_SPAWN_WORKER: '', WT_WORKER_PIPE: pipe, WT_IPC_TOKEN: ipcToken,
      WT_FCM_TEST: '1', WT_PUSH_PROVIDER: 'fcm', WT_QUIET_FORCE: quiet,
    });
    ctx = await bearer(server.base, token);
  };
  const hook = async (id, event, body = {}) => {
    const c = await pwRequest.newContext({ baseURL: url });
    const hookToken = fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim();
    const r = await c.post('/api/hook', { data: { hook_event_name: event, ...body }, headers: { 'X-WT-Hook-Token': hookToken, 'X-WT-Session-ID': id } });
    await c.dispose();
    expect(r.status()).toBe(200);
  };
  const sink = [];
  const approvals = async (id) => {
    sink.push(...(await (await ctx.get('/api/push/test-sink')).json()).items);
    return sink.filter((m) => m.data.kind === 'approval' && m.data.sessionId === id);
  };
  const onDisk = () => held.load(path.join(dir, 'quiet-held.json')).map((h) => h.id).sort();

  test('a held approval is sent after the reload only if the session still waits', async () => {
    await boot('before', '1');
    const reg = await ctx.post('/api/push/devices', { data: { fcmToken: `fcm-941-${crypto.randomUUID()}`, deviceName: 'spec' } });
    expect(reg.ok(), await reg.text()).toBe(true);
    const mk = async (name) => {
      const r = await ctx.post('/api/sessions', { data: { name, cwd: dir, autoCommand: '' } });
      expect(r.ok(), await r.text()).toBe(true);
      return (await r.json()).id;
    };
    const ids = { kept: await mk('kept'), away: await mk('answered-while-down'), late: await mk('answered-after') };
    for (const id of Object.values(ids)) await hook(id, 'Notification', { message: 'Claude needs your permission to run a command' });
    await until(async () => onDisk().length === 3, 'the three held pushes on disk');

    await ctx.dispose();
    await server.stop();
    // Answered with no web server running: the worker hears it, the server never does.
    await sayToWorker('hookEvent', { id: ids.away, event: 'UserPromptSubmit', prompt: 'yes' });
    await boot('after', '1');
    expect((await (await ctx.get(`/api/sessions/${ids.kept}/attention`)).json()).kind).toBe('approval');
    // Still quiet, and the one answered while down no longer says it needs approval.
    const cleared = async (id) => (await (await ctx.get(`/api/sessions/${id}/attention`)).json()).cleared;
    await until(async () => (await cleared(ids.away)) === true, 'the answered record to read cleared');
    expect(await cleared(ids.kept)).toBe(false);
    await hook(ids.late, 'UserPromptSubmit', { prompt: 'yes' }); // a clear reaches a restored one
    await until(async () => !onDisk().includes(ids.late), 'the answered push to leave the file');
    expect(await approvals(ids.kept)).toEqual([]);

    expect((await ctx.post('/api/test/quiet', { data: { quiet: false } })).ok()).toBe(true);
    await until(async () => (await approvals(ids.kept)).length === 1, 'the held approval', 20000);
    await sleep(2500);
    expect(await approvals(ids.kept)).toHaveLength(1);
    expect(await approvals(ids.away)).toEqual([]);
    expect(await approvals(ids.late)).toEqual([]);
    expect(onDisk()).toEqual([]);
    for (const id of Object.values(ids)) await ctx.delete(`/api/sessions/${id}`);
  });
});
