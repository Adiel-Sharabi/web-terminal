// @ts-check
// #882 - a held Done whose session is on ANOTHER machine, played by a stand-in peer in this process: a machine
// that is asleep at the press, one the supervisor leaves out of its scan, and a disk that refuses the record of a
// refusal. The same rig as mc-held.spec.js otherwise (an isolated server that is its own lease authority).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { sleep, until, startServer, bearer } = require('./supervisor-rig');

const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const FAR = '6f1d2c3b-4a59-4687-9fae-0b1c2d3e4f50';

/** The peer: one session, `row` as it lists it. `asleep`: it answers nothing. `refuse`: the code it refuses a
 *  prompt with. `onPrompt`: run before it answers one. */
async function fakePeer() {
  const peer = { asleep: false, refuse: null, onPrompt: null, prompts: [],
    row: { id: FAR, name: 'w882-far', agent: 'claude', agentReady: true, status: 'idle', brief: { headline: 'h', items: [], wait: null } } };
  const srv = http.createServer((req, res) => {
    if (peer.asleep) return void req.socket.destroy();
    const url = req.url.split('?')[0];
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && url === '/api/sessions') return json(200, [peer.row]);
    if (req.method === 'GET' && url === '/api/dashboard/closed') return json(200, { closed: [] });
    if (req.method === 'POST' && url === `/api/sessions/${FAR}/prompt`) {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      return void req.on('end', () => {
        peer.prompts.push(JSON.parse(raw));
        if (peer.onPrompt) peer.onPrompt();
        if (peer.refuse) return json(409, { delivered: false, refused: peer.refuse });
        json(200, { delivered: true });
      });
    }
    json(404, { error: 'not found' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return Object.assign(peer, { url: `http://127.0.0.1:${srv.address().port}`,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) });
}

async function boot(label, portBase, peer, supervisor = {}) {
  const port = portBase + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const token = crypto.randomBytes(32).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt882p-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'alpha', publicUrl: url,
    cluster: [{ name: 'alpha', url }, { name: 'beta', url: peer.url }], leases: { authority: 'alpha' }, supervisor,
    checkIn: { typingQuietMin: 0.01, deliverMs: 1000 } }));
  fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: 'companion', created: Date.now(), expires: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify({ [peer.url]: { token: 'x', name: 'beta' } }));
  const stateFile = path.join(dir, 'mc-state.json');
  const S = await startServer(dir, port, label, { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300',
    WT_MC_STATE_FILE: stateFile, WT_USAGE_FREEZE_FILE: path.join(dir, 'usage-freeze.json') });
  return { dir, S, stateFile, owner: await bearer(S.base, token) };
}
async function stop(X, peer) {
  if (X) {
    try { await X.owner.dispose(); } catch { /* gone */ }
    try { await X.S.stop(); } catch { /* gone */ }
    try { fs.rmSync(X.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try { await peer.close(); } catch { /* gone */ }
}

const get = async (X, url) => (await (await X.owner.get(url)).json());
/** The far session waits on action [what]; its card, once the view has it. */
async function waits(X, peer, what) {
  const at = Date.now();
  peer.row = { ...peer.row, status: 'idle', brief: { headline: 'h', items: [], at, reportedAt: at, wait: { on: 'you', kind: 'action', what, steps: ['Do it'], at, since: at } } };
  return until(async () => (await get(X, '/api/mc/now')).actions.find((c) => c.sessionId === FAR && c.what === what), 'the far card');
}
/** It is mid-turn and waits on nothing, and the view says so. */
async function works(X, peer) {
  peer.row = { ...peer.row, status: 'working', brief: { headline: 'h', items: [], wait: null } };
  await until(async () => !(await get(X, '/api/mc/now')).actions.some((c) => c.sessionId === FAR), 'the card to leave');
}
const press = async (X, cardId) => {
  const r = await X.owner.post('/api/mc/actions/done', { data: { cardId } });
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()).done;
};
const record = (X, id) => JSON.parse(fs.readFileSync(X.stateFile, 'utf8')).actionsDone[id];
const told = (peer) => peer.prompts.filter((p) => !peer.refuse && /Mission Control\] Done:/.test(p.text));

test.describe.serial('#882 a held Done for another machine', () => {
  test.setTimeout(150000);
  let X; let peer;
  test.beforeAll(async () => { peer = await fakePeer(); X = await boot('p882', 19440, peer); });
  test.afterAll(async () => { await stop(X, peer); });

  test('its machine is asleep at the press: held and never asked, then told once it answers', async () => {
    const card = await waits(X, peer, 'try theta');
    peer.asleep = true;
    await until(async () => (await get(X, '/api/mc/subjects')).servers.find((s) => s.name === 'beta')?.ok === false, 'the view to see it asleep');
    expect(await press(X, card.id)).toMatchObject({ delivered: true, held: true, waitsFor: 'its machine does not answer' });
    expect(peer.prompts).toHaveLength(0);
    peer.asleep = false;
    await until(async () => record(X, card.id)?.state === 'delivered', 'told');
    await sleep(3000);
    expect(peer.prompts).toHaveLength(1);
  });

  test('the disk refuses the record of a refusal: still held in memory, and told later', async () => {
    const before = peer.prompts.length;
    const card = await waits(X, peer, 'try iota');
    peer.refuse = 'not-idle';
    // The record before the send is on disk; the one after it cannot be written.
    peer.onPrompt = () => { fs.mkdirSync(`${X.stateFile}.tmp`, { recursive: true }); };
    expect(await press(X, card.id)).toMatchObject({ delivered: true, held: true });
    peer.onPrompt = null;
    fs.rmSync(`${X.stateFile}.tmp`, { recursive: true, force: true });
    peer.refuse = null;
    await until(async () => record(X, card.id)?.state === 'delivered', 'told');
    await sleep(3000);
    expect(told(peer).filter((p) => p.text.includes('try iota')).length).toBeGreaterThan(0);
    expect(peer.prompts.length - before, 'one refused try and one that landed').toBe(2);
  });
});

test.describe.serial('#882 with the supervisor\'s scan off', () => {
  test.setTimeout(150000);
  let X; let peer;
  test.beforeAll(async () => { peer = await fakePeer(); X = await boot('n882', 19540, peer, { enabled: false }); });
  test.afterAll(async () => { await stop(X, peer); });

  test('nothing would try it again, so the press says it was refused', async () => {
    const card = await waits(X, peer, 'try lambda');
    peer.refuse = 'not-idle';
    const d = await press(X, card.id);
    expect(d).toMatchObject({ delivered: false, refused: 'not-idle' });
    expect(d).not.toHaveProperty('held');
    expect(record(X, card.id).state).toBe('refused');
  });
});

test.describe.serial('#882 a held Done for a machine the supervisor leaves out', () => {
  test.setTimeout(150000);
  let X; let peer;
  test.beforeAll(async () => { peer = await fakePeer(); X = await boot('x882', 19490, peer, { exclude: ['beta'] }); });
  test.afterAll(async () => { await stop(X, peer); });

  test('it is still read for the held message, which is told when its turn ends', async () => {
    const card = await waits(X, peer, 'try kappa');
    await works(X, peer);
    peer.refuse = 'not-idle';
    expect(await press(X, card.id)).toMatchObject({ delivered: true, held: true });
    const asked = peer.prompts.length;
    await sleep(3000);
    expect(peer.prompts.length, 'a working session is not asked').toBe(asked);
    peer.refuse = null;
    peer.row = { ...peer.row, status: 'idle' };
    await until(async () => record(X, card.id)?.state === 'delivered', 'told');
    await sleep(3000);
    expect(peer.prompts.length).toBe(asked + 1);
  });
});
