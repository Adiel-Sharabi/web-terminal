// @ts-check
// #466 - the supervisor's cluster work graph end to end: two real servers, A (the lease
// authority, so the supervisor runs there) and B (a peer), each with its own config, tokens,
// worker and journal. The suite's own server is no authority, so these need servers of their
// own (the pattern of lease-routes.spec.js). The orphan rule's clock is shortened by the
// WT_TEST-only seams WT_SUPERVISOR_EVERY_MS / WT_SUPERVISOR_ORPHAN_CONFIRM_MS.
//
//   - A's graph holds both servers' sessions, a child on B under its lead on A, and B's journal;
//   - B is no authority: it says where the authority is;
//   - the lead closes: the child is a suspect, then an orphan only after the confirm time,
//     the lead's close is in the history with why, and the verdict is logged;
//   - B stops answering: a child on A whose lead lives on B is "unknown", never an orphan.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { emptyCwd } = require('./test-helpers');

const { ROOT, CONFIRM_MS, sleep, until, startServer, bearer } = require('./supervisor-rig');


// The fake agent's launch line and the helpers the #467 and #562 describes share: a hook call,
// a report, an agent session that has run one turn, a server's supervisor log.
const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const hookToken = () => fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim();
const hook = async (base, id, event, body = {}) => {
  const c = await pwRequest.newContext({ baseURL: base });
  const r = await c.post('/api/hook', { data: { hook_event_name: event, ...body }, headers: { 'X-WT-Hook-Token': hookToken(), 'X-WT-Session-ID': id } });
  await c.dispose();
  expect(r.status()).toBe(200);
};
const report = async (base, id, body) => {
  const c = await pwRequest.newContext({ baseURL: base });
  const r = await c.post(`/api/session/${id}/report`, { data: body, headers: { 'X-WT-Hook-Token': hookToken() } });
  const t = await r.text();
  await c.dispose();
  expect(r.status(), t).toBe(200);
};
/** An agent session on [ctx] that is ready, has run one turn reporting [wait], and is idle. */
const turnWith = async (ctx, base, label, wait) => {
  const r = await ctx.post('/api/sessions', { data: { name: label, cwd: emptyCwd(label), agent: 'claude', autoCommand: LAUNCH } });
  expect(r.ok(), await r.text()).toBe(true);
  const id = (await r.json()).id;
  const row = async () => (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === id);
  await until(async () => (await row())?.agentReady === true, `${label} ready`);
  const conv = crypto.randomUUID();
  await hook(base, id, 'UserPromptSubmit', { session_id: conv, prompt: 'work' });
  await report(base, id, { items: [{ ref: '#1', title: 'phase 2', state: 'in-progress' }], wait });
  await hook(base, id, 'Stop', { session_id: conv });
  await until(async () => (await row())?.status === 'idle', `${label} idle`);
  return id;
};
const supLogIn = (dir) => {
  const f = path.join(dir, 'handoffs', 'supervisor-log.jsonl');
  return (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

test.describe.serial('#466 the supervisor across two servers', () => {
  test.setTimeout(120000);
  const portA = 17990 + Math.floor(Math.random() * 20);
  const portB = portA + 25;
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;
  const tokA = crypto.randomBytes(32).toString('hex');
  const tokB = crypto.randomBytes(32).toString('hex');
  let dirA; let dirB;
  let A; let B; let a; let b;
  const writeServerFiles = (dir, self, token, peerUrl, peerToken, peerName) => {
    const cluster = [{ name: 'alpha', url: urlA }, { name: 'bravo', url: urlB }, { name: 'macbook', url: 'http://127.0.0.1:1' }];
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      serverName: self === urlA ? 'alpha' : 'bravo', publicUrl: self, cluster,
      leases: { authority: 'alpha' },
      // Out of scope: never polled, so its silence does not make every verdict "unknown".
      supervisor: { exclude: ['MacBook'] },
    }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: 'supervisor-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify({ [peerUrl]: { token: peerToken, name: peerName, authenticated: Date.now() } }));
  };
  const session = async (ctx, label, extra = {}) => {
    const r = await ctx.post('/api/sessions', { data: { name: label, cwd: emptyCwd(label), autoCommand: '', ...extra } });
    expect(r.ok(), await r.text()).toBe(true);
    return (await r.json()).id;
  };
  const state = async () => (await a.get('/api/supervisor/state')).json();
  const node = (st, id) => (st.sessions || []).find((n) => n.id === id);
  const supLog = () => supLogIn(dirA);

  test.beforeAll(async () => {
    dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'wt466-A-'));
    dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'wt466-B-'));
    writeServerFiles(dirA, urlA, tokA, urlB, tokB, 'bravo');
    writeServerFiles(dirB, urlB, tokB, urlA, tokA, 'alpha');
    [A, B] = await Promise.all([startServer(dirA, portA, 'a'), startServer(dirB, portB, 'b')]);
    a = await bearer(A.base, tokA);
    b = await bearer(B.base, tokB);
  });
  test.afterAll(async () => {
    for (const c of [a, b]) { try { await c.dispose(); } catch { /* gone */ } }
    for (const s of [A, B]) { try { await s.stop(); } catch { /* gone */ } }
    for (const d of [dirA, dirB]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
  });

  test('one graph of both servers; the lead closes and its child becomes an orphan only after the confirm time', async () => {
    const lead = await session(a, 'sup-lead-a', { goal: 'lead the work' });
    const kid = await session(b, 'sup-child-b', { parentId: lead, goal: 'do one part', spawnedBy: 'lead' });
    // B is not the authority, and says which server is.
    expect(await (await b.get('/api/supervisor/state')).json()).toMatchObject({ role: 'peer', authority: { name: 'alpha' } });

    const st = await until(async () => { const s = await state(); return node(s, kid) && node(s, lead) ? s : null; }, 'both sessions in the graph');
    expect(st).toMatchObject({ role: 'authority', complete: true });
    expect(st.servers.map((s) => s.name).sort()).toEqual(['alpha', 'bravo']); // the excluded one is not polled
    expect(node(st, kid)).toMatchObject({ server: 'bravo', parentId: lead, leadId: lead, goal: 'do one part', orphan: null });
    expect(node(st, lead)).toMatchObject({ server: 'alpha', children: [kid], goal: 'lead the work' });
    // B's journal reached A: the child's open, with who asked for it.
    await until(async () => node(await state(), kid)?.journal?.via === 'api', "the child's journal entry");
    expect(node(await state(), kid).journal).toMatchObject({ spawnedBy: 'lead' });

    const closedAt = Date.now();
    expect((await a.delete(`/api/sessions/${lead}`)).status()).toBe(200);
    const suspect = await until(async () => { const n = node(await state(), kid); return n && n.orphan ? n.orphan : null; }, 'a verdict on the child');
    expect(suspect).toMatchObject({ state: 'suspect', parentId: lead });
    expect((await state()).orphans).toEqual([]);
    const orphan = await until(async () => { const n = node(await state(), kid); return n && n.orphan && n.orphan.state === 'orphan' ? n.orphan : null; }, 'the orphan verdict', 30000);
    // Confirmed no sooner than the confirm time after the first sighting.
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(CONFIRM_MS);
    expect(orphan.since).toBeGreaterThanOrEqual(closedAt);
    const st2 = await state();
    expect(st2.orphans).toEqual([kid]);
    expect(st2.history.find((e) => e.id === lead)).toMatchObject({ machine: 'alpha', why: 'closed', goal: 'lead the work' });
    expect(supLog().filter((l) => l.event === 'orphan' && l.id === kid).map((l) => l.state)).toEqual(['suspect', 'orphan']);
    // Read-only: the orphan was not touched.
    expect((await b.get('/api/sessions')).ok()).toBe(true);
    expect((await (await b.get('/api/sessions')).json()).some((s) => s.id === kid)).toBe(true);
  });

  test('a child whose lead was never seen in scope (an excluded server) is "unknown", never an orphan', async () => {
    const kid = await session(a, 'sup-child-of-excluded', { parentId: crypto.randomUUID() });
    await until(async () => node(await state(), kid)?.orphan, 'a verdict on the child');
    await sleep(CONFIRM_MS + 3000);
    const st = await state();
    expect(st.complete).toBe(true);
    expect(node(st, kid).orphan).toMatchObject({ state: 'unknown', why: 'lead-never-seen' });
    expect(st.orphans).not.toContain(kid);
    expect((await a.delete(`/api/sessions/${kid}`)).status()).toBe(200);
  });

  test('a server that stops answering makes its sessions\' children "unknown", never orphans', async () => {
    const lead = await session(b, 'sup-lead-b');
    const kid = await session(a, 'sup-child-a', { parentId: lead });
    await until(async () => node(await state(), kid)?.leadId === lead, 'the child under its lead');
    await B.stop();
    const unknown = await until(async () => { const s = await state(); return s.complete === false && node(s, kid)?.orphan ? s : null; }, 'an incomplete scan');
    expect(node(unknown, kid).orphan).toMatchObject({ state: 'unknown', parentId: lead });
    expect(unknown.servers.find((s) => s.name === 'bravo')).toMatchObject({ ok: false });
    // Well past the confirm time: still not an orphan.
    await sleep(CONFIRM_MS + 3000);
    const later = await state();
    expect(node(later, kid).orphan.state).toBe('unknown');
    expect(later.orphans).not.toContain(kid);
    expect(supLog().some((l) => l.event === 'server' && l.server === 'bravo' && l.ok === false)).toBe(true);
  });
});

