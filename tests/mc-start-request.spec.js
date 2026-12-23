// @ts-check
// #739 - a start request: Start work that waits for the owner. The request is checked as Start
// work checks it, filed as the supervisor's `start` card, and starts NOTHING; only Approve runs
// Start work, once, and never on the credential that asked. Pure rules first, then one isolated
// server that is its own lease authority (the supervisor-cards rig; never a real claude).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const R = require('../lib/mc-start-request');
const C = require('../lib/supervisor-cases');
const { emptyCwd } = require('./test-helpers');
const { until, startServer, bearer } = require('./supervisor-rig');

const FROM = '0b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const NOW = 1_800_000_000_000;

test.describe('#739 start request rules (lib/mc-start-request.js)', () => {
  test('the request takes project, server, task, a name, two flags and from, nothing else; task is the brief, never pasted', () => {
    const ok = R.parseRequest({ project: 'p', server: 'Home', task: '  fix the build  ', from: FROM.toUpperCase() });
    expect(ok).toEqual({ value: { start: { project: 'p', server: 'Home', brief: 'fix the build', paste: false, typed: true }, from: FROM } });
    // Anything Start work would take beyond these (a mission, a line, a hunt, paste) is refused, named.
    for (const k of ['subjects', 'mission', 'line', 'hunt', 'paste', 'brief', 'cwd', 'autoCommand']) {
      expect(R.parseRequest({ project: 'p', server: 'h', task: 't', from: FROM, [k]: 'x' }).error).toContain(`unknown field "${k}"`);
    }
    expect(R.parseRequest({ project: 'p', server: 'h', task: 't' }).error).toContain('from is required');
    expect(R.parseRequest({ project: 'p', server: 'h', task: 't', from: 'me' }).error).toContain('from is required');
    expect(R.parseRequest({ project: 'p', server: 'h', task: '  ', from: FROM }).error).toContain('task is required');
    expect(R.parseRequest({ project: 'p', server: 'h', task: 'x'.repeat(R.TASK_MAX + 1), from: FROM }).error).toContain(`at most ${R.TASK_MAX}`);
    expect(R.parseRequest(null).error).toBeTruthy();
  });

  // #763: the first real rollout request was refused at 200 characters; its instructions ran to thousands.
  test('a task holds full instructions: thousands of characters, line breaks and any script; nothing the card could not show', () => {
    const parse = (task) => R.parseRequest({ project: 'p', server: 'h', task, from: FROM });
    const steps = `1. Update "alpha" first.\r\n\r\n2. Run \`npm test\` & stop if it fails!\n\tשלום`;
    expect(parse(steps).value.start.brief).toBe('1. Update "alpha" first.\n\n2. Run `npm test` & stop if it fails!\n\tשלום');
    // The longest task in a 3-byte script still fits the route's 16 kB body.
    const longest = String.fromCodePoint(0x4e00).repeat(R.TASK_MAX);
    expect(parse(longest).value.start.brief).toBe(longest);
    expect(Buffer.byteLength(JSON.stringify({ project: 'p'.repeat(40), server: 'h'.repeat(100), task: longest, from: FROM }))).toBeLessThan(16 * 1024);
    for (const cp of [0x1b, 0x00, 0x9b, 0x200b, 0x202e, 0x2028, 0xfeff]) {
      expect(parse(`run the tests${String.fromCodePoint(cp)}now`).error, cp.toString(16)).toContain('hidden');
    }
  });

  test('one line of a long task says that it is cut, and how long the whole is', () => {
    expect(R.taskLine('fix\n the  build')).toBe('fix the build');
    expect(R.taskLine('x'.repeat(200))).toBe('x'.repeat(200));
    expect(R.taskLine('x'.repeat(3000), 120)).toBe(`${'x'.repeat(120)}... (3000 characters in all)`);
  });

  test('rate: at most PENDING_MAX waiting (an expired one does not count), at most PER_HOUR_MAX filed in an hour', () => {
    const card = (i, extra = {}) => ({ id: `c${i}`, cls: 'start', at: NOW - 1000, decision: null, ...extra });
    const pending = Object.fromEntries(Array.from({ length: R.PENDING_MAX }, (_, i) => [`c${i}`, card(i)]));
    expect(R.rateRefusal(pending, NOW)).toContain('already wait');
    const one = { ...pending, c0: card(0, { at: NOW - R.TTL_MS }) };
    expect(R.rateRefusal(one, NOW)).toBeNull();
    const hour = Object.fromEntries(Array.from({ length: R.PER_HOUR_MAX }, (_, i) => [`c${i}`, card(i, { decision: 'dismiss' })]));
    expect(R.rateRefusal(hour, NOW)).toContain('in the last hour');
    // Other classes of card never count.
    expect(R.rateRefusal({ a: { id: 'a', cls: 'lead', at: NOW, decision: null }, b: card(1), c: card(2) }, NOW)).toBeNull();
  });

  test('expiry, the asker key (one-way, never the identity), and the status a caller reads', () => {
    const k = { id: 'k1', cls: 'start', at: NOW, decision: null, start: { server: 'Home', project: 'p' } };
    expect(R.expired(k, NOW + R.TTL_MS - 1)).toBe(false);
    expect(R.expired(k, NOW + R.TTL_MS)).toBe(true);
    expect(R.expired({ ...k, cls: 'lead' }, NOW + R.TTL_MS)).toBe(false);
    const key = R.askerKey('bearer:secret-token');
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(key).not.toContain('secret');
    expect(R.askerKey('bearer:other')).not.toBe(key);
    expect(R.askerKey(undefined)).toBeNull();
    expect(R.statusOf(k, NOW)).toEqual({ id: 'k1', server: 'Home', project: 'p', status: 'pending', expiresAt: NOW + R.TTL_MS });
    expect(R.statusOf(k, NOW + R.TTL_MS).status).toBe('expired');
    const started = { sessionId: FROM, server: 'Home', name: 'p: fix' };
    expect(R.statusOf({ ...k, decision: 'approve', started }, NOW)).toMatchObject({ status: 'started', session: started });
    expect(R.statusOf({ ...k, decision: 'dismiss' }, NOW).status).toBe('dismissed');
    // Approve ran but the machine did not answer: the session may exist, so it never reads started or withdrawn.
    expect(R.statusOf({ ...k, decision: 'approve', outcome: 'uncertain' }, NOW)).toMatchObject({ status: 'uncertain' });
    expect(R.statusOf({ ...k, decision: 'retire', outcome: 'expired' }, NOW).status).toBe('expired');
    expect(R.statusOf({ ...k, decision: 'retire', outcome: 'session gone' }, NOW)).toMatchObject({ status: 'withdrawn', reason: 'session gone' });
  });

  test('a peer that returned no session: only a connection that never reached it, or a plain refusal, made nothing', () => {
    const e = (code, message) => Object.assign(new Error(message || code), code ? { code } : {});
    // Thrown: a timeout (no code), a cut connection and a reset may have been mid-create; a refused or unresolvable one never was.
    for (const err of [e(null, 'Timeout'), e('ECONNRESET'), e('EPIPE'), e(null, 'socket hang up')]) expect(R.peerMayHaveActed({ err })).toBe(true);
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']) expect(R.peerMayHaveActed({ err: e(code) })).toBe(false);
    // Answered: a server error or a success naming no session may have created one; a refusal, and the restart hold (503), did not.
    for (const status of [200, 201, 204, 500, 502, 504]) expect(R.peerMayHaveActed({ status })).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 429, 503]) expect(R.peerMayHaveActed({ status })).toBe(false);
    // Nothing readable: fail closed.
    expect(R.peerMayHaveActed({})).toBe(true);
    expect(R.peerMayHaveActed({ status: 'x' })).toBe(true);
  });

  test('who may approve: both identities known and different; an unknown one on either side never', () => {
    const a = R.askerKey('client:wt-mcp-identity'); const b = R.askerKey('owner-identity');
    expect(R.canApprove(a, b)).toBe(true);
    expect(R.canApprove(a, a)).toBe(false);
    expect(R.canApprove(null, b)).toBe(false);
    expect(R.canApprove(a, null)).toBe(false);
    expect(R.canApprove(null, null)).toBe(false);
  });

  test('the card: what Approve starts, where, running what, for whom; the fold keeps the started session; never an autonomy class', () => {
    const checked = { project: 'p', projectName: 'Widgets', server: 'Home', command: 'claude --dangerously-skip-permissions' };
    const c = R.cardOf({ brief: 'fix the build', project: 'p', server: 'Home', paste: false }, checked, { id: FROM, name: 'Duet bridge' });
    expect(c.text).toBe('Start a session on Home in Widgets: fix the build');
    expect(c.why).toBe('Asked by "Duet bridge". Nothing starts unless you approve.');
    // `from` is the caller's own word: the card also names the credential that filed it.
    expect(R.cardOf({ brief: 'x', project: 'p', server: 'Home', paste: false }, checked, { id: FROM, name: 'am8 lead' }, 'client:wt-mcp').why)
      .toBe('Asked by "am8 lead" (filed with credential "client:wt-mcp"). Nothing starts unless you approve.');
    const k = { id: 'abcd1234', cls: 'start', sessionId: FROM, server: 'Home', name: 'Duet bridge', text: c.text, at: NOW, start: c.start, askedBy: 'ffff' };
    const view = C.cardView(k, null);
    expect(view.title).toBe('Start a session');
    expect(view.does).toBe('Approve starts a new session on Home in Widgets\'s folder, running claude --dangerously-skip-permissions '
      + '(no approval per command), to: fix the build. Asked by "Duet bridge"; nothing starts unless you approve.');
    expect(view).not.toHaveProperty('askedBy');
    const folded = C.foldCases([{ event: 'card', card: k }, { event: 'decided', cardId: k.id, decision: 'approve', outcome: 'started',
      started: { sessionId: FROM, server: 'Home', name: 'Widgets: fix' } }]);
    expect(folded.cards[k.id]).toMatchObject({ decision: 'approve', outcome: 'started', started: { sessionId: FROM, server: 'Home', name: 'Widgets: fix' } });
    expect(C.autonomyRecord(null, folded.cards)).not.toHaveProperty('start');
    expect(C.CLASSES).not.toContain('start');
  });

  // #763: the owner missed the first request from Duet: it read as one more proposal of the supervisor.
  test('a request says for itself who asks for what, where and until when; nothing else is a request', () => {
    const checked = { project: 'p', projectName: 'Widgets', server: 'Home', command: 'claude --x' };
    const card = (n, label) => {
      const c = R.cardOf({ brief: 'fix the build', project: 'p', server: 'Home', paste: false }, checked, n, label);
      return C.cardView({ id: 'abcd1234', cls: 'start', sessionId: n ? n.id : null, server: 'Home', name: n ? n.name : null, text: c.text, at: NOW, start: c.start, asker: c.asker, askedBy: 'ffff' }, null).request;
    };
    expect(card(null, 'client:duet-bridge')).toEqual({ ask: 'start', title: 'Claude from Duet asks to start a new session',
      facts: [{ label: 'Machine', value: 'Home' }, { label: 'Project', value: 'Widgets' }, { label: 'Task', value: 'fix the build' }],
      note: 'It starts with claude --x, with no approval per command.', decisions: ['approve', 'later', 'dismiss'], expiresAt: NOW + R.TTL_MS, later: 15 });
    // The label the bridge kit mints (lib/duet-bridge.js TOKEN_LABEL) is the one the card knows it by.
    expect(card(null, `scoped:${require('../lib/duet-bridge').TOKEN_LABEL}`).title).toContain('Claude from Duet');
    // `from` is the caller's own word: a session that calls itself the bridge is named, never taken for it.
    expect(card({ id: FROM, name: 'duet-bridge' }, 'client:wt-mcp').title).toBe('"duet-bridge" asks to start a new session');
    expect(card(null, null).title).toBe('An agent asks to start a new session');

    const view = (over) => C.cardView({ id: 'abcd1234', sessionId: FROM, server: 'Home', name: 'parser', text: 'run the tests', at: NOW, asker: { name: 'x', duet: true }, ...over }, null);
    const message = view({ cls: 'message' }).request;
    expect(message).toMatchObject({ ask: 'message', title: 'Claude from Duet asks to send a message to "parser"', facts: [{ label: 'Machine', value: 'Home' }, { label: 'Message', value: 'run the tests' }] });
    expect(message.decisions).toContain('send');
    const close = view({ cls: 'close-request' });
    expect(close.request).toMatchObject({ ask: 'close', title: 'Claude from Duet asks to close "parser"', note: close.does });
    for (const cls of ['wake', 'close', 'spawn', 'owner']) expect(view({ cls }).request, cls).toBeNull();
    for (const c of Object.values(R.REQUEST_CLASSES)) expect(typeof c.ask).toBe('string');
  });

  // #772: a task that ends in its own full stop made the card read "to: fix the build.." (the sentence dot came on top).
  test('the card does not double the full stop of a task that ends in one', () => {
    const checked = { project: 'p', projectName: 'Widgets', server: 'Home', command: 'claude --dangerously-skip-permissions' };
    const does = (brief) => C.cardView({ id: 'abcd1234', cls: 'start', sessionId: FROM, server: 'Home', name: 'Duet bridge', text: 't', at: NOW,
      start: R.cardOf({ brief, project: 'p', server: 'Home', paste: false }, checked, { id: FROM, name: 'Duet bridge' }).start, askedBy: 'ffff' }, null).does;
    for (const brief of ['fix the build.', 'fix the build...', 'fix the build. . ']) {
      expect(does(brief), brief).toContain('to: fix the build. Asked by');
      expect(does(brief), brief).not.toContain('..');
    }
    expect(does('fix the build')).toContain('to: fix the build. Asked by');
  });

  test('what the owner reads is all that runs: the longest task shows whole, on the card and in what Approve does', () => {
    const task = 'Fix the build, then check each machine and report:\n'.repeat(200).slice(0, R.TASK_MAX - 4).trim() + ' END';
    expect(task.length).toBeGreaterThan(R.TASK_MAX - 60);
    const p = R.parseRequest({ project: 'p', server: 'Home', task, from: FROM });
    const checked = { project: 'p', projectName: 'Widgets', server: 'Home', command: 'claude --dangerously-skip-permissions' };
    const c = R.cardOf(p.value.start, checked, { id: FROM, name: 'Duet bridge' });
    // The brief Approve runs is the card's task, character for character.
    expect(c.start.task).toBe(c.start.body.brief);
    const card = { id: 'abcd1234', cls: 'start', sessionId: FROM, server: 'Home', name: 'Duet bridge', text: c.text, at: NOW, start: c.start };
    const view = C.cardView(card, null);
    expect(view.request.facts.find((f) => f.label === 'Task').value).toBe(task);
    expect(view.request.note).toContain('each line break becomes a space');
    expect(view.does).toContain(`to: ${task.replace(/\n/g, ' ')}. Asked by`);   // an app from before 1.154.0 reads this one
    // The one-line text says that it is a cut; what Approve runs is the server's own, never sent twice.
    expect(c.text).toContain(`... (${task.replace(/\s+/g, ' ').length} characters in all)`);
    expect(JSON.parse(JSON.stringify(view)).start).not.toHaveProperty('body');
    expect(card.start.body.brief).toBe(task);
    // Decided, it is history: a list of a hundred such cards stays small.
    expect(JSON.stringify(C.cardView({ ...card, decision: 'approve', outcome: 'started' }, null)).length).toBeLessThan(2500);
  });
});

