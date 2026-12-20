// @ts-check
// #769 - a scoped `bridge` token files a start or a message request, and NOTHING else on the supervisor's side.
// The request routes are #739 (start) and #756 (message); their own rules are tests/mc-start-request.spec.js and
// tests/mc-message-request.spec.js. This file proves the part a scoped credential adds, end to end on one isolated
// authority (the supervisor-cards rig, never the suite server and never a real claude):
//   - what the card says about who filed it (`scoped:<label>`, never the bare label a full bearer could share);
//   - the token cannot decide the card it filed (the door, not the asker check), nor can a sibling of the same label;
//   - the owner's own bearer, whatever its label, still approves it: the identities differ;
//   - a `read` token and a peer path cannot file or read a request.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const rt = require('../lib/scoped-tokens');
const R = require('../lib/mc-start-request');
const { emptyCwd } = require('./test-helpers');
const { ROOT, until, startServer, bearer } = require('./supervisor-rig');

const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const TAG = '[web-terminal supervisor]';
const DENIED = { error: 'This token is not granted that request' };
const PEER = `/cluster/${encodeURIComponent('http://127.0.0.1:9')}`;
const OWNER_LABEL = 'companion';

test.describe('#769 the asker key of a scoped credential (lib/mc-start-request.js)', () => {
  test('two tokens of one label are one asker; a label never equals a full bearer or a cookie', () => {
    const a = R.askerKey('scoped:duet-bridge');
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(R.askerKey('scoped:duet-bridge')).toBe(a);
    const others = ['scoped:other', 'scoped:companion', 'duet-bridge', 'bearer:duet-bridge', `bearer:${'ab'.repeat(32)}`, 'cookie:testuser', 'cookie:duet-bridge'];
    for (const other of others) expect(R.askerKey(other), other).not.toBe(a);
    // A scoped label that reads like the owner's own bearer label is still a different asker from every bearer.
    expect(R.askerKey(`scoped:${OWNER_LABEL}`)).not.toBe(R.askerKey(`bearer:${'cd'.repeat(32)}`));
    // The owner may approve what a scoped credential asked; a sibling token of the same label may not.
    expect(R.canApprove(a, R.askerKey(`bearer:${'cd'.repeat(32)}`))).toBe(true);
    expect(R.canApprove(a, R.askerKey('scoped:duet-bridge'))).toBe(false);
  });
});

/** One isolated authority (its own lease authority, supervisor on, a project `widgets`, Start work running `echo`), an
 *  asking session, an idle claude-agent target, the owner's full bearer (labelled like the companion's) and four
 *  scoped tokens minted into the rig's own `scoped-tokens.json`: two `bridge` of ONE label, a `read`, and a `bridge`
 *  labelled like the owner's bearer. */
