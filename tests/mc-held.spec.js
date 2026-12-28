// @ts-check
// #882 - a Done, a park message or a "Tell it" its session cannot take at that moment is HELD and told by itself,
// once. Pure rules first (lib/mc-held.js and what reads it), then isolated servers that are their own lease
// authority (the supervisor rig; never a real claude): each test there is one edge case of the issue.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const H = require('../lib/mc-held');
const N = require('../lib/mc-needs');
const R = require('../lib/mc-start-request');
const M = require('../lib/mc-message-request');
const { createMcState } = require('../lib/mc-state');
const { promptOf, promptRefusal } = require('../lib/safe-prompt');
const { emptyCwd } = require('./test-helpers');
const { ROOT, sleep, until, startServer, bearer } = require('./supervisor-rig');

const NOW = 1_800_000_000_000;
const TAG = '[web-terminal supervisor]';
const WHAT = { at: NOW - 60_000, what: 'try the build' };
const CARD = { id: 'alpha|s1|action:5', kind: 'action', server: 'alpha', sessionId: 's1', sessionName: 'parser', what: WHAT.what, askedAt: WHAT.at,
  why: { blocks: 1, blockedSessions: [], subjects: [], severity: null, ageMin: 1, text: 'x' }, rank: 1 };
const rec = (over = {}) => ({ ...N.actionSending(CARD, NOW), ...over });
const idle = (wait = null) => ({ id: 's1', server: 'alpha', status: 'idle', wait });