/** One isolated authority (its own lease authority, supervisor on, a project `widgets`, Start work running [startCommand])
 *  for the end-to-end specs, with an asking session in its scan. [peerUrl]: a second machine named `beta` in its
 *  cluster. [env]: more server environment (a usage-freeze file here is REQUIRED by a spec that freezes: the default
 *  is the real one). */
async function boot739(label, portBase, { peerUrl = null, env = {}, startCommand = 'echo' } = {}) {
  const port = portBase + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const askerTok = crypto.randomBytes(32).toString('hex');
  const ownerTok = crypto.randomBytes(32).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt739-'));
  const projectDir = emptyCwd('w739-project');
  const cfg = {
    serverName: 'alpha', publicUrl: url, cluster: [{ name: 'alpha', url }, ...(peerUrl ? [{ name: 'beta', url: peerUrl }] : [])],
    leases: { authority: 'alpha' }, supervisor: {},
    projects: [{ id: 'widgets', name: 'Widgets', match: { repos: ['acme/widgets'], paths: [projectDir] } }],
    mc: { startCommand },
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const t = (name) => ({ label: name, created: Date.now(), expires: Date.now() + 3600e3 });
  fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [askerTok]: t('client:wt-mcp'), [ownerTok]: t('companion') }));
  fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify(peerUrl ? { [peerUrl]: { token: 'x', name: 'beta' } } : {}));
  const S = await startServer(dir, port, label, { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300', ...env });
  const asker = await bearer(S.base, askerTok);
  const owner = await bearer(S.base, ownerTok);
  // The asking session (the Duet bridge's place), in the supervisor's scan.
  const r = await owner.post('/api/sessions', { data: { name: 'w739-asker', cwd: emptyCwd('w739-asker') } });
  expect(r.ok(), await r.text()).toBe(true);
  const from = (await r.json()).id;
  await until(async () => ((await (await owner.get('/api/supervisor/state')).json()).sessions || []).some((n) => n.id === from), 'the asker in the scan');
  return { dir, S, asker, owner, from, projectDir, cfg };
}
async function stop739(X, started) {
  if (!X) return;
  for (const id of [X.from, ...started]) { try { await X.owner.delete(`/api/sessions/${id}`); } catch { /* gone */ } }
  try { await X.asker.dispose(); await X.owner.dispose(); } catch { /* gone */ }
  try { await X.S.stop(); } catch { /* gone */ }
  try { fs.rmSync(X.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
/** A machine that never answers: every connection is cut. Counts the session creations it was asked for. */
async function deadPeer() {
  let creates = 0;
  const srv = http.createServer((req, res) => { if (req.method === 'POST' && req.url.split('?')[0] === '/api/sessions') creates++; req.socket.destroy(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, creates: () => creates, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}
/** A machine whose session creation answers as [mode] says (switchable), counting what was asked of it:
 *  'error500' a server error, 'garbage' a 200 that names no session, 'hold' its restart hold (503). */
async function fakePeer() {
  let creates = 0;
  const peer = { mode: 'error500', body: null };
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url.split('?')[0] === '/api/sessions') creates++;
    // 'old': it opens the session and knows nothing of `firstPrompt` (a server older than #659).
    if (peer.mode === 'old') {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      return void req.on('end', () => { if (raw) peer.body = JSON.parse(raw); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: crypto.randomUUID(), name: 'x' })); });
    }
    if (peer.mode === 'garbage') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('not json'); }
    const hold = peer.mode === 'hold';
    res.writeHead(hold ? 503 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: hold ? 'restarting' : 'boom' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return Object.assign(peer, { url: `http://127.0.0.1:${srv.address().port}`, creates: () => creates, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) });
}
/** A stand-in for Claude in the project folder, launched as `./claude`: ready after a moment, it writes down its launch
 *  arguments, then the ONE line submitted to it. */
function fakeClaude(projectDir) {
  const file = path.join(projectDir, 'claude');
  fs.writeFileSync(file, ['#!/usr/bin/env bash', "printf 'ARGS[%s]' \"$*\" > args.txt", 'sleep 1',
    "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'", 'IFS= read -r line', "printf 'GOT[%s]' \"$line\" > got.txt", ''].join('\n'));
  fs.chmodSync(file, 0o755);
  return { read: (name) => { try { return fs.readFileSync(path.join(projectDir, name), 'utf8'); } catch { return null; } },
    clear: () => { for (const f of ['args.txt', 'got.txt']) fs.rmSync(path.join(projectDir, f), { force: true }); } };
}
const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";

test.describe.serial('#739 a start request end to end: nothing starts until the owner approves', () => {
  test.setTimeout(120000);
  let dir; let S; let asker; let owner; let from; let projectDir; let X; let peer; let baseCfg;
  const started = [];
  const rows = async () => (await (await owner.get('/api/sessions')).json());
  const state = async () => (await owner.get('/api/supervisor/state')).json();
  const ask = (data) => asker.post('/api/mc/start-request', { data });
  const body = (extra = {}) => ({ project: 'widgets', server: 'alpha', task: 'fix the build', from, ...extra });
  const approve = (id) => owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'approve' } });
  const dismiss = (id) => owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'dismiss' } });
  const freezeFile = () => path.join(X.freezeHome, 'freeze.json');

  test.beforeAll(async () => {
    peer = await deadPeer();
    // dir is not known before the boot: the freeze files sit beside the config in a folder made here.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt739f-'));
    X = await boot739('c739', 18260, { peerUrl: peer.url, env: { WT_USAGE_FREEZE_FILE: path.join(home, 'freeze.json'), WT_USAGE_FREEZE_STATE_FILE: path.join(home, 'freeze-state.json') } });
    ({ dir, S, asker, owner, from, projectDir } = X);
    baseCfg = X.cfg;
    X.freezeHome = home;
  });
  test.afterAll(async () => {
    await stop739(X, started);
    try { await peer.close(); } catch { /* gone */ }
    try { fs.rmSync(X.freezeHome, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('refused as Start work refuses it, and for an unknown asker; no card is made', async () => {
    const before = (await state()).cards.length;
    // Behind the auth gate, both routes.
    const anon = await bearer(S.base, 'not-a-token');
    expect((await anon.post('/api/mc/start-request', { data: body(), maxRedirects: 0 })).status()).toBe(401);
    expect((await anon.get('/api/mc/start-request/deadbeef', { maxRedirects: 0 })).status()).toBe(401);
    await anon.dispose();
    const bad = await ask(body({ project: 'nope' }));
    expect(bad.status()).toBe(400);
    expect((await bad.json()).error).toMatch(/no project "nope".*\. The ids are: /);   // #763: the asker may not read the list
    const machine = await ask(body({ server: 'ghost' }));
    expect(machine.status()).toBe(400);
    expect((await machine.json()).error).toContain('no machine named "ghost"');
    const shell = await ask(body({ task: 'run `rm -rf /`' }));
    expect(shell.status()).toBe(400);
    const stranger = await ask(body({ from: '00000000-0000-4000-8000-000000000739' }));
    expect(stranger.status()).toBe(409);
    expect((await state()).cards.length).toBe(before);
  });

  let cardId;
  test('a request becomes a pending start card and starts nothing; the asker cannot approve it', async () => {
    const n = (await rows()).length;
    const r = await ask(body());
    expect(r.status(), await r.text()).toBe(202);
    const j = await r.json();
    expect(j).toMatchObject({ status: 'pending', server: 'alpha', project: 'widgets' });
    cardId = j.id;
    const k = (await state()).cards.find((c) => c.id === cardId);
    expect(k).toMatchObject({ cls: 'start', decision: null, sessionId: from, title: 'Start a session', text: 'Start a session on alpha in Widgets: fix the build' });
    expect(k).not.toHaveProperty('askedBy');
    expect(k.does).toContain('running echo (no approval per command), to: fix the build');
    expect((await rows()).length).toBe(n);
    expect((await (await asker.get(`/api/mc/start-request/${cardId}`)).json()).status).toBe('pending');
    // The credential that asked is refused, and nothing starts.
    const self = await asker.post(`/api/supervisor/cards/${cardId}`, { data: { decision: 'approve' } });
    expect(self.status()).toBe(403);
    expect((await self.json()).refused).toBe('asker');
    // A start card is approved, put off or dismissed: never "send" or "tell".
    for (const decision of ['send', 'tell']) {
      expect((await owner.post(`/api/supervisor/cards/${cardId}`, { data: { decision, text: 'x', note: 'x' } })).status()).toBe(400);
    }
    expect((await rows()).length).toBe(n);
  });

  test('the owner approves: Start work runs once, in the project folder, and the request reads started', async () => {
    const r = await owner.post(`/api/supervisor/cards/${cardId}`, { data: { decision: 'approve' } });
    expect(r.status(), await r.text()).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ started: true, server: 'alpha' });
    started.push(j.sessionId);
    const row = (await rows()).find((s) => s.id === j.sessionId);
    expect(row, 'the started session').toBeTruthy();
    expect(path.resolve(row.cwd).toLowerCase()).toBe(path.resolve(projectDir).toLowerCase());
    const st = await (await asker.get(`/api/mc/start-request/${cardId}`)).json();
    expect(st).toMatchObject({ status: 'started', session: { sessionId: j.sessionId, server: 'alpha' } });
    const again = await owner.post(`/api/supervisor/cards/${cardId}`, { data: { decision: 'approve' } });
    expect(again.status()).toBe(409);
    expect(started.length).toBe(1);
  });

  test('dismissed: nothing starts and the request reads dismissed; an unknown id is 404', async () => {
    const r = await ask(body({ task: 'another task' }));
    expect(r.status()).toBe(202);
    const id = (await r.json()).id;
    expect((await owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'dismiss' } })).status()).toBe(200);
    expect((await (await asker.get(`/api/mc/start-request/${id}`)).json()).status).toBe('dismissed');
    expect((await asker.get('/api/mc/start-request/deadbeef')).status()).toBe(404);
  });

  test('a task the launch command cannot hold is refused when it is FILED, not after the owner approves', async () => {
    const before = (await state()).cards.length;
    const long = await ask(body({ task: 'x'.repeat(400) }));
    expect(long.status()).toBe(400);
    expect((await long.json()).error).toContain('starts no agent the server can type it into');   // `echo` here
    expect((await state()).cards.length).toBe(before);
    // A task that fits is filed as usual.
    const ok = await ask(body({ task: 'y'.repeat(100) }));
    expect(ok.status(), await ok.text()).toBe(202);
    expect((await dismiss((await ok.json()).id)).status()).toBe(200);
  });

  test('Approves at once start ONE session: the others are refused as busy, not run again', async () => {
    const r = await ask(body({ task: 'race me' }));
    expect(r.status()).toBe(202);
    const id = (await r.json()).id;
    const n0 = (await rows()).length;
    const all = await Promise.all([approve(id), approve(id), approve(id)]);
    expect(all.map((x) => x.status()).sort()).toEqual([200, 409, 409]);
    // Refused by the in-flight guard itself: Start work's own duplicate check is a second line, not the one under test.
    for (const x of all.filter((y) => y.status() === 409)) expect(await x.json()).toMatchObject({ started: false, refused: 'busy' });
    const won = await all.find((x) => x.status() === 200).json();
    started.push(won.sessionId);
    expect((await rows()).length).toBe(n0 + 1);
    expect((await (await asker.get(`/api/mc/start-request/${id}`)).json()).status).toBe('started');
  });

  test('a usage freeze refuses the start but keeps the request pending; once lifted, Approve starts it', async () => {
    const r = await ask(body({ task: 'wait for the freeze' }));
    expect(r.status()).toBe(202);
    const id = (await r.json()).id;
    const n0 = (await rows()).length;
    fs.writeFileSync(freezeFile(), JSON.stringify({ since: new Date().toISOString(), reason: 'spec', by: 'spec' }));
    try {
      const refused = await approve(id);
      expect(refused.status()).toBe(409);
      const j = await refused.json();
      expect(j).toMatchObject({ started: false, refused: 'start' });
      expect(j).not.toHaveProperty('retired');
      expect((await rows()).length).toBe(n0);
      expect((await (await asker.get(`/api/mc/start-request/${id}`)).json()).status).toBe('pending');
    } finally { fs.rmSync(freezeFile(), { force: true }); }
    const ok = await approve(id);
    expect(ok.status(), await ok.text()).toBe(200);
    started.push((await ok.json()).sessionId);
    expect((await rows()).length).toBe(n0 + 1);
  });

  test('a request that no longer checks out (its project left the config) is retired by Approve, and starts nothing', async () => {
    const r = await ask(body({ task: 'the project goes away' }));
    expect(r.status()).toBe(202);
    const id = (await r.json()).id;
    const n0 = (await rows()).length;
    const cfgFile = path.join(dir, 'config.json');
    const projectsNow = async () => (await (await owner.get('/api/mc/projects')).json()).projects || [];
    fs.writeFileSync(cfgFile, JSON.stringify({ ...baseCfg, projects: [] }));
    try {
      // Live config refreshes within a moment: approve only once the project is gone, or a real session would start.
      await until(async () => !(await projectsNow()).some((p) => p.id === 'widgets'), 'the project to leave the live config');
      const refused = await approve(id);
      expect(refused.status()).toBe(409);
      expect(await refused.json()).toMatchObject({ started: false, refused: 'start', retired: true });
      expect((await rows()).length).toBe(n0);
      expect((await (await asker.get(`/api/mc/start-request/${id}`)).json()).status).toBe('withdrawn');
    } finally {
      fs.writeFileSync(cfgFile, JSON.stringify(baseCfg));
      await until(async () => (await projectsNow()).some((p) => p.id === 'widgets'), 'the project back in the live config');
    }
  });

  test('a machine that does not answer after Approve: the request reads UNCERTAIN, and a second Approve never asks it again', async () => {
    const r = await ask(body({ server: 'beta', task: 'on the silent machine' }));
    expect(r.status(), await r.text()).toBe(202);
    const id = (await r.json()).id;
    const n0 = (await rows()).length;
    const c0 = peer.creates();
    const first = await approve(id);
    expect(first.status()).toBe(409);
    expect(await first.json()).toMatchObject({ started: false, uncertain: true, refused: 'uncertain' });
    expect(peer.creates()).toBe(c0 + 1);
    expect((await (await asker.get(`/api/mc/start-request/${id}`)).json()).status).toBe('uncertain');
    // Decided, not pending: asking again could start a second session.
    expect((await approve(id)).status()).toBe(409);
    expect(peer.creates()).toBe(c0 + 1);
    expect((await rows()).length).toBe(n0);
  });

  test('limits: three requests waiting at once, and ten filed in an hour, are refused (429)', async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const r = await ask(body({ task: `waiting ${i}` }));
      expect(r.status(), await r.text()).toBe(202);
      ids.push((await r.json()).id);
    }
    // The three above are this run's 8th to 10th request of the hour (the tests before filed seven): a test added
    // before this one that files a request makes the third refuse here, on the hour's allowance - move this one's count.
    const full = await ask(body({ task: 'one too many' }));
    expect(full.status()).toBe(429);
    expect((await full.json()).error).toContain('already wait');
    for (const id of ids) expect((await dismiss(id)).status()).toBe(200);
    // Nothing waits now: only the hour's allowance can refuse. Keep filing (and dismissing) until it does.
    let refused = null;
    for (let i = 0; i < 12 && !refused; i++) {
      const r = await ask(body({ task: `hour ${i}` }));
      if (r.status() === 429) { refused = await r.json(); break; }
      expect(r.status(), await r.text()).toBe(202);
      expect((await dismiss((await r.json()).id)).status()).toBe(200);
    }
    expect(refused, 'a 429 within 12 more requests').toBeTruthy();
    expect(refused.error).toContain('in the last hour');
  });
});