async function bootRig(label, portBase) {
  const port = portBase + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const ownerTok = crypto.randomBytes(32).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt769r-'));
  const projectDir = emptyCwd('w769-project');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    serverName: 'alpha', publicUrl: url, cluster: [{ name: 'alpha', url }], leases: { authority: 'alpha' }, supervisor: {},
    projects: [{ id: 'widgets', name: 'Widgets', match: { repos: ['acme/widgets'], paths: [projectDir] } }],
    mc: { startCommand: 'echo' }, checkIn: { typingQuietMin: 0.01, deliverMs: 1000 },
  }));
  const t = (name) => ({ label: name, created: Date.now(), expires: Date.now() + 3600e3 });
  fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [ownerTok]: t(OWNER_LABEL) }));
  fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), '{}');
  const store = rt.createStore(path.join(dir, 'scoped-tokens.json'));
  const entries = {};
  const tok = {
    bridgeA: rt.mint(entries, 'duet-bridge', ['bridge']), bridgeB: rt.mint(entries, 'duet-bridge', ['bridge']),
    read: rt.mint(entries, 'spec-read', ['read']), companion: rt.mint(entries, OWNER_LABEL, ['bridge']),
  };
  store.save(entries);
  const S = await startServer(dir, port, label, { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300' });
  const owner = await bearer(S.base, ownerTok);
  const c = { owner };
  for (const k of Object.keys(tok)) c[k] = await bearer(S.base, tok[k]);
  const X = { dir, S, ownerTok, c, from: '', to: '', made: [], started: [], conv: '' };
  const create = async (name, data = {}) => {
    const r = await owner.post('/api/sessions', { data: { name, cwd: emptyCwd(name), ...data } });
    expect(r.ok(), await r.text()).toBe(true);
    const id = (await r.json()).id;
    X.made.push(id);
    return id;
  };
  X.from = await create('w769-asker');
  X.to = await create('w769-target', { agent: 'claude', autoCommand: LAUNCH });
  await until(async () => (await rows(X)).find((s) => s.id === X.to)?.agentReady === true, 'the target ready');
  await turn(X, 'Stop');
  await until(async () => {
    const ids = ((await (await owner.get('/api/supervisor/state')).json()).sessions || []).map((n) => n.id);
    return ids.includes(X.from) && ids.includes(X.to);
  }, 'both sessions in the scan');
  return X;
}
const rows = async (X) => (await X.c.owner.get('/api/sessions')).json();
/** Start a turn in the target (`UserPromptSubmit`), and end it when [last] is 'Stop'. */
async function turn(X, last) {
  const ctx = await pwRequest.newContext({ baseURL: X.S.base });
  const headers = { 'X-WT-Hook-Token': fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim(), 'X-WT-Session-ID': X.to };
  X.conv = X.conv || crypto.randomUUID();
  for (const ev of last === 'Stop' ? ['UserPromptSubmit', 'Stop'] : ['UserPromptSubmit']) {
    const r = await ctx.post('/api/hook', { headers, data: { hook_event_name: ev, session_id: X.conv, prompt: 'work' } });
    expect(r.status(), await r.text()).toBe(200);
  }
  await ctx.dispose();
  const want = last === 'Stop' ? 'idle' : 'working';
  await until(async () => (await rows(X)).find((s) => s.id === X.to)?.status === want, `the target ${want}`);
}
async function stopRig(X) {
  if (!X) return;
  for (const id of [...X.made, ...X.started]) { try { await X.c.owner.delete(`/api/sessions/${id}`); } catch { /* gone */ } }
  for (const k of Object.keys(X.c)) { try { await X.c[k].dispose(); } catch { /* gone */ } }
  try { await X.S.stop(); } catch { /* gone */ }
  try { fs.rmSync(X.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

test.describe.serial('#769 a bridge token files a request; only the owner decides it', () => {
  test.setTimeout(120000);
  /** @type {any} */ let X;
  const ask = (who, extra = {}) => X.c[who].post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'fix the build', from: X.from, ...extra } });
  const askMsg = (who, text, extra = {}) => X.c[who].post('/api/mc/message-request', { data: { session: X.to, text, from: X.from, ...extra } });
  const decide = (who, id, data) => X.c[who].post(`/api/supervisor/cards/${id}`, { data });
  const cards = async () => ((await (await X.c.owner.get('/api/supervisor/state')).json()).cards || []);
  const cardOf = async (id) => (await cards()).find((c) => c.id === id);
  const status = async (who, kind, id) => (await (await X.c[who].get(`/api/mc/${kind}-request/${id}`)).json()).status;
  const screen = async () => (await (await X.c.owner.get(`/api/sessions/${X.to}/scrollback`)).json()).data || '';
  /** The card's `askedBy` as stored (the state route never serves it). */
  const askedBy = (id) => {
    const file = path.join(X.dir, 'handoffs', 'supervisor-cases.jsonl');
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.event === 'card' && ev.card && ev.card.id === id) return ev.card.askedBy;
    }
    return undefined;
  };
  const refusedByDoor = async (r) => { expect(r.status()).toBe(403); expect(await r.json()).toEqual(DENIED); };

  test.beforeAll(async () => { X = await bootRig('c769r', 18620); });
  test.afterAll(async () => { await stopRig(X); });

  let first;
  test('a start request filed with a bridge token: the card names "scoped:duet-bridge", it reads pending, and nothing starts', async () => {
    const n = (await rows(X)).length;
    const r = await ask('bridgeA');
    expect(r.status(), await r.text()).toBe(202);
    first = (await r.json()).id;
    const k = await cardOf(first);
    expect(k).toMatchObject({ cls: 'start', decision: null, sessionId: X.from });
    expect(k.why).toContain('filed with credential "scoped:duet-bridge"');
    expect(k.why).not.toContain('credential "duet-bridge"');
    expect(k).not.toHaveProperty('askedBy');
    expect(askedBy(first)).toBe(R.askerKey('scoped:duet-bridge'));
    expect(await status('bridgeA', 'start', first)).toBe('pending');
    expect(await status('bridgeB', 'start', first)).toBe('pending');
    expect((await rows(X)).length).toBe(n);
  });

  test('no scoped token decides a card: the door refuses approve, dismiss and send, for the filer, its sibling, a read and a companion-labelled token', async () => {
    const n = (await rows(X)).length;
    for (const who of ['bridgeA', 'bridgeB', 'read', 'companion']) {
      for (const data of [{ decision: 'approve' }, { decision: 'dismiss' }, { decision: 'send', text: 'x' }]) {
        const r = await decide(who, first, data);
        await refusedByDoor(r); // the door, not the asker check: that answer carries `refused`
      }
    }
    expect(await status('bridgeA', 'start', first)).toBe('pending');
    expect((await rows(X)).length).toBe(n);
  });

  test('the owner approves a request a scoped token filed: Start work runs once and the request reads started', async () => {
    const n = (await rows(X)).length;
    const r = await decide('owner', first, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ started: true, server: 'alpha' });
    X.started.push(j.sessionId);
    expect((await rows(X)).length).toBe(n + 1);
    expect(await status('bridgeA', 'start', first)).toBe('started');
    expect((await decide('owner', first, { decision: 'approve' })).status()).toBe(409);
  });

  test('a read token files and reads no request, nor does a peer path; positive controls beside each', async () => {
    const before = (await cards()).length;
    await refusedByDoor(await ask('read'));
    await refusedByDoor(await askMsg('read', 'hello'));
    await refusedByDoor(await X.c.read.get(`/api/mc/start-request/${first}`));
    await refusedByDoor(await X.c.read.get('/api/mc/message-request/deadbeef'));
    // The request routes are never reachable through a peer, even with the grant that files them here.
    await refusedByDoor(await X.c.bridgeA.post(`${PEER}/api/mc/start-request`, { data: { project: 'widgets', server: 'alpha', task: 'x', from: X.from } }));
    await refusedByDoor(await X.c.bridgeA.post(`${PEER}/api/mc/message-request`, { data: { session: X.to, text: 'x', from: X.from } }));
    await refusedByDoor(await X.c.bridgeA.get(`${PEER}/api/mc/start-request/${first}`));
    // Controls: the same read token is served what it is granted, the bridge token reads the status it is granted.
    expect((await X.c.read.get('/api/scoped-token/self')).status()).toBe(200);
    expect((await X.c.bridgeA.get(`/api/mc/start-request/${first}`)).status()).toBe(200);
    expect((await cards()).length).toBe(before);
  });

  test('two tokens of one label are one asker and both file; a bridge token labelled like the owner\'s bearer shows scoped:companion, and the owner still approves it', async () => {
    const second = await ask('bridgeB', { task: 'a second task' });
    expect(second.status(), await second.text()).toBe(202);
    const sid = (await second.json()).id;
    const third = await ask('companion', { task: 'a third task' });
    expect(third.status(), await third.text()).toBe(202);
    const tid = (await third.json()).id;
    expect(askedBy(sid)).toBe(askedBy(first));
    expect(askedBy(tid)).toBe(R.askerKey('scoped:companion'));
    expect(askedBy(tid)).not.toBe(R.askerKey(`bearer:${X.ownerTok}`));
    const k = await cardOf(tid);
    expect(k.why).toContain('filed with credential "scoped:companion"');
    expect(k.why).not.toContain('credential "companion"');
    // The owner's bearer carries the same bare label as that token, and is still not the asker.
    const ok = await decide('owner', tid, { decision: 'approve' });
    expect(ok.status(), await ok.text()).toBe(200);
    X.started.push((await ok.json()).sessionId);
    expect(await status('companion', 'start', tid)).toBe('started');
    expect((await decide('owner', sid, { decision: 'dismiss' })).status()).toBe(200);
    expect(await status('bridgeB', 'start', sid)).toBe('dismissed');
  });

  let msg;
  test('a message request filed with a bridge token types nothing and reads pending; no scoped token decides it', async () => {
    msg = (await (await askMsg('bridgeA', 'run the parser tests again')).json()).id;
    expect(msg).toMatch(/^[0-9a-f]{8}$/);
    const k = await cardOf(msg);
    expect(k).toMatchObject({ cls: 'message', decision: null, sessionId: X.to, title: 'Send a message', text: 'run the parser tests again' });
    expect(k.why).toContain('filed with credential "scoped:duet-bridge"');
    expect(askedBy(msg)).toBe(R.askerKey('scoped:duet-bridge'));
    expect(await status('bridgeA', 'message', msg)).toBe('pending');
    expect(await status('bridgeB', 'message', msg)).toBe('pending');
    for (const who of ['bridgeA', 'bridgeB', 'companion']) {
      await refusedByDoor(await decide(who, msg, { decision: 'approve' }));
      await refusedByDoor(await decide(who, msg, { decision: 'send', text: 'something else' }));
    }
    expect(await status('bridgeA', 'message', msg)).toBe('pending');
    expect(await screen()).not.toContain(TAG);
  });

  test('the owner approves it: the message is typed once and the request reads sent', async () => {
    const ok = await decide('owner', msg, { decision: 'approve' });
    expect(ok.status(), await ok.text()).toBe(200);
    expect((await ok.json()).delivered).toBe(true);
    expect(await status('bridgeA', 'message', msg)).toBe('sent');
    await until(async () => (await screen()).includes(`${TAG} run the parser tests again`), 'the message on the target\'s screen');
    expect((await decide('owner', msg, { decision: 'approve' })).status()).toBe(409);
  });

  test('a message request from a bridge token labelled like the owner\'s bearer shows scoped:companion, and the owner still approves it', async () => {
    await turn(X, 'Stop'); // the fake agent starts no turn for the message typed before, and one in flight refuses the next
    const r = await askMsg('companion', 'a word from the companion-labelled token');
    expect(r.status(), await r.text()).toBe(202);
    const id = (await r.json()).id;
    const k = await cardOf(id);
    expect(k.why).toContain('filed with credential "scoped:companion"');
    expect(k.why).not.toContain('credential "companion"');
    expect(askedBy(id)).toBe(R.askerKey('scoped:companion'));
    const ok = await decide('owner', id, { decision: 'approve' });
    expect(ok.status(), await ok.text()).toBe(200);
    expect(await status('companion', 'message', id)).toBe('sent');
    await until(async () => (await screen()).includes(`${TAG} a word from the companion-labelled token`), 'the second message on the screen');
  });
});