// #467 - phase 2 across the same two-server rig: R1 wakes a session on the PEER through the
// peer's own gated prompt, once per wait; R4 pushes a wait on the owner from the authority,
// naming the peer; quiet hours hold both kinds of push and release ONE when they end.
test.describe.serial('#467 the supervisor wakes and reaches the owner across two servers', () => {
  test.setTimeout(120000);
  const TAG = '[web-terminal supervisor]';
  const portA = 18040 + Math.floor(Math.random() * 20);
  const portB = portA + 25;
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;
  const tokA = crypto.randomBytes(32).toString('hex');
  const tokB = crypto.randomBytes(32).toString('hex');
  let dirA; let dirB; let A; let B; let a; let b;
  const sink = [];
  const drain = async () => { sink.push(...(await (await a.get('/api/push/test-sink')).json()).items); return sink; };
  const files = (dir, self, token, peerUrl, peerToken, peerName) => {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      serverName: self === urlA ? 'alpha' : 'bravo', publicUrl: self,
      cluster: [{ name: 'alpha', url: urlA }, { name: 'bravo', url: urlB }],
      leases: { authority: 'alpha' }, checkIn: { typingQuietMin: 0.01 }, supervisor: { pushAfterMin: 0, pushGapMin: 0 },
    }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: 'supervisor-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify({ [peerUrl]: { token: peerToken, name: peerName, authenticated: Date.now() } }));
  };
  const state = async () => (await a.get('/api/supervisor/state')).json();
  const ownerPushes = (id) => sink.filter((m) => m.data.kind === 'owner-wait' && m.data.sessionId === id);

  test.beforeAll(async () => {
    dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'wt467-A-'));
    dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'wt467-B-'));
    files(dirA, urlA, tokA, urlB, tokB, 'bravo');
    files(dirB, urlB, tokB, urlA, tokA, 'alpha');
    [A, B] = await Promise.all([
      startServer(dirA, portA, 'a2', { WT_FCM_TEST: '1', WT_PUSH_PROVIDER: 'fcm' }),
      startServer(dirB, portB, 'b2')]);
    a = await bearer(A.base, tokA);
    b = await bearer(B.base, tokB);
    const reg = await a.post('/api/push/devices', { data: { fcmToken: `fcm-467-${crypto.randomUUID()}`, deviceName: 'spec' } });
    expect(reg.ok(), await reg.text()).toBe(true);
  });
  test.afterAll(async () => {
    for (const c of [a, b]) { try { await c.dispose(); } catch { /* gone */ } }
    for (const s of [A, B]) { try { await s.stop(); } catch { /* gone */ } }
    for (const d of [dirA, dirB]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
  });

  test('R1: a wait on the peer whose target resolves is woken with the fact, once', async () => {
    const at = new Date(Date.now() + 2000).toISOString();
    const id = await turnWith(b, B.base, 'sup-wake-b', { on: 'external', what: 'the timer', target: { kind: 'time', until: at } });
    const wake = await until(async () => supLogIn(dirA).find((l) => l.event === 'wake' && l.id === id), 'the wake', 40000);
    expect(wake).toMatchObject({ server: 'bravo', rule: 'R1' });
    expect(wake.text).toBe(`Your wait "the timer" changed: the time ${at} has passed. Carry on, or report a new wait.`);
    // Typed on B, through B's own gate.
    // The scrollback route answers JSON: read its text, never the escaped body (a `"` is `\"` there).
    await until(async () => (await (await b.get(`/api/sessions/${id}/scrollback`)).json()).data.includes(`${TAG} Your wait "the timer" changed`), 'the prompt on B');
    expect(supLogIn(dirB).some((l) => l.event === 'prompt-delivered' && l.id === id)).toBe(true);
    // Once: the same wait is never woken again.
    await sleep(4000);
    expect(supLogIn(dirA).filter((l) => l.event === 'wake' && l.id === id)).toHaveLength(1);
    const n = (await state()).sessions.find((x) => x.id === id);
    expect(n.waitState).toMatchObject({ state: 'resolved' });
    expect(n.supervisor[0]).toMatchObject({ rule: 'R1', outcome: 'delivered' });
    expect((await b.delete(`/api/sessions/${id}`)).status()).toBe(200);
  });

  test('R4: a wait on the owner pushes from the authority, naming the peer; quiet hours hold it and send ONE summary', async () => {
    await drain(); sink.length = 0;
    const id = await turnWith(b, B.base, 'sup-owner-b', { on: 'you', what: 'pick a name' });
    const push = await until(async () => { await drain(); return ownerPushes(id)[0]; }, 'the owner push', 30000);
    expect(push.data).toMatchObject({ serverName: 'bravo', deepLink: `${urlB}/app/${id}` });
    expect(push.android.priority).toBe('high');
    // #830 - the words of a peer's session are read from the server that pushed, never sent in the push.
    expect(push.data.origin).toBe(urlA);
    expect(JSON.stringify(push.data)).not.toContain('pick a name');
    expect(await (await a.get(`/api/sessions/${id}/attention`)).json()).toMatchObject({ kind: 'owner-wait', reason: 'Waiting on you: pick a name', name: 'sup-owner-b #1', cleared: false });
    await sleep(3000);
    await drain();
    expect(ownerPushes(id)).toHaveLength(1); // no repeat by day before remindEveryMin

    // Quiet: a NEW wait on the owner is held, not pushed.
    expect((await a.post('/api/test/quiet', { data: { quiet: true } })).ok()).toBe(true);
    await report(B.base, id, { wait: { on: 'you', what: 'pick again' } });
    await sleep(4000);
    await drain();
    expect(ownerPushes(id)).toHaveLength(1);
    expect(supLogIn(dirA).some((l) => l.event === 'owner-summary')).toBe(false);
    // Quiet ends: ONE summary push.
    expect((await a.post('/api/test/quiet', { data: { quiet: false } })).ok()).toBe(true);
    await until(async () => { await drain(); return ownerPushes(id).length === 2; }, 'the summary push', 20000);
    expect(supLogIn(dirA).filter((l) => l.event === 'owner-summary')).toEqual([expect.objectContaining({ count: 1 })]);
    await sleep(3000);
    await drain();
    expect(ownerPushes(id)).toHaveLength(2);
    expect((await b.delete(`/api/sessions/${id}`)).status()).toBe(200);
  });

  test('#830 the gap between buzzes is kept by the server, a batch after it has one sound, and a wait over is cleared', async () => {
    const gap = (min) => {
      const f = path.join(dirA, 'config.json');
      const c = JSON.parse(fs.readFileSync(f, 'utf8'));
      fs.writeFileSync(f, JSON.stringify({ ...c, supervisor: { ...c.supervisor, pushGapMin: min } }));
    };
    await drain(); sink.length = 0;
    const one = await turnWith(b, B.base, 'sup-gap-1', { on: 'you', what: 'first' });
    await until(async () => { await drain(); return ownerPushes(one).length === 1; }, 'the first push', 30000);
    try {
      gap(240);
      await sleep(6000); // the live config is re-read
      const two = await turnWith(b, B.base, 'sup-gap-2', { on: 'you', what: 'second' });
      const three = await turnWith(b, B.base, 'sup-gap-3', { on: 'you', what: 'third' });
      await until(async () => (await state()).sessions.filter((n) => [two, three].includes(n.id) && n.wait).length === 2, 'both waits scanned', 30000);
      await sleep(4000);
      await drain();
      expect([...ownerPushes(two), ...ownerPushes(three)]).toEqual([]);
      gap(0);
      await until(async () => { await drain(); return ownerPushes(two).length === 1 && ownerPushes(three).length === 1; }, 'the batch', 30000);
      expect([ownerPushes(two)[0].data.silent, ownerPushes(three)[0].data.silent].filter((x) => x === '1')).toHaveLength(1);
      for (const id of [one, two, three]) expect((await b.delete(`/api/sessions/${id}`)).status()).toBe(200);
      await until(async () => (await (await a.get(`/api/sessions/${two}/attention`)).json()).cleared === true, 'cleared on the server that pushed', 30000);
    } finally { gap(0); }
  });

  test('R4 on the authority itself: a wait on the owner of one of ITS OWN sessions pushes too', async () => {
    // The supervisor reads its own server through the /api/sessions rows (sessionsListRows),
    // reason included; a slimmer local row once lacked it, so a local wait never pushed.
    await drain(); sink.length = 0;
    const id = await turnWith(a, A.base, 'sup-owner-a', { on: 'you', what: 'pick locally' });
    const push = await until(async () => { await drain(); return ownerPushes(id)[0]; }, 'the local owner push', 30000);
    expect(push.data).toMatchObject({ serverName: 'alpha' });
    expect((await a.delete(`/api/sessions/${id}`)).status()).toBe(200);
  });

  test('an approval in quiet hours is held, and told in the ONE summary after them only if it still waits (#958)', async () => {
    await drain(); sink.length = 0;
    const mk = async (label) => (await (await a.post('/api/sessions', { data: { name: label, cwd: emptyCwd(label) } })).json()).id;
    const ask = (id) => hook(A.base, id, 'Notification', { message: 'Claude needs your permission to run a command' });
    const approvals = (id) => sink.filter((m) => m.data.kind === 'approval' && m.data.sessionId === id);
    const kept = await mk('sup-quiet-kept');
    const answered = await mk('sup-quiet-answered');
    expect((await a.post('/api/test/quiet', { data: { quiet: true } })).ok()).toBe(true);
    await ask(kept);
    await ask(answered);
    await until(async () => (await (await a.get(`/api/sessions/${kept}/attention`)).json()).kind === 'approval', 'the attention record');
    await sleep(2500);
    await drain();
    expect(approvals(kept)).toEqual([]);
    expect(approvals(answered)).toEqual([]);
    await hook(A.base, answered, 'UserPromptSubmit', { prompt: 'yes' }); // answered in the night
    expect((await a.post('/api/test/quiet', { data: { quiet: false } })).ok()).toBe(true);
    const told = () => sink.filter((m) => ['approval', 'owner-wait'].includes(m.data.kind));
    await until(async () => { await drain(); return told().length === 1; }, 'the summary', 20000);
    await sleep(2500);
    await drain();
    expect(told(), JSON.stringify(told())).toHaveLength(1);
    expect(told()[0].data).toMatchObject({ kind: 'owner-wait', sessionId: kept });
    for (const id of [kept, answered]) await a.delete(`/api/sessions/${id}`);
  });
});