test.describe.serial('#763 a start request with full instructions: the server types them once the agent is ready', () => {
  test.setTimeout(120000);
  let X; let agent; let peer;
  const started = [];
  const LONG = `1. Update "alpha" first & read the log.\n2. Never run \`rm -rf $HOME\`; stop if a check fails!\n${'Then check the next machine and say what you saw. '.repeat(60)}\nשלום, THE END`;
  const ask = (data) => X.asker.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', from: X.from, ...data } });
  const approve = (id) => X.owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'approve' } });
  test.beforeAll(async () => {
    peer = await fakePeer();
    X = await boot739('c763l', 18420, { peerUrl: peer.url, startCommand: './claude' });
    agent = fakeClaude(X.projectDir);
  });
  test.afterAll(async () => { await stop739(X, started); try { await peer.close(); } catch { /* gone */ } });

  test('Approve opens the agent alone, then every word of the task is typed as its first prompt', async () => {
    agent.clear();
    const r = await ask({ task: LONG });
    expect(r.status(), await r.text()).toBe(202);
    const id = (await r.json()).id;
    const k = ((await (await X.owner.get('/api/supervisor/state')).json()).cards || []).find((c) => c.id === id);
    expect(k.request.facts.find((f) => f.label === 'Task').value).toBe(LONG);
    const ok = await approve(id);
    expect(ok.status(), await ok.text()).toBe(200);
    const j = await ok.json();
    expect(j).not.toHaveProperty('untyped');
    started.push(j.sessionId);
    await X.owner.post('/api/test/agent-process', { data: { id: j.sessionId, found: true } });
    await until(async () => agent.read('got.txt') !== null, 'the task typed and submitted', 30000);
    expect(agent.read('args.txt'), 'nothing of it went through the shell').toBe('ARGS[]');
    // eslint-disable-next-line no-control-regex
    const got = agent.read('got.txt').replace(/\x1b\[20[01]~/g, '');
    expect(got.startsWith('GOT[Work in project Widgets.')).toBe(true);
    expect(got.endsWith(`Then do the task: ${LONG.replace(/\n/g, ' ')}]`)).toBe(true);
  });

  test('a short plain task still rides in the launch command, and nothing is typed', async () => {
    agent.clear();
    const r = await ask({ task: 'fix the build' });
    const ok = await approve((await r.json()).id);
    expect(ok.status(), await ok.text()).toBe(200);
    const id = (await ok.json()).sessionId;
    started.push(id);
    await X.owner.post('/api/test/agent-process', { data: { id, found: true } });
    await until(async () => agent.read('args.txt') !== null, 'the launch', 20000);
    expect(agent.read('args.txt')).toMatch(/^ARGS\[Work in project Widgets\. .*Then do the task: fix the build\]$/);
    await new Promise((res) => setTimeout(res, 4000));
    expect(agent.read('got.txt')).toBeNull();
  });

  test('a machine whose server is too old to type it: started, and it says that the task was not given', async () => {
    peer.mode = 'old';
    const r = await ask({ server: 'beta', task: LONG });
    const ok = await approve((await r.json()).id);
    expect(ok.status(), await ok.text()).toBe(200);
    expect(await ok.json()).toMatchObject({ started: true, untyped: true, reason: expect.stringContaining('too old to type its task') });
    expect(peer.body.firstPrompt).toContain('THE END');
    const id = (await r.json()).id;
    expect(await (await X.asker.get(`/api/mc/start-request/${id}`)).json()).toMatchObject({ status: 'started', untyped: true });
    // Decided, but never given: the card keeps every word of it.
    const k = ((await (await X.owner.get('/api/supervisor/state')).json()).cards || []).find((c) => c.id === id);
    expect(k.start.task).toBe(LONG);
  });
});

