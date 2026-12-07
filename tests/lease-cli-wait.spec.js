// @ts-check
// #622 - `wt-lease.js acquire --wait` gave up on ONE failed call while queued (the authority
// restarting), leaving a queue entry that could later be granted to nobody. Drives the real
// script against a stub of this machine's own server that fails on purpose.
const { test, expect } = require('@playwright/test');
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const CLI = path.join(__dirname, '..', 'scripts', 'wt-lease.js');
const SID = crypto.randomUUID();
const ID = crypto.randomUUID();

const lease = (state) => ({
  id: ID, resource: 'build:stub', state, holder: { server: 'stub', sessionId: SID },
  ...(state === 'held' ? { heldForSec: 0 } : { position: 1, waitingForSec: 0 }),
});
const queued = { status: 200, body: { lease: lease('queued') } };
const held = { status: 200, body: { lease: lease('held') } };
const unreachable = { status: 503, body: { error: 'the lease authority is unreachable; no new lease can be granted' } };
const released = { status: 200, body: { released: { id: ID, resource: 'build:stub' }, granted: [] } };

let dir;
test.beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-lease-cli-'));
  fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ stubtoken: { expires: new Date(Date.now() + 3600000).toISOString() } }));
});
test.afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } });

/** Run the script against a stub that answers each call from [answer](kind, nth-of-that-kind):
 *  {status, body}, or 'drop' to cut the connection ("fetch failed"). */
async function run(argv, answer) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const kind = req.method === 'DELETE' ? 'release' : (req.url.endsWith('/heartbeat') ? 'heartbeat' : 'acquire');
    seen.push(kind);
    const a = answer(kind, seen.filter((k) => k === kind).length);
    req.resume();
    req.on('end', () => {
      if (a === 'drop') return void req.socket.destroy();
      res.writeHead(a.status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const address = /** @type {import('net').AddressInfo} */ (server.address());
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [CLI, ...argv], {
        encoding: 'utf8', windowsHide: true, timeout: 20000,
        env: { ...process.env, WT_API_TOKENS_FILE: path.join(dir, 'api-tokens.json'), WT_SESSION_PORT: String(address.port), WT_SESSION_ID: SID, WT_LEASE_POLL_MS: '20' },
      }, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr, seen }));
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const wait = ['acquire', 'build:stub', '--wait', '1'];
// Minutes. A few seconds, so a loaded machine still gets the first answer and several polls in.
const SHORT_WAIT = '0.05';

for (const [name, failure] of [
  ['a 503 from the forwarding server', unreachable],
  ['a dropped connection', 'drop'],
  ['a proxy page (502, no JSON)', { status: 502, body: '<html>bad gateway</html>' }],
  ['a 200 with no lease in it', { status: 200, body: { error: 'the lease authority sent no JSON' } }],
]) {
  test(`--wait: ${name} on a heartbeat is retried, and the grant is read from the next answer`, async () => {
    const r = await run(wait, (kind, n) => (kind === 'acquire' ? queued : (n === 1 ? failure : held)));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/build:stub\s+HELD/);
    expect(r.seen).toEqual(['acquire', 'heartbeat', 'heartbeat']);
    expect(r.stderr).toMatch(/trying again/);
  });
}

for (const [status, error] of [[404, 'no such lease'], [403, 'only its holder may release it']]) {
  test(`--wait: a ${status} is a definite answer and ends the wait`, async () => {
    const r = await run(wait, (kind) => (kind === 'acquire' ? queued : { status, body: { error } }));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(error);
    expect(r.seen).toEqual(['acquire', 'heartbeat']);
    expect(r.stdout).not.toMatch(/HELD/);
  });
}

test('--wait: still failing when the time runs out - error, no grant claimed, and it leaves the queue', async () => {
  const r = await run(['acquire', 'build:stub', '--wait', SHORT_WAIT], (kind) => (kind === 'acquire' ? queued : (kind === 'release' ? released : unreachable)));
  expect(r.status).toBe(2);
  expect(r.stdout).not.toMatch(/HELD/);
  expect(r.stderr).toMatch(/left the queue/);
  expect(r.seen.filter((k) => k === 'heartbeat').length).toBeGreaterThan(1);
  expect(r.seen.at(-1)).toBe('release');
  // The same reason is said once, not once per poll.
  expect(r.stderr.match(/trying again/g)).toHaveLength(1);
});

test('--wait: when it cannot even leave the queue, it names the lease to release', async () => {
  const r = await run(['acquire', 'build:stub', '--wait', SHORT_WAIT], (kind) => (kind === 'acquire' ? queued : unreachable));
  expect(r.status).toBe(2);
  expect(r.stderr).toContain(`release ${ID} --session ${SID}`);
});

test('--wait --no-session: the release hint says the lease has no session, or it would be refused', async () => {
  const r = await run(['acquire', 'build:stub', '--wait', SHORT_WAIT, '--no-session'], (kind) => (kind === 'acquire' ? queued : unreachable));
  expect(r.status).toBe(2);
  expect(r.stderr).toContain(`release ${ID} --no-session`);
});

test('--wait: a session holder retries the first request too (the authority hands the same lease back)', async () => {
  const r = await run(wait, (kind, n) => (n === 1 ? unreachable : held));
  expect(r.status, r.stderr).toBe(0);
  expect(r.seen).toEqual(['acquire', 'acquire']);
});

test('--wait --no-session: the first request is not repeated - it could make a second lease', async () => {
  const r = await run([...wait, '--no-session'], () => unreachable);
  expect(r.status).toBe(2);
  expect(r.seen).toEqual(['acquire']);
});

test('without --wait a failure is an error at once, as before', async () => {
  const r = await run(['acquire', 'build:stub'], () => unreachable);
  expect(r.status).toBe(2);
  expect(r.stderr).toMatch(/unreachable/);
  expect(r.seen).toEqual(['acquire']);
});
