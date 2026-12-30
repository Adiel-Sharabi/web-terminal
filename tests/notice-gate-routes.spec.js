// @ts-check
// #1021 step 1, end to end on an isolated server: the hook answers a "still waiting" note with a block and starts no turn, a
// message that says nothing new is taken and kept, the supervisor opens no case beside a question that already stands,
// everything held is in the log, and each switch turns its own part off again.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { emptyCwd } = require('./test-helpers');
const { ROOT, sleep, until, startServer, bearer } = require('./supervisor-rig');

test.describe.serial('#1021 the notice gate', () => {
  test.setTimeout(120000);
  const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
  const port = 17710 + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const tok = crypto.randomBytes(32).toString('hex');
  const SILENT_MS = 6000;
  let dir; let S; let a; let id;
  const token = () => fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim();
  const post = async (route, data, sid) => {
    const c = await pwRequest.newContext({ baseURL: url });
    const r = await c.post(route, { data, headers: { 'X-WT-Hook-Token': token(), ...(sid ? { 'X-WT-Session-ID': sid } : {}) } });
    const j = await r.json();
    await c.dispose();
    expect(r.status(), JSON.stringify(j)).toBe(200);
    return j;
  };
  const rows = async () => (await (await a.get('/api/sessions')).json());
  const row = async (sid) => (await rows()).find((s) => s.id === sid);
  const hook = (event, sid, body = {}) => post('/api/hook', { hook_event_name: event, session_id: `conv-${sid.slice(0, 8)}`, ...body }, sid);
  const submit = (prompt, sid = id) => hook('UserPromptSubmit', sid, { prompt });
  const idle = async (sid = id) => { await hook('Stop', sid); await until(async () => (await row(sid))?.status === 'idle', 'idle'); };
  const held = async () => (await a.get('/api/notices/held')).json();
  const config = (noticeGate) => { const f = path.join(dir, 'config.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), noticeGate })); };
  const note = (task, result, end = 'is waiting on its own background work') => `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n<summary>Agent "Verifier" ${end}</summary>\n<result>${result}</result>\n</task-notification>`;
  const start = async (name) => {
    const r = await a.post('/api/sessions', { data: { name, cwd: emptyCwd(name), agent: 'claude', autoCommand: LAUNCH } });
    const sid = (await r.json()).id;
    await until(async () => (await row(sid))?.agentReady === true, `${name} ready`);
    await submit('work', sid);
    return sid;
  };
  const say = async (text, extra = {}) => (await a.post(`/api/sessions/${id}/prompt`, { data: { text, ...extra } })).json();

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt1021-'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'alpha', publicUrl: url, cluster: [{ name: 'alpha', url }], leases: { authority: 'alpha' },
      checkIn: { typingQuietMin: 0.01, deliverMs: 1000 }, supervisor: { pushAfterMin: 60 } }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [tok]: { label: 'gate-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), '{}');
    S = await startServer(dir, port, 'gate', { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300', WT_NOTICE_SILENT_MS: String(SILENT_MS) });
    a = await bearer(S.base, tok);
    id = await start('w1021');
    await idle();
  });
  test.afterAll(async () => {
    try { await a.dispose(); } catch { /* gone */ }
    try { await S.stop(); } catch { /* gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('a waiting note is blocked, the session stays idle, and it is logged; real news starts a turn', async () => {
    const j = await submit(note('t1', 'Still waiting for the server tests.'));
    expect(j.decision).toBe('block');
    expect(j.reason).toContain('still waits');
    expect((await row(id)).status).toBe('idle');
    const h = await held();
    expect(h).toMatchObject({ machine: 'alpha', total: 1, counts: { 'waiting:still-waiting': 1 }, on: { waiting: true, relays: true, cases: true } });
    expect(h.held[0]).toMatchObject({ kind: 'waiting', id, from: 'Verifier', text: 'Still waiting for the server tests.' });
    expect((await submit(note('t1', 'The build failed. Waiting for the rest.'))).decision).toBeUndefined();
    await until(async () => (await row(id)).status === 'working', 'the turn');
    await idle();
  });

  test('an agent that stays silent after a held note is told of, once; one that reported again is not', async () => {
    await submit(note('t2', 'Still waiting for the build.'));
    await submit(note('t3', 'Still waiting for the lease.'));
    await submit(note('t3', 'All of it passed.', 'finished'));
    await idle();
    const screen = async () => (await (await a.get(`/api/sessions/${id}/scrollback`)).json()).data || '';
    await until(async () => (await screen()).includes('A notice was held back: subagent'), 'the word about the silent agent', SILENT_MS + 20000);
    await sleep(3000);
    // the echo of the typed line and the shell's own reading of it both show the words; its log line is typed once
    const log = fs.readFileSync(path.join(dir, 'handoffs', 'supervisor-log.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"by":"notice-gate"') && l.includes('prompt-delivered'));
    expect(log.length).toBe(1);
  });

  test('a message that changes nothing is taken at once and comes with the next turn; an order is typed', async () => {
    const plain = 'I am now the lead of this hunt, in session abcd1234. Nothing else changes.';
    expect(await say(plain)).toMatchObject({ delivered: true, held: 'no-change' });
    const j = await submit('go on with the work');
    expect(j.hookSpecificOutput.additionalContext).toContain(plain);
    expect((await submit('and more')).hookSpecificOutput?.additionalContext || '').not.toContain(plain);
    await idle();
    await sleep(1500);
    const order = await say('Hold new items; running work goes on.');
    expect(order.delivered, JSON.stringify(order)).toBe(true);
    expect(order.held).toBeUndefined();
  });

  test('the same message again is held only once a turn has read it', async () => {
    const text = 'Item 12 is merged and live on all the machines of the cluster.';
    const read = async () => { const r = await until(async () => { const j = await say(text); return j.delivered ? j : null; }, 'it to be typed'); expect(r.held).toBeUndefined(); await submit(`[web-terminal supervisor] ${text}`); await idle(); await sleep(1500); };
    await read();
    expect(await say(text)).toMatchObject({ delivered: true, held: 'repeat' });
    // the owner's own words are never held: said in the app (its header says which screen), or marked as the owner's
    const ui = await a.post(`/api/sessions/${id}/prompt`, { data: { text }, headers: { 'X-WT-UI': 'screen=mission-control' } });
    expect((await ui.json()).held).toBeUndefined();
    expect((await say(text, { owner: true })).held).toBeUndefined();
    const j = await submit('something else typed in between');
    expect(j.hookSpecificOutput.additionalContext).toContain(text); // nothing is lost: it rode along
    await idle(); await sleep(1500);
    await read();
    await hook('SessionStart', id, { source: 'clear' }); // the new conversation has not read it
    await sleep(500);
    expect((await say(text)).held).toBeUndefined();
  });

  test('a message of another session through Claude itself is judged the same way', async () => {
    const peer = (t) => `<cross-session-message from="uds:x" from-name="Lead 2">${t}</cross-session-message>`;
    const news = 'Item 14 is merged and live on all the machines of the cluster.';
    expect((await submit(peer(news))).decision).toBeUndefined();
    expect((await submit(peer(news))).decision).toBe('block');
    expect((await submit(peer('Is item 14 merged and live on all the machines of the cluster?'))).decision).toBeUndefined();
    await idle();
  });

  test('no case beside a question with its options; bare words still open one', async () => {
    const decision = { question: 'Which side?', options: [{ label: 'server', consequence: 'one place' }, { label: 'client', consequence: 'two places' }], recommended: 0 };
    const report = async (sid, wait) => { await post(`/api/session/${sid}/report`, { items: [{ ref: '#1', title: 'x', state: 'in-progress' }], wait }); await idle(sid); };
    const asks = await start('w1021ask'); const words = await start('w1021words');
    await report(asks, { on: 'you', what: 'which side?', decision });
    await report(words, { on: 'you', what: 'please look at it' });
    const cases = async () => (await (await a.get('/api/supervisor/state')).json()).cases;
    await until(async () => (await cases()).some((c) => c.sessionId === words), 'the case of the bare words');
    await sleep(2500); // two scans more
    expect((await cases()).some((c) => c.sessionId === asks)).toBe(false);
    expect((await held()).held.filter((h) => h.kind === 'case' && h.id === asks).map((h) => h.why)).toEqual(['own-question']); // logged once
    config({ cases: false });
    await until(async () => (await cases()).some((c) => c.sessionId === asks), 'the case once the switch is off');
  });

  test('switched off, everything goes through; the log needs a login', async () => {
    config(false);
    await until(async () => !(await held()).on.waiting, 'the switch (config.json is re-read every 5 s)');
    const text = 'I am now the lead of this hunt, in session abcd1234. Nothing else changes.';
    expect((await submit(note('t9', 'Still waiting for the server tests.'))).decision).toBeUndefined();
    await idle();
    await sleep(1500);
    expect((await say(text)).held).toBeUndefined();
    const c = await pwRequest.newContext({ baseURL: url, maxRedirects: 0 });
    expect((await c.get('/api/notices/held')).status()).not.toBe(200);
    await c.dispose();
  });
});