// A request the owner never answers cannot be approved later: the supervisor's scan retires it (own server, own short TTL).
test.describe.serial('#739 a machine that answered without a session: uncertain only when one may exist', () => {
  test.setTimeout(120000);
  let X; let peer;
  const started = [];
  const ask = (task) => X.asker.post('/api/mc/start-request', { data: { project: 'widgets', server: 'beta', task, from: X.from } });
  const approve = (id) => X.owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'approve' } });
  const status = async (id) => (await (await X.asker.get(`/api/mc/start-request/${id}`)).json()).status;
  const filed = async (task) => { const r = await ask(task); expect(r.status(), await r.text()).toBe(202); return (await r.json()).id; };
  test.beforeAll(async () => { peer = await fakePeer(); X = await boot739('c739u', 18360, { peerUrl: peer.url }); });
  test.afterAll(async () => { await stop739(X, started); try { await peer.close(); } catch { /* gone */ } });

  test('a server error after the create was asked: uncertain, and a second Approve never asks the machine again', async () => {
    const id = await filed('the machine errors');
    // The filing credential is named on the card the owner reads.
    const k = ((await (await X.owner.get('/api/supervisor/state')).json()).cards || []).find((c) => c.id === id);
    expect(k.why).toContain('filed with credential "client:wt-mcp"');
    const c0 = peer.creates();
    peer.mode = 'error500';
    const first = await approve(id);
    expect(first.status()).toBe(409);
    expect(await first.json()).toMatchObject({ started: false, uncertain: true, refused: 'uncertain' });
    expect(peer.creates()).toBe(c0 + 1);
    expect(await status(id)).toBe('uncertain');
    expect((await approve(id)).status()).toBe(409);
    expect(peer.creates()).toBe(c0 + 1);
  });

  test('a success that names no session: uncertain as well', async () => {
    const id = await filed('the machine says ok and nothing else');
    const c0 = peer.creates();
    peer.mode = 'garbage';
    const r = await approve(id);
    expect(r.status()).toBe(409);
    expect(await r.json()).toMatchObject({ uncertain: true, refused: 'uncertain' });
    expect(await status(id)).toBe('uncertain');
    expect((await approve(id)).status()).toBe(409);
    expect(peer.creates()).toBe(c0 + 1);
  });

  test('its restart hold (503) made nothing: the request stays pending, to approve again', async () => {
    const id = await filed('the machine is restarting');
    peer.mode = 'hold';
    const r = await approve(id);
    expect(r.status()).toBe(409);
    const j = await r.json();
    expect(j).toMatchObject({ started: false, refused: 'start' });
    expect(j.uncertain).toBeUndefined();
    expect(j.retired).toBeUndefined();
    expect(await status(id)).toBe('pending');
    const c0 = peer.creates();
    expect((await approve(id)).status()).toBe(409); // asked again: it was never decided
    expect(peer.creates()).toBe(c0 + 1);
    await X.owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'dismiss' } });
  });

  test('a machine that is down (connection refused) made nothing: the request stays pending, not uncertain', async () => {
    const id = await filed('the machine is down');
    await peer.close();
    const r = await approve(id);
    expect(r.status()).toBe(409);
    const j = await r.json();
    expect(j).toMatchObject({ started: false, refused: 'start' });
    expect(j.uncertain).toBeUndefined();
    expect(await status(id)).toBe('pending');
  });
});

