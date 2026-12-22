// @ts-check
// #826 - on Windows with node 24, process.exit() right after a process's SECOND fetch aborts with libuv
// "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c" (exit 0xC0000409): V8 is still
// optimising undici's wasm HTTP parser on a background thread when the loop is torn down. A CLI that makes
// requests must set process.exitCode and let node end by itself.
// The runs below reproduce it (on Windows + node 24 only); the source check holds on every platform.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const ID = '11111111-1111-1111-1111-111111111111';

let server;
let url = '';
let dir = '';
/** @type {string[]} */ let hits = [];

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`);
      // #834: the publisher session "records" a version that is none, so the publish fails after its DELETE.
      if (req.method === 'POST' && req.url === '/api/sessions') {
        fs.writeFileSync(path.join(dir, 'retro', 'artifact', 'published.json'), 'null');
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: ID }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // The restart hold turns safe on the second poll of `status --wait`.
      if (req.url === '/api/maintenance/status') {
        return res.end(JSON.stringify({ hold: {}, safeToRestart: hits.length > 1 }));
      }
      res.end(JSON.stringify({ parentId: null, sessions: [{ id: ID, name: 'n' }], servers: [{ name: 'Peer', url, online: true }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  url = `http://127.0.0.1:${server.address().port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-826-'));
  const json = (name, o) => fs.writeFileSync(path.join(dir, name), JSON.stringify(o));
  json('api-tokens.json', { local: { label: 'x', expires: '2099-01-01' } });
  json('cluster-tokens.json', { [url]: { name: 'Peer', token: 'peer', expires: '2099-01-01' } });
  json('config.json', { publicUrl: 'http://self.test', serverName: 'Self' });
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(args) {
  const env = {
    ...process.env,
    WT_API_TOKENS_FILE: path.join(dir, 'api-tokens.json'),
    WT_CLUSTER_TOKENS_FILE: path.join(dir, 'cluster-tokens.json'),
    WT_CONFIG_FILE: path.join(dir, 'config.json'),
    WT_SESSION_PORT: String(server.address().port),
    WT_RETRO_DIR: path.join(dir, 'retro'),
    WT_FLEET_USAGE_DIR: path.join(dir, 'usage'),
  };
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(SCRIPTS, args[0]), ...args.slice(1)], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    c.stdout.resume();
    c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (code) => resolve({ code, stderr }));
  });
}

for (const args of [['wt-family.js', 'parent', ID, 'none'], ['cluster-relink.js']]) {
  test(`${args[0]} ends with its own exit code after two requests`, async () => {
    hits = [];
    const r = await run(args);
    expect(hits.length, 'the crash needs a second request').toBeGreaterThanOrEqual(2);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
  });
}

test('wt-maintenance.js status --wait answers 0 when the hold turns safe on its second poll', async () => {
  hits = [];
  const r = await run(['wt-maintenance.js', 'status', '--wait', '1', '--json']); // one real 15 s poll gap
  expect(hits.length, 'the crash needs a second request').toBeGreaterThanOrEqual(2);
  expect(r.stderr).toBe('');
  expect(r.code).toBe(0);
});

test('retro-artifact.js --publish that fails after its requests ends with its own exit code', async () => {
  fs.mkdirSync(path.join(dir, 'retro'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'retro', '2026-11-30.json'), JSON.stringify({ week: '2026-11-30', to: '2026-12-06', judgement: '', card: [] }));
  hits = [];
  const r = await run(['retro-artifact.js', '--publish', '--slug', 'abc12345-0000']);
  expect(hits, 'the crash needs a second request').toHaveLength(2);
  expect(r.stderr).toMatch(/^retro-artifact: no published version after .*\r?\n$/);
  expect(r.code).toBe(1);
});

// duet-bridge.js is run by tests/duet-bridge-cli.spec.js, which checks its exit code against its --json answer.
test('the CLIs that make several requests never call process.exit() after them', () => {
  const after = {
    'duet-bridge.js': /if \(require\.main === module\) main\(.*$/m,
    'wt-family.js': /^main\(\)\.then\(.*$/m,
    'cluster-relink.js': /^\(async \(\) => \{[\s\S]*$/m,
    'wt-maintenance.js': /^main\(\)\.then\(.*$/m,
    'retro-artifact.js': /^if \(require\.main === module\) main\(\).*$/m,
  };
  for (const [file, tail] of Object.entries(after)) {
    const m = tail.exec(fs.readFileSync(path.join(SCRIPTS, file), 'utf8'));
    expect(m, `${file}: its entry point was not found`).not.toBeNull();
    expect(m[0].replace(/\/\/.*$/gm, ''), file).not.toContain('process.exit(');
  }
});