// #562 - one peer that is down for good must not blind the supervisor. Three servers in A's
// cluster list: alpha (the lease authority, where the supervisor runs), bravo (a peer that
// answers) and charlie (nobody listens: its scan fails every time, so `complete` stays false,
// as Office-Tests did for days on 2026-11-26). Sessions never move between servers, so a session
// last seen on bravo is judged from bravo's answer alone. The `unknown` side of the rule is
// proven in tests/supervisor-absence-562.spec.js (a session recorded on the down server, an id never
// seen on a complete scan: an e2e here could not tell the never-seen gate from the incomplete scan).
test.describe.serial('#562 a peer that never answers does not blind the supervisor', () => {
  test.setTimeout(120000);
  const portA = 18300 + Math.floor(Math.random() * 20);
  const portB = portA + 25;
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;
  const urlC = 'http://127.0.0.1:1';
  const tokA = crypto.randomBytes(32).toString('hex');
  const tokB = crypto.randomBytes(32).toString('hex');
  let dirA; let dirB; let A; let B; let a; let b;
  const files = (dir, self, token, tokens) => {
    const cluster = [{ name: 'alpha', url: urlA }, { name: 'bravo', url: urlB }, ...(self === urlA ? [{ name: 'charlie', url: urlC }] : [])];
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      serverName: self === urlA ? 'alpha' : 'bravo', publicUrl: self, cluster,
      leases: { authority: 'alpha' }, checkIn: { typingQuietMin: 0.01 }, supervisor: { pushAfterMin: 0, pushGapMin: 0 },
    }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token]: { label: 'supervisor-spec', created: Date.now(), expires: Date.now() + 3600e3 } }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify(Object.fromEntries(Object.entries(tokens)
      .map(([url, [tok, name]]) => [url, { token: tok, name, authenticated: Date.now() }]))));
  };
  const plain = async (ctx, label, extra = {}) => {
    const r = await ctx.post('/api/sessions', { data: { name: label, cwd: emptyCwd(label), autoCommand: '', ...extra } });
    expect(r.ok(), await r.text()).toBe(true);
    return (await r.json()).id;
  };
  const state = async () => (await a.get('/api/supervisor/state')).json();
  const node = (st, id) => (st.sessions || []).find((n) => n.id === id);

  test.beforeAll(async () => {
    dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'wt562-A-'));
    dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'wt562-B-'));
    files(dirA, urlA, tokA, { [urlB]: [tokB, 'bravo'], [urlC]: [crypto.randomBytes(32).toString('hex'), 'charlie'] });
    files(dirB, urlB, tokB, { [urlA]: [tokA, 'alpha'] });
    [A, B] = await Promise.all([startServer(dirA, portA, 'a562'), startServer(dirB, portB, 'b562')]);
    a = await bearer(A.base, tokA);
    b = await bearer(B.base, tokB);
  });
  test.afterAll(async () => {
    for (const c of [a, b]) { try { await c.dispose(); } catch { /* gone */ } }
    for (const s of [A, B]) { try { await s.stop(); } catch { /* gone */ } }
    for (const d of [dirA, dirB]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
  });

  test('R1: a lead waiting on a child that was killed on a healthy peer is woken, while another peer is down', async () => {
    const kid = await plain(b, 'sup-562-kid');
    const lead = await turnWith(a, A.base, 'sup-562-lead', { on: 'external', what: 'the child', target: { kind: 'child', ids: [kid] } });
    // The scan is incomplete, and stays so: charlie never answers.
    const st = await until(async () => { const s = await state(); return node(s, kid) && node(s, lead) ? s : null; }, 'both sessions in the graph');
    expect(st.complete).toBe(false);
    expect(st.servers.find((s) => s.name === 'charlie')).toMatchObject({ ok: false });
    expect(st.servers.find((s) => s.name === 'bravo')).toMatchObject({ ok: true });
    expect(node(st, kid)).toMatchObject({ server: 'bravo' });

    expect((await b.delete(`/api/sessions/${kid}`)).status()).toBe(200);
    const wake = await until(async () => supLogIn(dirA).find((l) => l.event === 'wake' && l.id === lead), 'the wake', 60000);
    expect(wake).toMatchObject({ server: 'alpha', rule: 'R1' });
    expect(wake.text).toContain('every child is finished (0 reported done, 1 gone)');
    const after = await state();
    expect(after.complete).toBe(false); // still no complete scan: the verdict did not wait for one
    expect(node(after, lead).waitState).toMatchObject({ state: 'resolved' }); // every child done or gone
    expect(supLogIn(dirA).filter((l) => l.event === 'wake' && l.id === lead)).toHaveLength(1);
    expect((await a.delete(`/api/sessions/${lead}`)).status()).toBe(200);
  });

  test('R2: a lead killed on a healthy server makes its child on the other healthy server an orphan, with the third peer down', async () => {
    const lead = await plain(a, 'sup-562-orphan-lead');
    const kid = await plain(b, 'sup-562-orphan-kid', { parentId: lead });
    await until(async () => node(await state(), kid)?.leadId === lead, 'the child under its lead');
    const closedAt = Date.now();
    expect((await a.delete(`/api/sessions/${lead}`)).status()).toBe(200);
    const orphan = await until(async () => { const n = node(await state(), kid); return n && n.orphan && n.orphan.state === 'orphan' ? n.orphan : null; }, 'the orphan verdict', 60000);
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(CONFIRM_MS); // the grace step is unchanged
    expect(orphan).toMatchObject({ parentId: lead });
    const st = await state();
    expect(st.complete).toBe(false);
    expect(st.orphans).toContain(kid);
    expect((await b.delete(`/api/sessions/${kid}`)).status()).toBe(200);
  });
});