test.describe.serial('#739 a start request nobody answers expires', () => {
  test.setTimeout(120000);
  let X;
  test.beforeAll(async () => { X = await boot739('c739x', 18310, { env: { WT_START_REQUEST_TTL_MS: '4000' } }); });
  test.afterAll(async () => { await stop739(X, []); });

  test('the scan retires the card, the request reads expired, and an Approve is refused', async () => {
    const { asker, owner, from } = X;
    const n0 = (await (await owner.get('/api/sessions')).json()).length;
    const r = await asker.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'nobody answers', from } });
    expect(r.status(), await r.text()).toBe(202);
    const id = (await r.json()).id;
    const pending = async () => ((await (await owner.get('/api/supervisor/state')).json()).cards || []).some((c) => c.id === id && !c.decision);
    expect(await pending()).toBe(true);
    // The sweep (not the clock: the status reads expired by the clock alone) takes it off the owner's queue.
    await until(async () => !(await pending()), 'the sweep to retire the expired card');
    expect((await (await asker.get(`/api/mc/start-request/${id}`)).json()).status).toBe('expired');
    const late = await owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'approve' } });
    expect(late.status()).toBeGreaterThanOrEqual(400);
    expect((await (await owner.get('/api/sessions')).json()).length).toBe(n0);
  });
});
