// @ts-check
// #763 - what the owner lets the Duet bridge do with no Approve per request (lib/mc-no-approve.js, config `mc.withoutApprove`):
// a message to a running session, and a hot restart. Off unless the config lists it; only for the bridge's own scoped credential;
// never a start, a close or an Azure DevOps change; a message never into a session that waits for the OWNER's answer, never into a
// question or a permission prompt, and always under a tag that says it is not the owner's word. What went this way stays on record.
const { test, expect } = require('@playwright/test');
const http = require('http');
const A = require('../lib/mc-no-approve');
const R = require('../lib/mc-start-request');
const M = require('../lib/mc-message-request');
const H = require('../lib/mc-restart-request');
const SP = require('../lib/safe-prompt');
const C = require('../lib/supervisor-cases');
const { classifyUserTurn, USER_KINDS, DUET_PROMPT_TAG } = require('../lib/user-turn');
const { formatSend } = require('../lib/wt-mcp-tools');
const { bootRig, DONE } = require('./mc-request-rig');
const { until, sleep } = require('./supervisor-rig');

const BOTH = { withoutApprove: ['message', 'hot-restart'] };
const NOW = 1_000_000_000_000;

test.describe('#763 without Approve: the rules (pure)', () => {
  const duet = R.askerOf(null, 'scoped:azure:duet-bridge');
  const ok = { mc: BOTH, asker: duet, scoped: true };

  test('nothing goes alone unless the config names it, and only a message and a hot restart ever can', () => {
    for (const mc of [null, undefined, {}, { withoutApprove: true }, { withoutApprove: 'message' }, { withoutApprove: ['*', 'all', 'start', 'close', 'close-request', 'ado-change', 'restart'] }]) {
      expect(A.allowedBy(mc), JSON.stringify(mc)).toEqual([]);
      for (const cls of Object.keys(R.REQUEST_CLASSES)) expect(A.goesAlone(cls, { ...ok, mc }), `${cls} ${JSON.stringify(mc)}`).toBe(false);
    }
    const all = { withoutApprove: [...Object.keys(R.REQUEST_CLASSES), ...A.ALLOWED] };
    expect(Object.keys(R.REQUEST_CLASSES).filter((cls) => A.goesAlone(cls, { ...ok, mc: all })).sort()).toEqual(['message', 'restart-request']);
    expect(A.goesAlone('restart-request', { ...ok, mc: { withoutApprove: ['message'] } })).toBe(false);
  });

  test('only the bridge\'s own scoped credential: never a session that calls itself one, never another token', () => {
    expect(A.goesAlone('message', ok)).toBe(true);
    expect(A.goesAlone('message', { ...ok, scoped: false })).toBe(false);
    expect(A.goesAlone('message', { ...ok, asker: R.askerOf({ id: 'x', name: 'duet-bridge' }, 'scoped:other') })).toBe(false);
    expect(A.goesAlone('message', { ...ok, asker: null })).toBe(false);
  });

  test('the tag says it is not the owner\'s word, is a system turn, and leaves the message its own words', () => {
    expect(DUET_PROMPT_TAG).toContain('not the owner\'s approval');
    const p = SP.promptOf({ text: 'run the tests', tag: 'duet', owner: true });
    expect(p).toEqual({ prompt: `${DUET_PROMPT_TAG} run the tests`, owner: true, notOwner: true });
    expect(classifyUserTurn(p.prompt)).toMatchObject({ kind: USER_KINDS.SYSTEM, from: 'Claude from Duet', body: 'run the tests' });
    expect(SP.promptOf({ text: 'x', tag: 'supervisor' })).not.toHaveProperty('notOwner');
  });

  test('the gated prompt refuses it where the session waits on the owner, and keeps every other refusal', () => {
    const row = { status: 'idle', agent: 'claude', agentReady: true };
    const brief = (on) => ({ reported: { wait: { on, what: 'may I do the cold restart?', at: NOW - 1000 } } });
    const ctx = { now: NOW, startedAt: NOW - 3600e3, cfg: null, owner: true };
    expect(SP.promptRefusal(row, { ...ctx, brief: brief('you'), notOwner: true })).toBe('owner-wait');
    expect(SP.promptRefusal(row, { ...ctx, brief: brief('you') })).not.toBe('owner-wait');
    expect(SP.promptRefusal(row, { ...ctx, brief: brief('self'), notOwner: true })).not.toBe('owner-wait');
    for (const [over, why] of [[{ status: 'waiting' }, 'waiting'], [{ blockedPrompt: { id: 'x' } }, 'blocked-prompt'], [{ inMenu: true }, 'menu']]) {
      expect(SP.promptRefusal({ ...row, .../** @type {any} */ (over) }, { ...ctx, notOwner: true }), String(why)).toBeTruthy();
    }
    // A decision it holds for the owner while it works on, and a question its last reply put without reporting it, count too.
    const held = { reported: { wait: { on: 'done' }, asks: [{ question: 'delete the old data?' }] } };
    const loose = { reported: {}, possibleAsk: { text: 'Should I delete the old data?', at: NOW - 1000 } };
    for (const b of [held, loose]) {
      expect(SP.promptRefusal(row, { ...ctx, brief: b, notOwner: true }), JSON.stringify(b)).toBe('owner-wait');
      expect(SP.promptRefusal(row, { ...ctx, brief: b })).not.toBe('owner-wait');
    }
    expect([A.waitsOnOwner({ wait: { on: 'done' }, openAsks: 1 }), A.waitsOnOwner({ wait: { on: 'done' }, openAsks: 0 })]).toEqual([true, false]);
    expect(M.waitsOut('owner-wait', NOW, NOW), 'never waited out: it is the owner\'s to decide').toBe(false);
  });

  test('the journal keeps that no Approve was pressed: under way, decided, and in what the caller and the owner read', () => {
    const card = { id: 'aaaa0001', cls: 'message', sessionId: 's', server: 'beta', name: 'parser', text: 'go on', at: NOW, decision: null, askedBy: 'k', asker: { name: 'scoped:duet-bridge', duet: true } };
    const s = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'sending', cardId: card.id, by: A.BY, why: 'not-idle', at: NOW + 1 }]);
    const k = s.cards[card.id];
    expect(A.isAlone(k)).toBe(true);
    expect(M.statusOf(k, NOW + 2)).toMatchObject({ status: 'pending', approved: true, withoutApprove: true, waitsFor: 'not-idle' });
    expect(C.cardView(k, null).request.said).toMatch(/^No Approve needed, as you set it\./);
    C.foldCases([{ event: 'decided', cardId: card.id, decision: 'approve', by: A.BY, outcome: 'delivered', at: NOW + 3 }], s);
    expect(M.statusOf(k, NOW + 4)).toMatchObject({ status: 'sent', withoutApprove: true });
    expect(C.cardView(k, null).withoutApprove).toBe(true);
    // One the owner approved says nothing of the kind.
    const o = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'sending', cardId: card.id, by: 'companion', why: 'not-idle', at: NOW + 1 }]);
    expect(C.cardView(o.cards[card.id], null).request.said).toMatch(/^Approved\./);
    C.foldCases([{ event: 'decided', cardId: card.id, decision: 'approve', by: 'companion', outcome: 'delivered', at: NOW + 3 }], o);
    expect(M.statusOf(o.cards[card.id], NOW + 4)).not.toHaveProperty('withoutApprove');
    // One that came back tells the caller it needs the Approve now; one the server died in keeps who let it through.
    const b = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'sending', cardId: card.id, by: A.BY, why: 'busy', at: NOW + 1 }, { event: 'send-stopped', cardId: card.id, why: 'owner-wait', said: 'x', at: NOW + 2 }]);
    const back = M.statusOf(b.cards[card.id], NOW + 3);
    expect(back).toMatchObject({ status: 'pending', unsent: 'owner-wait', withoutApprove: true });
    expect(formatSend(back, NOW + 3)).toMatch(/NOT SENT, and it needs the owner's Approve now/);
    for (const [by, alone] of [[A.BY, true], ['companion', undefined]]) {
      const d = C.foldCases([{ event: 'card', card, at: NOW }, { event: 'applying', cardId: card.id, by, at: NOW + 1 }]);
      expect(C.settleApplying(d)).toEqual([card.id]);
      expect(d.cards[card.id].withoutApprove).toBe(alone);
    }
  });

  test('a restart request names one known server and nothing else: it cannot ask for a cold one', () => {
    const servers = ['alpha', 'beta'];
    expect(H.parseRequest({ server: 'BETA' }, { scoped: true, servers })).toEqual({ value: { server: 'beta', from: null } });
    expect(H.parseRequest({ server: 'gamma' }, { scoped: true, servers }).error).toBe('server must be one of: alpha, beta');
    for (const extra of [{ cold: true }, { force: true }, { command: 'x' }]) expect(H.parseRequest({ server: 'beta', ...extra }, { scoped: true, servers }).error).toMatch(/unknown field/);
    expect(H.parseRequest({ server: 'beta' }, { servers }).error).toMatch(/^from is required/);
  });
});