test.describe('#882 held messages (pure rules)', () => {
  test('every reason an approved message waits out holds a Done; a session that can never take it does not', () => {
    for (const why of Object.keys(R.WAITS_FOR)) {
      expect(H.outcome('done', rec(), { why }, { now: NOW + 1 }).rec, why).toMatchObject({ state: 'held', why, since: NOW });
    }
    for (const why of M.LASTING) expect(H.outcome('done', rec(), { why }, { now: NOW }).rec, why).toMatchObject({ state: 'refused', why });
    expect(H.outcome('done', rec(), { why: 'session not found', gone: true }, { now: NOW }).rec).toMatchObject({ state: 'refused', why: 'session-closed' });
    // `not-idle` with a question on its screen says so.
    expect(H.outcome('done', rec(), { why: 'not-idle' }, { node: { status: 'waiting' }, now: NOW }).rec.why).toBe('waiting');
  });

  test('delivered, or maybe typed, is final: never held, never sent again', () => {
    expect(H.outcome('done', rec(), { delivered: true }, { now: NOW }).rec.state).toBe('delivered');
    for (const d of [{ uncertain: true }, { why: 'HTTP 502', mayHaveLanded: true }]) {
      expect(H.outcome('done', rec(), d, { now: NOW }).rec.state).toBe('uncertain');
    }
    for (const state of ['sending', 'uncertain', 'held']) expect(N.actionDonePlan(CARD, rec({ state })), state).toMatchObject({ already: { state } });
  });

  test('a time limit: an hour from the press it is given up, however free the session is', () => {
    const held = rec({ state: 'held', why: 'not-idle' });
    expect(H.attempt('done', held, { node: idle(), retry: true, now: NOW + R.TTL_MS - 1 }).send).toBeTruthy();
    expect(H.attempt('done', held, { node: idle(), retry: true, now: NOW + R.TTL_MS })).toEqual({ end: 'not-idle' });
    expect(H.ended('done', held, 'not-idle', NOW + R.TTL_MS).rec).toMatchObject({ state: 'refused', why: 'not-idle' });
  });

  test('a scan asks only a session that may take it, and one its server no longer lists (it answers: closed)', () => {
    const held = rec({ state: 'held', why: 'not-idle' });
    const at = { retry: true, now: NOW + 1 };
    expect(H.attempt('done', held, { node: { status: 'working' }, ...at })).toEqual({ hold: 'not-idle' });
    expect(H.attempt('done', held, { node: { status: 'waiting' }, ...at })).toEqual({ hold: 'waiting' });
    expect(H.attempt('done', held, { node: { status: 'idle', composerDraft: true }, ...at })).toEqual({ hold: 'draft' });
    expect(H.attempt('done', held, { node: null, serverRead: false, ...at })).toEqual({ hold: 'not-in-scan' });
    expect(H.attempt('done', held, { node: null, serverRead: true, ...at }).send).toMatchObject({ owner: true, action: WHAT });
  });

  test('which wait it answers is decided when it is typed: the same action, or none; another one drops it', () => {
    const held = rec({ state: 'held', why: 'not-idle' });
    const at = { retry: true, now: NOW + 1 };
    // No wait (a person's prompt ended it): delivered, and nothing is named to clear.
    expect(H.attempt('done', held, { node: idle(), ...at }).send).not.toHaveProperty('clearWait');
    // The same action reported again: that wait is cleared with it.
    const again = { on: 'you', what: WHAT.what, at: NOW, since: NOW };
    expect(H.attempt('done', held, { node: idle(again), ...at }).send).toMatchObject({ expectWaitAt: NOW, clearWait: true });
    for (const w of [{ on: 'self', what: 'building', at: NOW }, { on: 'done', what: 'x', at: NOW }, { on: 'you', what: 'pick a schema', at: NOW }]) {
      expect(H.attempt('done', held, { node: idle(w), ...at }), w.what).toEqual({ end: 'superseded' });
    }
    expect(H.ended('done', held, 'superseded', NOW)).toMatchObject({ drop: true, rec: { state: 'refused', why: 'superseded' } });
  });

  test('the session\'s own server judges the action, last: a report made mid-turn is not its last word', () => {
    const p = promptOf({ text: 'x', owner: true, action: { at: WHAT.at, what: WHAT.what } });
    expect(p).toMatchObject({ action: { at: WHAT.at, what: WHAT.what } });
    expect(promptOf({ text: 'x', action: { what: 5 } }).error).toContain('action must be');
    const row = { id: 's1', status: 'idle', agent: 'claude', agentReady: true };
    const brief = (wait) => ({ reported: { wait } });
    const ctx = { startedAt: 0, inputAt: undefined, now: NOW, owner: true, action: WHAT };
    const other = { on: 'self', what: 'building', at: NOW - 1 };
    expect(promptRefusal(row, { ...ctx, brief: brief(other) })).toBe('superseded');
    expect(promptRefusal({ ...row, status: 'working' }, { ...ctx, brief: brief(other) })).toBe('not-idle');
    expect(promptRefusal(row, { ...ctx, brief: brief(null) })).toBeNull();
    expect(promptRefusal(row, { ...ctx, brief: brief({ on: 'you', kind: 'action', what: WHAT.what, at: NOW - 1 }) })).toBeNull();
    // With `action`, the older `expectWaitAt` does not refuse on its own.
    expect(promptRefusal(row, { ...ctx, brief: brief(null), expectWaitAt: WHAT.at })).toBeNull();
    for (const [over, why] of [[{ freeze: true }, 'usage-freeze'], [{ hold: true }, 'restart-hold'], [{ draft: true }, 'draft']]) {
      expect(promptRefusal(row, { ...ctx, ...over, brief: brief(null) })).toBe(why);
      expect(H.heldOn('done', why, NOW, NOW), why).toBe(true);
    }
  });

  test('park and Tell: a wait that is over ends them quietly; a delivered Tell is not kept', () => {
    const base = { since: NOW, to: { sessionId: 's1' }, body: { text: 't', tag: 'supervisor', expectWaitAt: NOW } };
    expect(H.outcome('park', base, { why: 'stale' }, { now: NOW })).toMatchObject({ quiet: true, rec: { state: 'none', why: 'moved-on' } });
    expect(H.outcome('tell', base, { why: 'stale' }, { now: NOW })).toMatchObject({ drop: true });
    expect(H.outcome('tell', base, { delivered: true }, { now: NOW })).toMatchObject({ drop: true });
    expect(H.attempt('park', { ...base, state: 'held', why: 'draft' }, { node: idle(), retry: true, now: NOW }).send).toEqual({ ...base.body, owner: true });
  });

  test('a machine that did not answer is waited for at the press too; a server that ignores `action` is named the pressed wait', () => {
    const press = { retry: false, now: NOW + 1 };
    for (const kind of ['done', 'park', 'tell']) expect(H.attempt(kind, rec(), { node: null, serverRead: false, ...press }), kind).toEqual({ hold: 'not-in-scan' });
    const blocked = H.attempt('done', rec(), { node: { status: 'working' }, ...press }).send;
    expect(blocked).toMatchObject({ expectWaitAt: WHAT.at, action: WHAT });
    expect(blocked).not.toHaveProperty('clearWait');
    // A scan's try with no wait to name names none: such a server would refuse it for ever.
    expect(H.attempt('done', rec({ state: 'held', why: 'stale' }), { node: idle(), retry: true, now: NOW + 1 }).send).not.toHaveProperty('expectWaitAt');
    // Its `stale` keeps a Done held, for a scan to judge; a Tell about a wait that is over is dropped.
    expect(H.outcome('done', rec(), { why: 'stale' }, { now: NOW + 1 })).toMatchObject({ rec: { state: 'held', why: 'stale' } });
  });

  test('a Done maybe told answers only its own report: the same words asked later get their own Done', () => {
    const later = { ...CARD, id: 'alpha|s1|action:9', askedAt: NOW + 60_000 };
    for (const state of ['uncertain', 'sending']) {
      expect(N.doneRecordOf({ [CARD.id]: rec({ state }) }, later), state).toBeUndefined();
      expect(N.doneRecordOf({ [CARD.id]: rec({ state }) }, { ...CARD, id: 'other' }), state).toMatchObject({ state });
    }
    expect(N.doneRecordOf({ [CARD.id]: rec({ state: 'held', why: 'not-idle' }) }, later)).toMatchObject({ state: 'held' });
  });

  test('every reason a message is waited out has words for when it is given up', () => {
    for (const why of Object.keys(R.WAITS_FOR)) expect(N.refusalWords(why), why).not.toBe(why);
    // One a restart cut in the middle of its send: maybe told, never sent again.
    expect(H.cut(rec(), NOW + 5)).toMatchObject({ rec: { state: 'uncertain', why: null, at: NOW + 5 } });
  });

  test('the wire an app from before it reads: not told, why, and nothing more to press', () => {
    // A held Done reads done on every app; `held` tells a newer one it is told later.
    const waits = rec({ state: 'held', why: 'not-idle' });
    expect(N.doneAnswer(waits)).toEqual({ delivered: true, held: true, waitsFor: 'it is working', whenTurnEnds: true });
    expect(N.withDone(CARD, { [CARD.id]: waits }).done).toMatchObject({ state: 'delivered', held: true, refused: null, reason: null });
    expect(N.doneAnswer(rec({ state: 'held', why: 'draft' }))).toMatchObject({ whenTurnEnds: false });
    // A park message and a Tell say they are not told yet, and offer no second send.
    expect(N.tellAnswer(waits)).toMatchObject({ delivered: false, held: true, refused: 'held', reason: 'it is working; it is told by itself as soon as it can take it' });
    const todo = { id: 't-1', cardId: 'c', createdAt: NOW, state: 'open', park: { state: 'held', why: 'draft', at: NOW } };
    expect(N.publicTodo(todo).park).toMatchObject({ state: 'none', held: true, refused: 'held' });
    expect(N.parkedAnswer(todo)).toMatchObject({ delivered: false, held: true, refused: 'held' });
    expect(N.applyAction(todo, 'park', NOW)).toEqual({ todo, same: true });
  });

  test('a held Done leaves the list at the press; one given up is listed again for an hour', () => {
    const list = (r, node = { id: 's1', server: 'alpha', status: 'working', items: [] }, now = NOW + 1) =>
      N.buildNow({ nodes: [node], view: { subjects: [], servers: [] }, actionsDone: { [CARD.id]: r }, now }).actions;
    expect(list(rec({ state: 'held', why: 'not-idle' }))).toEqual([]);
    expect(list(rec({ state: 'delivered' }))).toEqual([]);
    expect(list(rec({ state: 'refused', why: 'no-agent' })), 'refused at the press: said then').toEqual([]);
    const lost = rec({ state: 'refused', why: 'session-closed', lost: true });
    expect(list(lost)).toMatchObject([{ id: CARD.id, done: { refused: 'session-closed', reason: 'its session was closed' } }]);
    expect(list(lost, undefined, NOW + N.DONE_SHOWN_MS + 1)).toEqual([]);
    // The same action reported again while held is not listed either; a press on its new id is the same Done.
    const reported = { id: 's1', server: 'alpha', status: 'idle', items: [], reason: { kind: 'you', text: WHAT.what },
      wait: { on: 'you', kind: 'action', what: WHAT.what, at: NOW, since: NOW, steps: ['a'] } };
    const [two] = list(rec({ state: 'refused', why: 'no-agent' }), reported);
    expect(two.id).not.toBe(CARD.id);
    const held = { [CARD.id]: rec({ state: 'held', why: 'not-idle' }) };
    expect(list(held[CARD.id], reported)).toEqual([]);
    expect(N.actionDonePlan(two, N.doneRecordOf(held, two))).toMatchObject({ already: { state: 'held' } });
  });

  test('the records survive a restart; a held one without what a try needs is dropped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt882-state-'));
    const file = path.join(dir, 'mc.json');
    try {
      const a = createMcState({ file, log: () => {}, now: () => NOW });
      const held = rec({ state: 'held', why: 'draft' });
      a.setActionsDone({ [CARD.id]: held, bad: { state: 'held', why: 'draft', at: NOW } }, { now: true });
      a.setTells({ c: rec({ state: 'held', why: 'draft' }) }, { now: true });
      a.seeActions([{ ...CARD, done: null }]);
      a.flush();
      const b = createMcState({ file, log: () => {}, now: () => NOW });
      expect(b.actionsDone()).toEqual({ [CARD.id]: held });
      expect(Object.keys(b.tells())).toEqual(['c']);
      expect(b.seenCard(CARD.id)).toMatchObject({ id: CARD.id, kind: 'action' });
      expect(b.seenCard(CARD.id)).not.toHaveProperty('rank');
      expect(b.seenCard('constructor')).toBeNull();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// #626: a typed prompt is a bracketed paste, and bash redraws a pasted line: one send would count as two.
const LAUNCH = "bind 'set enable-active-region off'; printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const hookToken = () => fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim();

/** One isolated authority. [X.env] points its state, freeze and fake-gh files into its own folder. */
async function boot(label, portBase, { env = {}, checkIn = { typingQuietMin: 0.01, deliverMs: 1000 } } = {}) {
  const port = portBase + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const token = crypto.randomBytes(32).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt882-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'alpha', publicUrl: url, cluster: [{ name: 'alpha', url }],
    leases: { authority: 'alpha' }, supervisor: {}, checkIn }));
  fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: 'companion', created: Date.now(), expires: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), '{}');
  // A stand-in for gh: it answers what pr.json says.
  fs.writeFileSync(path.join(dir, 'gh.js'), "process.stdout.write(require('fs').readFileSync(require('path').join(__dirname, 'pr.json'), 'utf8'));");
  const X = { dir, port, label, made: [], owner: null, S: null, stateFile: path.join(dir, 'mc-state.json'), freezeFile: path.join(dir, 'usage-freeze.json'),
    env: { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300', WT_MC_STATE_FILE: path.join(dir, 'mc-state.json'),
      WT_USAGE_FREEZE_FILE: path.join(dir, 'usage-freeze.json'), WT_SUPERVISOR_GH_SCRIPT: path.join(dir, 'gh.js'), ...env } };
  X.S = await startServer(dir, port, label, X.env);
  X.owner = await bearer(X.S.base, token);
  return X;
}
async function stop(X) {
  if (!X) return;
  await clean(X);
  try { await X.owner.dispose(); } catch { /* gone */ }
  try { await X.S.stop(); } catch { /* gone */ }
  try { fs.rmSync(X.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
async function clean(X) {
  for (const id of X.made.splice(0)) { try { await X.owner.delete(`/api/sessions/${id}`); } catch { /* gone */ } }
}

const rowOf = async (X, id) => (await (await X.owner.get('/api/sessions')).json()).find((s) => s.id === id);
async function hook(X, id, event, body = {}) {
  const c = await pwRequest.newContext({ baseURL: X.S.base });
  const r = await c.post('/api/hook', { headers: { 'X-WT-Hook-Token': hookToken(), 'X-WT-Session-ID': id }, data: { hook_event_name: event, session_id: `conv-${id}`, ...body } });
  expect(r.status(), await r.text()).toBe(200);
  await c.dispose();
}
/** The person writes to it (ends its wait, starts a turn), or the turn ends. */
async function works(X, id) { await hook(X, id, 'UserPromptSubmit', { prompt: 'the answer' }); await until(async () => (await rowOf(X, id))?.status === 'working', 'working'); }
async function ends(X, id) { await hook(X, id, 'Stop'); await until(async () => (await rowOf(X, id))?.status === 'idle', 'idle'); }
async function report(X, id, body) {
  const c = await pwRequest.newContext({ baseURL: X.S.base });
  const r = await c.post(`/api/session/${id}/report`, { data: { headline: 'h', ...body }, headers: { 'X-WT-Hook-Token': hookToken() } });
  expect(r.status(), await r.text()).toBe(200);
  await c.dispose();
}
/** A ready fake agent that ran one turn and is idle, in the scan. */
async function agent(X, name) {
  const r = await X.owner.post('/api/sessions', { data: { name, cwd: emptyCwd(name), agent: 'claude', autoCommand: LAUNCH } });
  expect(r.ok(), await r.text()).toBe(true);
  const id = (await r.json()).id;
  X.made.push(id);
  await until(async () => (await rowOf(X, id))?.agentReady === true, 'ready');
  await works(X, id);
  await ends(X, id);
  await until(async () => ((await (await X.owner.get('/api/supervisor/state')).json()).sessions || []).some((n) => n.id === id), 'in the scan');
  return id;
}
const now = async (X) => (await (await X.owner.get('/api/mc/now')).json());
const cardsOf = async (X, id) => (await now(X)).actions.filter((c) => c.sessionId === id);
const action = (what, extra = {}) => ({ on: 'you', kind: 'action', what, steps: ['Do it'], ...extra });
/** An idle agent waiting on action [what], and its card. */
async function waiting(X, name, what, extra = {}, items = undefined) {
  const id = await agent(X, name);
  await report(X, id, { wait: action(what, extra), ...(items ? { items } : {}) });
  const card = await until(async () => (await cardsOf(X, id))[0], 'the action card');
  return { id, card };
}
const done = async (X, cardId) => {
  const r = await X.owner.post('/api/mc/actions/done', { data: { cardId } });
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()).done;
};
const lineOf = (what) => `${TAG} [Mission Control] Done: ${what}. The user did it; carry on.`;
const screen = async (X, id) => (await (await X.owner.get(`/api/sessions/${id}/scrollback`)).text());
const count = async (X, id, text) => (await screen(X, id)).split(text).length - 1;
/** [text] typed into [id] once, and not again over the next scans. */
async function once(X, id, text) {
  await until(async () => (await count(X, id, text)) >= 1, `"${text}" in the terminal`);
  await sleep(3000);
  expect(await count(X, id, text)).toBe(1);
}
/** A person's terminal with [text] left unsent in the box. */
async function draft(X, id, text) {
  const login = await fetch(`${X.S.base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ user: 'testuser', password: 'testpass:colon' }) });
  const ws = new WebSocket(`${X.S.base.replace('http', 'ws')}/ws/${id}`, { headers: { Cookie: (login.headers.get('set-cookie') || '').split(';')[0] } });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  ws.send(JSON.stringify({ mode: 'active' }));
  await sleep(600);
  ws.send(text);
  await sleep(1500);
  return { send: (s) => ws.send(s), async clear() { for (let i = 0; i < text.length; i++) { ws.send(String.fromCharCode(0x7f)); await sleep(20); } await sleep(200); }, close: () => ws.close() };
}

test.describe.serial('#882 held and told by itself (real server)', () => {
  test.setTimeout(150000);
  let X;
  test.beforeAll(async () => {
    X = await boot('h882', 19240, { env: { WT_FCM_TEST: '1', WT_PUSH_PROVIDER: 'fcm' } });
    const reg = await X.owner.post('/api/push/devices', { data: { fcmToken: `fcm-882-${crypto.randomUUID()}`, deviceName: 'spec' } });
    expect(reg.ok(), await reg.text()).toBe(true);
  });
  test.afterEach(async () => { await clean(X); });
  test.afterAll(async () => { await stop(X); });

  test('the person answers its question, then presses Done: held, one message when the turn ends (1, 2, 4, 10)', async () => {
    const { id, card } = await waiting(X, 'w882-busy', 'try alpha');
    await works(X, id); // the answer: the wait is gone and the session is mid-turn
    await until(async () => (await cardsOf(X, id)).length === 0, 'the card to leave the list');
    // Two devices at once: one is held, the other is told it already is.
    const both = await Promise.all([done(X, card.id), done(X, card.id)]);
    for (const d of both) expect(d).toMatchObject({ delivered: true, held: true, waitsFor: 'it is working', whenTurnEnds: true });
    expect(both.filter((d) => d.already)).toHaveLength(1);
    await sleep(3500); // past the view's cache; scans in between type nothing into a session that works
    expect(await cardsOf(X, id), 'gone at the press').toEqual([]);
    expect(await screen(X, id)).not.toContain(TAG);
    await ends(X, id);
    await once(X, id, lineOf('try alpha'));
    await until(async () => (await cardsOf(X, id)).length === 0, 'the card gone');
    expect(await done(X, card.id)).toEqual({ delivered: true, already: true });
  });

  test('the same action reported again while held: one card, one message, that wait cleared (3, 4)', async () => {
    const { id, card } = await waiting(X, 'w882-again', 'try beta');
    await works(X, id);
    expect(await done(X, card.id)).toMatchObject({ held: true });
    await report(X, id, { wait: action('try beta') });
    await sleep(3500);
    expect(await cardsOf(X, id), 'reported again: still not listed').toEqual([]);
    expect(await done(X, card.id)).toMatchObject({ held: true, already: true });
    await ends(X, id);
    await once(X, id, lineOf('try beta'));
    expect((await rowOf(X, id)).brief.wait).toBeNull();
  });

  test('it reported something else while held: dropped quietly, that wait left alone (3)', async () => {
    for (const [name, wait] of [['w882-self', { on: 'self', what: 'building' }], ['w882-done', { on: 'done', what: 'all merged' }]]) {
      const { id, card } = await waiting(X, name, `try ${name}`);
      await works(X, id);
      expect(await done(X, card.id)).toMatchObject({ held: true });
      await report(X, id, { wait });
      await ends(X, id);
      await until(async () => !(JSON.parse(fs.readFileSync(X.stateFile, 'utf8')).actionsDone || {})[card.id], 'the held Done dropped');
      expect(await screen(X, id)).not.toContain(lineOf(`try ${name}`));
      expect((await rowOf(X, id)).brief.wait).toMatchObject({ on: wait.on, what: wait.what });
      // Pressed again on the old card: answered, with why.
      expect(await done(X, card.id)).toEqual({ delivered: false, refused: 'superseded', reason: 'it reports something else now' });
    }
  });

  test('a draft in the box, and a usage freeze: held, never typed over (6)', async () => {
    const { id, card } = await waiting(X, 'w882-draft', 'try gamma', { ref: 'ado:8821' }, [{ ref: 'ado:8821', title: 'Gamma', state: 'in-progress' }]);
    const box = await draft(X, id, 'half a thought');
    try {
      expect(await done(X, card.id)).toMatchObject({ held: true, waitsFor: 'there is unsent text in its box: send it or clear it', whenTurnEnds: false });
      const subj = await (await X.owner.get('/api/mc/subjects/ado:8821')).json();
      expect(subj.subject.needsYou).toMatchObject({ id: card.id, done: { held: true, state: 'delivered' } });
      await sleep(3500);
      expect(await cardsOf(X, id), 'gone at the press').toEqual([]);
      expect(await screen(X, id)).not.toContain(TAG);
      expect((await rowOf(X, id)).composerDraft, 'the draft untouched').toBeTruthy();
      fs.writeFileSync(X.freezeFile, JSON.stringify({ at: Date.now(), why: 'test' }));
      await box.clear();
      await sleep(3000);
      expect(await screen(X, id)).not.toContain(TAG);
      fs.rmSync(X.freezeFile);
      await once(X, id, lineOf('try gamma'));
    } finally { box.close(); fs.rmSync(X.freezeFile, { force: true }); }
  });

  test('#915 a card that only the supervisor knows of (an unsent draft) takes More context, Later and To my to-do', async () => {
    const id = await agent(X, 'w915-draft');
    const box = await draft(X, id, 'half a thought');
    try {
      const card = await until(async () => (await now(X)).answerNow.find((c) => c.sessionId === id && c.kind === 'draft'), 'the draft card');
      const context = await X.owner.get(`/api/mc/questions/${encodeURIComponent(card.id)}/context?level=ask`);
      expect(context.status(), await context.text()).toBe(200);
      const later = await X.owner.post('/api/mc/later', { data: { cardId: card.id, hours: 1 } });
      expect(later.status(), await later.text()).toBe(200);
      expect((await X.owner.post('/api/mc/later/cancel', { data: { cardId: card.id } })).status()).toBe(200);
      const todo = await X.owner.post('/api/mc/todo', { data: { cardId: card.id } });
      expect(todo.status(), await todo.text()).toBe(200);
      expect((await todo.json()).todo).toMatchObject({ cardId: card.id, park: { state: 'none' } });
    } finally { box.close(); }
  });

  test('the prompt that says an action was done ends the wait that still asks for it, however it was reported', async () => {
    const { id, card } = await waiting(X, 'w882-ends', 'try theta');
    const r = await X.owner.post(`/api/sessions/${id}/prompt`, { data: { text: 'done it', tag: 'supervisor', owner: true, action: { at: card.askedAt - 1000, what: 'try theta' } } });
    expect(r.status(), await r.text()).toBe(200);
    await until(async () => (await rowOf(X, id))?.brief.wait === null, 'the wait cleared');
  });

  test('its session closed while held: given up and said so; nobody else is told (7)', async () => {
    const { id, card } = await waiting(X, 'w882-closed', 'try delta');
    const other = await agent(X, 'w882-other');
    await works(X, id);
    expect(await done(X, card.id)).toMatchObject({ held: true });
    const sink = [];
    const drain = async () => { sink.push(...(await (await X.owner.get('/api/push/test-sink')).json()).items); return sink; };
    await drain();
    sink.length = 0;
    await X.owner.delete(`/api/sessions/${id}`);
    const after = await until(async () => { const c = (await now(X)).actions.find((x) => x.id === card.id); return c && !c.done.held ? c : null; }, 'the card given up');
    expect(after.done).toMatchObject({ refused: 'session-closed', reason: 'its session was closed' });
    expect(await screen(X, other)).not.toContain(TAG);
    const said = () => sink.filter((p) => p.data && p.data.kind === 'owner-wait' && p.data.sessionId === id); // a push carries no words
    await until(async () => { await drain(); return said().length > 0; }, 'the push');
    await sleep(2000);
    await drain();
    expect(said()).toHaveLength(1);
  });

  test('the PR it names is looked up before anything is held (9)', async () => {
    fs.writeFileSync(path.join(X.dir, 'pr.json'), JSON.stringify({ state: 'OPEN' }));
    const { id, card } = await waiting(X, 'w882-pr', 'merge the PR', { target: { kind: 'pr', provider: 'github', repo: 'o/r', number: 12 } });
    await works(X, id);
    const open = await done(X, card.id);
    expect(open).toMatchObject({ delivered: false, checked: false });
    expect(open).not.toHaveProperty('held');
    const records = fs.existsSync(X.stateFile) ? JSON.parse(fs.readFileSync(X.stateFile, 'utf8')).actionsDone || {} : {};
    expect(records[card.id], 'nothing recorded').toBeUndefined();
    fs.writeFileSync(path.join(X.dir, 'pr.json'), JSON.stringify({ state: 'MERGED' }));
    expect(await done(X, card.id)).toMatchObject({ held: true });
  });

  test('a park message is held the same way, sent once; a to-do ticked done first is told nothing', async () => {
    const two = [];
    for (const name of ['w882-park', 'w882-ticked']) {
      const id = await agent(X, name);
      await report(X, id, { wait: { on: 'you', what: `pick for ${name}` } });
      const card = await until(async () => (await now(X)).answerNow.find((c) => c.sessionId === id), 'the wait card');
      const box = await draft(X, id, 'wait a moment');
      const r = await (await X.owner.post('/api/mc/todo', { data: { cardId: card.id } })).json();
      expect(r.parked).toMatchObject({ delivered: false, held: true, refused: 'held' });
      expect(r.todo.park).toMatchObject({ state: 'none', held: true });
      two.push({ id, todo: r.todo.id, box });
    }
    const [park, ticked] = two;
    try {
      // A second press sends nothing.
      expect((await X.owner.post(`/api/mc/todo/${park.todo}`, { data: { action: 'park' } })).status()).toBe(200);
      expect((await X.owner.post(`/api/mc/todo/${ticked.todo}`, { data: { action: 'done' } })).status()).toBe(200);
      await park.box.clear();
      await ticked.box.clear();
      await once(X, park.id, 'to their to-do list');
      expect(await screen(X, ticked.id)).not.toContain('to their to-do list');
      const todos = (await now(X)).todo;
      expect(todos.find((t) => t.id === park.todo).park.state).toBe('delivered');
      expect(todos.find((t) => t.id === ticked.todo).park).toMatchObject({ state: 'refused', refused: 'todo-closed' });
      const cardId = todos.find((t) => t.id === ticked.todo).cardId;
      expect((await X.owner.post(`/api/mc/todo/${ticked.todo}`, { data: { action: 'back' } })).status()).toBe(200);
      const moved = await (await X.owner.post('/api/mc/todo', { data: { cardId } })).json();
      expect(moved.parked).toMatchObject({ delivered: true });
      await once(X, ticked.id, 'to their to-do list');
    } finally { park.box.close(); ticked.box.close(); }
  });

  test('"Tell it" is held the same way: the card says so, a second press sends nothing', async () => {
    const id = await agent(X, 'w882-tell');
    const sib = await agent(X, 'w882-sib');
    const item = { items: [{ ref: 'ado:8822', title: 'Shared', state: 'in-progress' }] };
    await report(X, id, { ...item, wait: { on: 'you', what: 'pick a colour', ref: 'ado:8822' } });
    await report(X, sib, item);
    await sleep(50);
    await works(X, sib);
    await ends(X, sib);
    const card = await until(async () => (await now(X)).answerNow.find((c) => c.sessionId === id && c.answeredIn), 'the marked card');
    const box = await draft(X, id, 'thinking');
    try {
      const press = async () => (await (await X.owner.post('/api/mc/tell', { data: { cardId: card.id } })).json()).tell;
      expect(await press()).toMatchObject({ delivered: false, held: true, refused: 'held' });
      expect(await press()).toMatchObject({ held: true, already: true });
      const listed = await until(async () => (await now(X)).answerNow.find((c) => c.id === card.id && c.tell), 'the card saying so');
      expect(listed.tell).toMatchObject({ held: true });
      await box.clear();
      await once(X, id, 'The user may have answered your wait');
      await until(async () => !(JSON.parse(fs.readFileSync(X.stateFile, 'utf8')).tells || {})[card.id], 'the record gone');
    } finally { box.close(); }
  });
});

test.describe.serial('#882 across a restart, and the time limit (real server)', () => {
  test.setTimeout(150000);

  test('Done soon after the person\'s own message is accepted: they pressed it', async () => {
    // The real quiet period (10 minutes), which the server's start counts as typing too.
    const X = await boot('o882', 19390, { checkIn: { deliverMs: 1000 } });
    try {
      const { id, card } = await waiting(X, 'w882-own', 'try eta');
      const box = await draft(X, id, 'my own message');
      try {
        box.send(String.fromCharCode(13)); // submitted: no draft is left, only the keystroke
        await sleep(17000); // past the short quiet period an owner's press keeps
        const d = await done(X, card.id);
        expect(d).toEqual({ delivered: true });
        await once(X, id, lineOf('try eta'));
      } finally { box.close(); }
    } finally { await stop(X); }
  });

  test('held on disk: still told once after a server restart; one that was being sent never is (5)', async () => {
    const X = await boot('r882', 19290);
    try {
      const { id, card } = await waiting(X, 'w882-restart', 'try epsilon');
      await works(X, id);
      expect(await done(X, card.id)).toMatchObject({ held: true });
      await X.S.stop();
      const state = JSON.parse(fs.readFileSync(X.stateFile, 'utf8'));
      const held = state.actionsDone[card.id];
      expect(held.state).toBe('held');
      state.actionsDone.mid = { ...held, state: 'sending', body: { ...held.body, text: 'never sent again' } };
      fs.writeFileSync(X.stateFile, JSON.stringify(state));
      X.S = await startServer(X.dir, X.port, X.label, X.env);
      await until(async () => (await rowOf(X, id))?.agentReady === true, 'the session back');
      await ends(X, id);
      await once(X, id, lineOf('try epsilon'));
      expect(await screen(X, id)).not.toContain('never sent again');
      await until(async () => JSON.parse(fs.readFileSync(X.stateFile, 'utf8')).actionsDone.mid.state === 'uncertain', 'the cut send marked');
      expect(JSON.parse(fs.readFileSync(X.stateFile, 'utf8')).actionsDone.mid.lost).toBe(true);
    } finally { await stop(X); }
  });

  test('past the time limit the card says it was not told, and nothing is typed later (8)', async () => {
    const X = await boot('t882', 19340, { env: { WT_START_REQUEST_TTL_MS: '6000' } });
    try {
      const { id, card } = await waiting(X, 'w882-limit', 'try zeta');
      await works(X, id);
      expect(await done(X, card.id)).toMatchObject({ held: true });
      const after = await until(async () => { const c = (await now(X)).actions.find((x) => x.id === card.id); return c && c.done && !c.done.held ? c : null; }, 'the hold to end');
      expect(after.done).toMatchObject({ state: 'refused', refused: 'not-idle' });
      await ends(X, id);
      await sleep(3000);
      expect(await screen(X, id)).not.toContain(TAG);
    } finally { await stop(X); }
  });
});