test.describe.serial('#763 without Approve, end to end', () => {
  test.setTimeout(150000);
  /** @type {any} */ let X;
  /** @type {any} */ let beta;
  const asked = []; // what the stub peer `beta` was asked to do
  let answer = 200;
  test.beforeAll(async () => {
    beta = http.createServer((q, s) => {
      if (q.method === 'POST') asked.push({ url: q.url, auth: q.headers.authorization });
      s.writeHead(q.url === '/api/restart' ? answer : 404, { 'Content-Type': 'application/json' }); s.end('{"ok":true}');
    });
    await new Promise((r) => beta.listen(0, '127.0.0.1', () => r(null)));
    X = await bootRig('c763n', 19300, { config: { mc: { startCommand: 'echo', ...BOTH } }, peerUrl: `http://127.0.0.1:${beta.address().port}` });
    X.from = await X.open('w763-asker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); if (beta) await new Promise((r) => beta.close(() => r(null))); });

  const send = (who, session, text, from) => X.c[who].post('/api/mc/message-request', { data: { session, text, ...(from ? { from } : {}) } });
  const status = async (id) => (await X.c.bridge.get(`/api/mc/message-request/${id}`)).json();
  const screen = async (id) => (await (await X.c.owner.get(`/api/sessions/${id}/scrollback`)).json()).data || '';

  test('the bridge\'s message is typed at once, under its own tag, and stays on record; the same words from another caller wait for Approve', async () => {
    const to = await X.finished('w763-idle');
    const r = await send('bridge', to, 'walk without asking');
    expect(r.status(), await r.text()).toBe(202);
    const j = await r.json();
    expect(j).toMatchObject({ status: 'sent', withoutApprove: true });
    await until(async () => (await screen(to)).includes('walk without asking'), 'the message on the screen');
    expect((await screen(to)).replace(/\s+/g, ' ')).toContain('not the owner\'s approval] walk without asking');
    const k = await X.cardOf(j.id);
    expect(k).toMatchObject({ decision: 'approve', outcome: 'delivered', withoutApprove: true });
    expect(k.why).toBe('Asked by credential "scoped:duet-bridge". You let these go without your Approve; one that cannot go asks you.');
    expect((await X.state()).actions.some((a) => a.text === 'Without your Approve: walk without asking' && a.outcome === 'delivered')).toBe(true);

    const other = await send('asker', to, 'words of an agent', X.from);
    expect(await other.json()).toMatchObject({ status: 'pending' });
    await sleep(1500);
    expect(await screen(to)).not.toContain('words of an agent');
    expect((await X.decide('owner', (await other.json()).id, { decision: 'dismiss' })).status()).toBe(200);
  });

  test('a working session: it waits and is typed once, when the turn ends', async () => {
    const to = await X.open('w763-busy');
    await X.turn(to, DONE);
    await X.hook(to, { hook_event_name: 'UserPromptSubmit', session_id: '11111111-2222-4333-8444-555555555555', prompt: 'long work' });
    await until(async () => (await X.node(to))?.status === 'working', 'working in the scan');
    const j = await (await send('bridge', to, 'after your turn')).json();
    expect(j).toMatchObject({ status: 'pending', approved: true, withoutApprove: true, waitsFor: 'not-idle' });
    expect(await screen(to)).not.toContain('after your turn');
    await X.hook(to, { hook_event_name: 'Stop', session_id: '11111111-2222-4333-8444-555555555555' });
    await until(async () => (await status(j.id)).status === 'sent', 'sent by the scan');
    expect((await screen(to)).split('after your turn').length - 1).toBeGreaterThanOrEqual(1);
  });

  test('a session that waits on the owner: an ordinary request, typed only by the owner\'s Approve, as their word', async () => {
    const to = await X.open('w763-waits');
    await X.turn(to, { on: 'you', what: 'may I do the cold restart now?' });
    await until(async () => (await X.node(to))?.wait?.on === 'you', 'the wait in the scan');
    const j = await (await send('bridge', to, 'yes, go ahead')).json();
    expect(j.status).toBe('pending');
    expect(j).not.toHaveProperty('withoutApprove');
    await sleep(1500);
    expect(await screen(to)).not.toContain('yes, go ahead');
    expect((await X.decide('owner', j.id, { decision: 'approve' })).status()).toBe(200);
    await until(async () => (await screen(to)).includes('yes, go ahead'), 'typed after the Approve');
    expect((await screen(to)).replace(/\s+/g, ' ')).toContain('[web-terminal supervisor] yes, go ahead');
    expect(await status(j.id)).not.toHaveProperty('withoutApprove');
  });

  test('one that starts to wait on the owner while the message waits: it comes back to the owner, untyped', async () => {
    const to = await X.open('w763-turns');
    await X.turn(to, DONE);
    const conv = '11111111-2222-4333-8444-666666666666';
    await X.hook(to, { hook_event_name: 'UserPromptSubmit', session_id: conv, prompt: 'work' });
    await until(async () => (await X.node(to))?.status === 'working', 'working in the scan');
    const j = await (await send('bridge', to, 'sounds good')).json();
    expect(j).toMatchObject({ approved: true, withoutApprove: true });
    await X.report(to, { items: [{ ref: '#1', title: 'request spec', state: 'doing' }], wait: { on: 'you', what: 'delete the old data?' } });
    await X.hook(to, { hook_event_name: 'Stop', session_id: conv });
    const st = await until(async () => { const s = await status(j.id); return s.unsent ? s : null; }, 'back with the owner');
    expect(st).toMatchObject({ status: 'pending', unsent: 'owner-wait' });
    expect(await screen(to)).not.toContain('sounds good');
    expect((await X.cardOf(j.id)).request).toMatchObject({ state: 'unsent' });
  });

  test('a session that is done but holds a decision for the owner: an ordinary request', async () => {
    const to = await X.open('w763-holds');
    await X.turn(to, DONE);
    await X.report(to, { items: [{ ref: '#1', title: 'request spec', state: 'done' }], wait: { on: 'done' }, asks: [{ question: 'Delete the old data?', context: 'It is not used any more.',
      options: [{ label: 'Delete', consequence: 'It is gone.' }, { label: 'Keep', consequence: 'It stays.' }], recommended: 1 }] });
    await until(async () => (await X.node(to))?.openAsks === 1, 'the decision in the scan');
    const j = await (await send('bridge', to, 'yes, delete it')).json();
    expect(j).toMatchObject({ status: 'pending' });
    expect(j).not.toHaveProperty('withoutApprove');
    await sleep(1500);
    expect(await screen(to)).not.toContain('yes, delete it');
    expect((await X.decide('owner', j.id, { decision: 'dismiss' })).status()).toBe(200);
  });

  test('a start and a close from the bridge still wait for Approve', async () => {
    const to = await X.finished('w763-close');
    const c = await (await X.c.bridge.post('/api/mc/close-request', { data: { session: to } })).json();
    const s = await (await X.c.bridge.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'echo hello' } })).json();
    expect([c.status, s.status]).toEqual(['pending', 'pending']);
    const before = (await X.rows()).length;
    await sleep(2500);
    expect((await X.rows()).length).toBe(before);
    for (const id of [c.id, s.id]) await X.decide('owner', id, { decision: 'dismiss' });
  });

  test('a hot restart of a peer: asked once at once with this server\'s token; a refusal says so and leaves nothing waiting', async () => {
    answer = 403;
    const no = await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'beta' } });
    expect(no.status()).toBe(409);
    expect((await no.json()).error).toBe('beta was not restarted: it answered HTTP 403.');
    expect((await X.cards()).filter((k) => k.cls === 'restart-request' && !k.decision)).toEqual([]);
    answer = 200;
    asked.length = 0;
    const r = await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'beta' } });
    expect(r.status(), await r.text()).toBe(202);
    const j = await r.json();
    expect(j).toMatchObject({ server: 'beta', status: 'asked' });
    expect(asked.filter((a) => a.url === '/api/restart')).toEqual([{ url: '/api/restart', auth: 'Bearer x' }]);
    expect(await X.cardOf(j.id)).toMatchObject({ cls: 'restart-request', decision: 'approve', withoutApprove: true, sessionId: null });
    const again = await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'beta' } });
    expect(again.status(), 'not twice in a row').toBe(409);
    expect((await again.json()).error).toMatch(/^that server was restarted less than three minutes ago/);
    expect(asked.length).toBe(1);
    expect((await X.c.read.post('/api/mc/restart-request', { data: { server: 'beta' } })).status()).toBe(403);
  });

  test('another caller\'s restart request waits; the owner\'s Approve asks the peer once', async () => {
    const n = asked.length;
    const j = await (await X.c.asker.post('/api/mc/restart-request', { data: { server: 'beta', from: X.from } })).json();
    expect(j.status).toBe('pending');
    expect((await X.c.asker.post('/api/mc/restart-request', { data: { server: 'beta', from: X.from } })).status(), 'one at a time').toBe(409);
    expect((await X.cardOf(j.id)).request).toMatchObject({ ask: 'restart', facts: [{ label: 'Machine', value: 'beta' }] });
    expect(asked.length).toBe(n);
    const a = await X.decide('owner', j.id, { decision: 'approve' });
    expect(await a.json()).toMatchObject({ restarted: true });
    expect((await X.decide('owner', j.id, { decision: 'approve' })).status()).toBe(409);
    expect(asked.length).toBe(n + 1);
    expect((await (await X.c.asker.get(`/api/mc/restart-request/${j.id}`)).json()).status).toBe('asked');
  });

  test('this server itself: the decision is on disk before it goes down, so it is never asked twice', async () => {
    const j = await (await X.c.bridge.post('/api/mc/restart-request', { data: { server: 'alpha' } })).json();
    expect(j).toMatchObject({ server: 'alpha', status: 'asked' });
    await until(async () => X.S.log().includes('Restart requested via API (mc-restart-request)'), 'the restart in the log');
    await until(async () => { try { await X.c.owner.get('/api/version', { timeout: 1000 }); return false; } catch { return true; } }, 'the server gone');
    await X.restart();
    expect((await (await X.c.bridge.get(`/api/mc/restart-request/${j.id}`)).json()).status).toBe('asked');
    X.made.length = 0;
  });
});
