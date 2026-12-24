// @ts-check
// #756 - a message request: a message to a running session that waits for the owner. It is filed as the supervisor's
// `message` card on the session it is FOR, and types NOTHING; only Approve (or the owner's own words in its place)
// types it, once, through the gated prompt, and never on the credential that asked. Pure rules first, then one
// isolated server that is its own lease authority (the supervisor-cards rig; never a real claude).
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const M = require('../lib/mc-message-request');
const R = require('../lib/mc-start-request');
const C = require('../lib/supervisor-cases');
const { emptyCwd } = require('./test-helpers');
const { ROOT, sleep, until, startServer, bearer } = require('./supervisor-rig');

const FROM = '0b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const TO = '1b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const NOW = 1_800_000_000_000;

test.describe('#756 message request rules (lib/mc-message-request.js)', () => {
  test('the request takes session, text and from, nothing else, and only what the gated prompt can type', () => {
    expect(M.parseRequest({ session: TO.toUpperCase(), text: '  run the tests again  ', from: FROM.toUpperCase() }))
      .toEqual({ value: { session: TO, text: 'run the tests again', from: FROM } });
    for (const k of ['tag', 'template', 'expectWaitAt', 'clearWait', 'server']) {
      expect(M.parseRequest({ session: TO, text: 't', from: FROM, [k]: 'x' }).error).toContain(`unknown field "${k}"`);
    }
    expect(M.parseRequest({ text: 't', from: FROM }).error).toContain('session is required');
    expect(M.parseRequest({ session: TO.slice(0, 8), text: 't', from: FROM }).error).toContain('session is required');
    expect(M.parseRequest({ session: TO, text: 't' }).error).toContain('from is required');
    expect(M.parseRequest({ session: TO, text: 't', from: TO }).error).toContain('itself');
    expect(M.parseRequest({ session: TO, text: '  ', from: FROM }).error).toContain('non-empty');
    expect(M.parseRequest({ session: TO, text: 'two\nlines', from: FROM }).error).toContain('one line');
    expect(M.parseRequest({ session: TO, text: 'x'.repeat(600), from: FROM }).error).toContain('at most');
    expect(M.parseRequest(null).error).toBeTruthy();
  });

  const U = (...cps) => String.fromCodePoint(...cps);
  const parsed = (text) => M.parseRequest({ session: TO, text, from: FROM });

  test('what the owner reads is what is typed: hidden and reordering characters are refused', () => {
    for (const cp of [0x202e, 0x2066, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0xe0041, 0xe0080, 0xe0fff, // bidi, zero width, tags
      0xfe00, 0xfe0f, 0xe0100, 0xe01ef, // variation selectors
      0xad, 0x34f, 0x61c, 0x180e, 0x115f, 0x3164, 0xffa0, 0x206a, 0x206f, 0x2800, 0xfff9, 0xfffb]) {
      expect(parsed(`ok ${U(cp)} then`).error, cp.toString(16)).toContain('hidden');
    }
    const thumb = U(0x1f44d);
    // An emoji's joiner and selector out of their place, and marks in a row, hide text too.
    for (const bad of [`a${U(0xfe0f)}b`, `a${U(0x200d)}b`, `${thumb}${U(0xfe0f, 0xfe0f)}`, `${thumb}${U(0x200d)} x`, `${U(0x200d)}${thumb}`,
      `x${U(0x200f, 0x200e)}y`, `${thumb}${U(0x200e, 0x200d)}${thumb}`]) {
      expect(parsed(bad).error, JSON.stringify(bad)).toContain('hidden');
    }
  });

  test('Hebrew with its direction marks and whole emoji are not hidden text', () => {
    for (const ok of [
      `${U(0x5d4, 0x5e8, 0x5e5)} tests ${U(0x200f)}(7)`,
      `${U(0x5d1, 0x5bc)}${U(0x200e)}.NET`, // niqqud and one mark
      `done ${U(0x1f44d)} ${U(0x2764, 0xfe0f)}`, // a heart with its selector
      `${U(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb)} and ${U(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)}`, // joined emoji, one with a skin tone
      `step 1${U(0xfe0f, 0x20e3)}`, // a keycap
      `${U(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)}`,
    ]) {
      expect(parsed(ok).value, JSON.stringify(ok)).toMatchObject({ text: ok });
    }
  });

  test('its own allowance: start requests do not use it up, nor it theirs', () => {
    const cards = (cls, n, extra = {}) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${cls}${i}`, { id: `${cls}${i}`, cls, at: NOW - 1000, decision: null, ...extra }]));
    const max = R.REQUEST_CLASSES.message;
    expect(R.rateRefusal(cards('message', max.pending), NOW, 'message')).toContain('message requests already wait');
    expect(R.rateRefusal(cards('message', max.pending - 1), NOW, 'message')).toBeNull();
    expect(R.rateRefusal(cards('message', max.pending, { sending: { at: NOW, why: 'draft' } }), NOW, 'message')).toBeNull(); // approved: they wait for a session, not for the owner
    expect(R.rateRefusal(cards('message', max.perHour, { decision: 'dismiss' }), NOW, 'message')).toContain('in the last hour');
    expect(R.rateRefusal(cards('start', R.PER_HOUR_MAX, { decision: 'dismiss' }), NOW, 'message')).toBeNull();
    expect(R.rateRefusal(cards('message', max.perHour), NOW)).toBeNull();
  });

  test('the card shows the whole message and who asked; the status a caller reads; never an autonomy class', () => {
    const text = 'Run the tests again and report. '.repeat(14).trim();
    expect(text.length).toBeGreaterThan(400);
    const k = { id: 'abcd1234', cls: 'message', sessionId: TO, server: 'Home', name: 'parser', text, at: NOW, decision: null, askedBy: 'ffff',
      why: R.askedWhy('message', { id: FROM, name: 'Duet bridge' }, 'client:wt-mcp') };
    const view = C.cardView(k, null);
    expect(view.title).toBe('Send a message');
    expect(view.does).toBe(`Approve types this into "parser" on Home, which then acts on it: ${text}`);
    expect(view.why).toBe('Asked by "Duet bridge" (filed with credential "client:wt-mcp"). Nothing is sent unless you approve.');
    expect(view).not.toHaveProperty('askedBy');
    expect(C.CLASSES).not.toContain('message');
    expect(C.autonomyRecord(null, { a: k })).not.toHaveProperty('message');

    expect(M.statusOf(k, NOW)).toEqual({ id: 'abcd1234', server: 'Home', session: { sessionId: TO, name: 'parser' }, status: 'pending', expiresAt: NOW + R.TTL_MS });
    expect(M.statusOf(k, NOW + R.TTL_MS).status).toBe('expired');
    expect(M.statusOf(k, NOW + R.TTL_MS, true).status).toBe('pending'); // being sent right now
    expect(R.statusOf({ ...k, cls: 'start', start: {} }, NOW + R.TTL_MS, true).status).toBe('pending');
    expect(M.statusOf({ ...k, decision: 'approve', outcome: 'delivered' }, NOW)).toMatchObject({ status: 'sent', edited: false });
    expect(M.statusOf({ ...k, decision: 'send', outcome: 'delivered' }, NOW)).toMatchObject({ status: 'sent', edited: true });
    expect(M.statusOf({ ...k, decision: 'approve', outcome: 'uncertain' }, NOW).status).toBe('uncertain');
    expect(M.statusOf({ ...k, decision: 'dismiss' }, NOW).status).toBe('dismissed');
    expect(M.statusOf({ ...k, decision: 'retire', outcome: 'session gone' }, NOW)).toMatchObject({ status: 'withdrawn', reason: 'session gone' });
  });
});

test.describe('#763 an approved message that waits (pure)', () => {
  const card = { id: 'abcd1234', cls: 'message', sessionId: TO, server: 'Home', name: 'parser', text: 'go on', at: NOW };
  const read = (...ev) => C.foldCases([{ event: 'card', card }, ...ev.map((e) => ({ cardId: card.id, ...e }))]);
  const one = (...ev) => read(...ev).cards[card.id];

  test('the journal alone rebuilds it: approved, still the hour from the press, never the owner\'s item meanwhile', () => {
    const k = one({ event: 'sending', by: 'companion', why: 'not-idle', at: NOW + 1000 }, { event: 'sending', by: 'companion', why: 'draft', at: NOW + 61_000 });
    expect(k.sending).toEqual({ at: NOW + 1000, why: 'draft' });
    expect(R.expired(k, NOW + 10 * R.TTL_MS)).toBe(false);
    expect(C.ownerItems({ cards: { k } }, NOW + 2000)).toEqual([]);
    const v = C.cardView(k, null);
    expect(v.does).toContain('Approved. It is sent by itself as soon as the session can take it. Now there is unsent text in its box');
    expect(v.does).toContain('go on');
    for (const secret of ['sendingBy', 'words', 'askedBy']) expect(v).not.toHaveProperty(secret);
  });

  test('back to the owner: pushed when it stopped later, and Approve then sends the words they put in', () => {
    const T = NOW + 3600_000;
    const k = one({ event: 'sending', why: 'not-idle', words: 'my words', at: NOW + 1 }, { event: 'send-stopped', why: 'not-idle', said: 'Not sent: x', at: T });
    expect(k.sending).toBeNull();
    expect(R.messageWords(k)).toBe('my words');
    expect(C.cardView(k, null)).toMatchObject({ text: 'my words', at: T, request: { state: 'unsent', said: 'Not sent: x', expiresAt: T + R.TTL_MS } });
    expect(C.ownerItems({ cards: { k } }, T)).toMatchObject([{ what: 'Not sent: x', urgent: true }]);
    expect(M.statusOf(k, T)).toMatchObject({ status: 'pending', unsent: 'not-idle' });
    expect(JSON.stringify(M.statusOf(k, T))).not.toContain('my words');
  });

  test('a server that died while typing it: may have been typed, so it is never typed again; one that only waited goes on waiting', () => {
    const died = read({ event: 'sending', why: 'draft', at: NOW + 1 }, { event: 'applying', at: NOW + 2 });
    expect(C.settleApplying(died)).toEqual([card.id]);
    expect(M.statusOf(died.cards[card.id], NOW + 3).status).toBe('uncertain');
    for (const last of ['unapplied', 'sending']) {
      const waits = read({ event: 'sending', why: 'draft', at: NOW + 1 }, { event: 'applying', at: NOW + 2 }, { event: last, why: 'draft', at: NOW + 3 });
      expect(C.settleApplying(waits), last).toEqual([]);
      expect(waits.cards[card.id].sending.at, last).toBe(NOW + 1);
    }
  });

  test('#763 a session that handed off takes no message: refused at filing, naming the one that goes on', () => {
    expect(M.filingRefusal({ id: TO, handoffBlock: null, handedOff: null })).toBeNull();
    expect(M.filingRefusal({ id: TO, handoffBlock: 'handoff', handedOff: null }), 'one still handing off is waited for').toBeNull();
    const r = M.filingRefusal({ id: TO, handoffBlock: 'handed-off', handedOff: { to: FROM } });
    expect(r).toMatchObject({ refused: 'handed-off', successor: FROM, error: expect.stringContaining(`it handed its work to ${FROM}`) });
    const failed = M.filingRefusal({ id: TO, handoffBlock: 'handed-off', handedOff: null });
    expect(failed).not.toHaveProperty('successor');
    expect(failed.error).toContain('did not finish');
    for (const why of M.LASTING) expect(M.waitsOut(why, NOW, NOW), why).toBe(false);
  });

  test('what is waited out, for an hour from the press; an unknown refusal comes back at once', () => {
    for (const why of Object.keys(R.WAITS_FOR)) {
      expect(M.waitsOut(why, NOW, NOW + R.TTL_MS - 1), why).toBe(true);
      expect(M.waitsOut(why, NOW, NOW + R.TTL_MS), why).toBe(false);
    }
    for (const why of ['agent-gone', 'no-agent', 'handed-off', 'no-such-server', 'no stored token', 'HTTP 404', 'toString']) expect(M.waitsOut(why, NOW, NOW), why).toBe(false);
    expect(M.scanBlock(null)).toBe('not-in-scan');
    expect(M.scanBlock({ status: 'waiting' })).toBe('waiting');
    expect(M.scanBlock({ status: 'working' })).toBe('not-idle');
    expect(M.scanBlock({ status: 'idle', composerDraft: true })).toBe('draft');
    expect(M.scanBlock({ status: 'idle' })).toBeNull();
  });
});

// #626: a typed prompt is a bracketed paste, and bash redraws a pasted line: one send would count as two.
const LAUNCH = "bind 'set enable-active-region off'; printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
const TAG = '[web-terminal supervisor]';

/** One isolated authority with an asking session and a target "agent" that ran one turn and is idle. */
async function boot756(label, portBase, { env = {}, peerUrl = null, journal = null, checkIn = { typingQuietMin: 0.01, deliverMs: 1000 } } = {}) {
  const port = portBase + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const askerTok = crypto.randomBytes(32).toString('hex');
  const ownerTok = crypto.randomBytes(32).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt756-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: 'alpha', publicUrl: url, cluster: [{ name: 'alpha', url }, ...(peerUrl ? [{ name: 'beta', url: peerUrl }] : [])], leases: { authority: 'alpha' }, supervisor: {},
    checkIn }));
  const t = (name) => ({ label: name, created: Date.now(), expires: Date.now() + 3600e3 });
  fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [askerTok]: t('client:wt-mcp'), [ownerTok]: t('companion') }));
  fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify(peerUrl ? { [peerUrl]: { token: 'x', name: 'beta' } } : {}));
  if (journal) {
    fs.mkdirSync(path.join(dir, 'handoffs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'handoffs', 'supervisor-cases.jsonl'), journal.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  const S = await startServer(dir, port, label, { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300', ...env });
  const asker = await bearer(S.base, askerTok);
  const owner = await bearer(S.base, ownerTok);
  const X = { dir, S, asker, owner, from: '', to: '', made: [] };
  const create = async (name, data = {}) => {
    const r = await owner.post('/api/sessions', { data: { name, cwd: emptyCwd(name), ...data } });
    expect(r.ok(), await r.text()).toBe(true);
    const id = (await r.json()).id;
    X.made.push(id);
    return id;
  };
  X.from = await create('w756-asker');
  X.to = await create('w756-target', { agent: 'claude', autoCommand: LAUNCH });
  const rows = async () => (await (await owner.get('/api/sessions')).json());
  await until(async () => (await rows()).find((s) => s.id === X.to)?.agentReady === true, 'the target ready');
  await turn(X, 'Stop');
  await until(async () => {
    const ids = ((await (await owner.get('/api/supervisor/state')).json()).sessions || []).map((n) => n.id);
    return ids.includes(X.from) && ids.includes(X.to);
  }, 'both sessions in the scan');
  return X;
}
/** Start a turn in the target (`UserPromptSubmit`), and end it when [last] is 'Stop'. */
async function turn(X, last) {
  const c = await pwRequest.newContext({ baseURL: X.S.base });
  const headers = { 'X-WT-Hook-Token': fs.readFileSync(path.join(ROOT, '.hook-token'), 'utf8').trim(), 'X-WT-Session-ID': X.to };
  X.conv = X.conv || crypto.randomUUID();
  for (const ev of last === 'Stop' ? ['UserPromptSubmit', 'Stop'] : ['UserPromptSubmit']) {
    const r = await c.post('/api/hook', { headers, data: { hook_event_name: ev, session_id: X.conv, prompt: 'work' } });
    expect(r.status(), await r.text()).toBe(200);
  }
  await c.dispose();
  const want = last === 'Stop' ? 'idle' : 'working';
  await until(async () => (await (await X.owner.get('/api/sessions')).json()).find((s) => s.id === X.to)?.status === want, `the target ${want}`);
}
async function stop756(X) {
  if (!X) return;
  for (const id of X.made) { try { await X.owner.delete(`/api/sessions/${id}`); } catch { /* gone */ } }
  try { await X.asker.dispose(); await X.owner.dispose(); } catch { /* gone */ }
  try { await X.S.stop(); } catch { /* gone */ }
  try { fs.rmSync(X.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

test.describe.serial('#756 a message request end to end: nothing is typed until the owner approves', () => {
  test.setTimeout(120000);
  let X;
  const ask = (text, extra = {}) => X.asker.post('/api/mc/message-request', { data: { session: X.to, text, from: X.from, ...extra } });
  const filed = async (text) => { const r = await ask(text); expect(r.status(), await r.text()).toBe(202); return (await r.json()).id; };
  const decide = (who, id, data) => who.post(`/api/supervisor/cards/${id}`, { data });
  const status = async (id) => (await (await X.asker.get(`/api/mc/message-request/${id}`)).json()).status;
  const screen = async () => (await (await X.owner.get(`/api/sessions/${X.to}/scrollback`)).json()).data || '';
  const cards = async () => (await (await X.owner.get('/api/supervisor/state')).json()).cards || [];
  test.beforeAll(async () => { X = await boot756('c756', 18420); });
  test.afterAll(async () => { await stop756(X); });

  test('refused without a token, for an unknown asker or target, and for text that cannot be typed; no card is made', async () => {
    const before = (await cards()).length;
    const anon = await bearer(X.S.base, 'not-a-token');
    expect((await anon.post('/api/mc/message-request', { data: {}, maxRedirects: 0 })).status()).toBe(401);
    expect((await anon.get('/api/mc/message-request/deadbeef', { maxRedirects: 0 })).status()).toBe(401);
    await anon.dispose();
    expect((await ask('hi', { from: FROM })).status()).toBe(409);
    expect((await ask('hi', { session: TO })).status()).toBe(404);
    expect((await ask('two\nlines')).status()).toBe(400);
    expect((await X.asker.get('/api/mc/message-request/deadbeef')).status()).toBe(404);
    expect((await cards()).length).toBe(before);
  });

  let id;
  test('a request is a pending card on the target and types nothing; the asker can neither approve it nor put words in its place', async () => {
    id = await filed('run the parser tests again');
    const k = (await cards()).find((c) => c.id === id);
    expect(k).toMatchObject({ cls: 'message', decision: null, sessionId: X.to, server: 'alpha', title: 'Send a message', text: 'run the parser tests again' });
    expect(k).not.toHaveProperty('askedBy');
    expect(k.why).toContain('Asked by "w756-asker" (filed with credential "client:wt-mcp")');
    for (const data of [{ decision: 'approve' }, { decision: 'send', text: 'something else' }]) {
      const r = await decide(X.asker, id, data);
      expect(r.status()).toBe(403);
      expect((await r.json()).refused).toBe('asker');
    }
    expect(await status(id)).toBe('pending');
    expect(await screen()).not.toContain(TAG);
  });

  test('#763 a working session: ONE Approve waits, says why, and types it once the turn ends', async () => {
    await turn(X, 'working');
    const busy = await decide(X.owner, id, { decision: 'approve' });
    expect(busy.status(), await busy.text()).toBe(200);
    expect(await busy.json()).toMatchObject({ delivered: false, waiting: true, reason: expect.stringContaining('Now it is working') });
    expect(await (await X.asker.get(`/api/mc/message-request/${id}`)).json()).toMatchObject({ status: 'pending', approved: true, waitsFor: 'not-idle', expiresAt: null });
    const k = (await cards()).find((c) => c.id === id);
    expect(k.request).toMatchObject({ state: 'sending', decisions: ['dismiss'], expiresAt: null, said: expect.stringContaining('Approved. It is sent by itself') });
    expect(k).not.toHaveProperty('sendingBy');
    // A second press is told the same; words and Later no longer apply; the asker still decides nothing.
    expect(await (await decide(X.owner, id, { decision: 'approve' })).json()).toMatchObject({ waiting: true });
    for (const data of [{ decision: 'send', text: 'other words' }, { decision: 'later' }]) expect((await decide(X.owner, id, data)).status(), data.decision).toBe(409);
    expect((await decide(X.asker, id, { decision: 'approve' })).status()).toBe(403);
    await sleep(2500); // scans in between ask a session that still works nothing
    expect(await screen()).not.toContain(TAG);
    await turn(X, 'Stop');
    await until(async () => (await status(id)) === 'sent', 'the message sent by itself');
    await until(async () => (await screen()).includes(`${TAG} run the parser tests again`), 'the message on the target\'s screen');
    expect((await decide(X.owner, id, { decision: 'approve' })).status()).toBe(409);
    await sleep(2500);
    expect((await screen()).split('run the parser tests again').length - 1).toBe(1);
  });

  test('#763 an approved message that waits: Dismiss takes it back; the owner\'s own words wait in the same way', async () => {
    await turn(X, 'working');
    const back = await filed('taken back in time');
    const mine = await filed('the asker\'s wording');
    expect(await (await decide(X.owner, back, { decision: 'approve' })).json()).toMatchObject({ waiting: true });
    expect(await (await decide(X.owner, mine, { decision: 'send', text: 'the owner\'s wording' })).json()).toMatchObject({ waiting: true });
    expect((await cards()).find((c) => c.id === mine).request.facts).toContainEqual({ label: 'Message', value: 'the owner\'s wording' });
    expect((await decide(X.owner, back, { decision: 'dismiss' })).status()).toBe(200);
    await turn(X, 'Stop');
    await until(async () => (await status(mine)) === 'sent', 'the owner\'s words sent');
    expect(await (await X.asker.get(`/api/mc/message-request/${mine}`)).json()).toMatchObject({ edited: true });
    await until(async () => (await screen()).includes('the owner\'s wording'), 'the words on the screen');
    expect(await status(back)).toBe('dismissed');
    expect(await screen()).not.toContain('taken back in time');
    expect(await screen()).not.toContain('the asker\'s wording');
  });

  test('tell is refused: it would type the asker\'s words to the supervisor as the owner\'s note', async () => {
    const other = await filed('words the asker chose');
    const r = await decide(X.owner, other, { decision: 'tell', note: 'something to pass on' });
    expect(r.status(), await r.text()).toBe(400);
    expect((await r.json()).error).toContain('message request');
    expect(await status(other)).toBe('pending');
    expect((await decide(X.owner, other, { decision: 'dismiss' })).status()).toBe(200);
  });

  test('dismissed: nothing is typed and the request reads dismissed', async () => {
    const other = await filed('never mind this one');
    expect((await decide(X.owner, other, { decision: 'dismiss' })).status()).toBe(200);
    expect(await status(other)).toBe('dismissed');
    expect(await screen()).not.toContain('never mind this one');
  });

  test('the owner\'s own words in its place are typed instead, and the request says so', async () => {
    await turn(X, 'Stop'); // the fake agent starts no turn for the message typed before, and one in flight refuses the next
    const other = await filed('the first wording');
    const r = await decide(X.owner, other, { decision: 'send', text: 'the better wording' });
    expect(r.status(), await r.text()).toBe(200);
    expect(await (await X.asker.get(`/api/mc/message-request/${other}`)).json()).toMatchObject({ status: 'sent', edited: true });
    await until(async () => (await screen()).includes('the better wording'), 'the owner\'s words on the screen');
    expect(await screen()).not.toContain('the first wording');
  });
});

test.describe.serial('#763 the owner\'s own typing, and a server that just started, do not refuse the owner\'s Approve', () => {
  test.setTimeout(120000);
  let X;
  // The real quiet period, ten minutes: it counts from the server's start too. Found live 2026-12-22: the card came back at every press.
  test.beforeAll(async () => { X = await boot756('c756q', 18620, { checkIn: { deliverMs: 1000 } }); });
  test.afterAll(async () => { await stop756(X); });

  test('Approve is sent with no second press; a prompt nobody pressed for still keeps the ten minutes', async () => {
    const auto = await X.owner.post(`/api/sessions/${X.to}/prompt`, { data: { text: 'not asked for' } });
    expect(await auto.json()).toMatchObject({ delivered: false, refused: 'typing' });
    const r = await X.asker.post('/api/mc/message-request', { data: { session: X.to, text: 'one press is enough', from: X.from } });
    expect(r.status(), await r.text()).toBe(202);
    const { id } = await r.json();
    const a = await X.owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'approve' } });
    expect(a.status(), await a.text()).toBe(200);
    await until(async () => (await (await X.asker.get(`/api/mc/message-request/${id}`)).json()).status === 'sent', 'the message sent');
  });
});

test.describe.serial('#756 a message request nobody answers expires: the scan', () => {
  test.setTimeout(120000);
  let X;
  test.beforeAll(async () => { X = await boot756('c756x', 18470, { env: { WT_START_REQUEST_TTL_MS: '4000' } }); });
  test.afterAll(async () => { await stop756(X); });

  test('retires it, and a late Approve types nothing', async () => {
    const r = await X.asker.post('/api/mc/message-request', { data: { session: X.to, text: 'nobody answers', from: X.from } });
    expect(r.status(), await r.text()).toBe(202);
    const id = (await r.json()).id;
    await until(async () => (await (await X.asker.get(`/api/mc/message-request/${id}`)).json()).status === 'expired', 'the request to expire');
    await sleep(3000); // several scans (the rig scans every second)
    const late = await X.owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'approve' } });
    expect(late.status()).toBe(409);
    expect((await late.json()).error).toBe('already retired (expired)');
    expect((await (await X.owner.get(`/api/sessions/${X.to}/scrollback`)).json()).data || '').not.toContain('nobody answers');
  });

  test('#763 approved, and the session never free in its hour: it comes back once, says why, and is not typed later by itself', async () => {
    await turn(X, 'working');
    const r = await X.asker.post('/api/mc/message-request', { data: { session: X.to, text: 'never got a gap', from: X.from } });
    const { id } = await r.json();
    expect(await (await X.owner.post(`/api/supervisor/cards/${id}`, { data: { decision: 'approve' } })).json()).toMatchObject({ waiting: true });
    const card = async () => ((await (await X.owner.get('/api/supervisor/state')).json()).cards || []).find((c) => c.id === id);
    const back = await until(async () => { const k = await card(); return k.request && k.request.state === 'unsent' ? k : null; }, 'the card back');
    expect(back.request).toMatchObject({ said: 'Not sent: for an hour the session could not take it (it is working).', decisions: ['approve', 'send', 'later', 'dismiss'] });
    expect(back.at).toBeGreaterThan(0);
    await turn(X, 'Stop');
    await sleep(2500);
    expect((await (await X.owner.get(`/api/sessions/${X.to}/scrollback`)).json()).data || '').not.toContain('never got a gap');
  });
});

test.describe.serial('#756 a message request past its hour that no scan has retired yet', () => {
  test.setTimeout(150000);
  let X;
  // A slow scan, so the route's own check is what meets the late Approve.
  test.beforeAll(async () => { X = await boot756('c756g', 18520, { env: { WT_START_REQUEST_TTL_MS: '3000', WT_SUPERVISOR_EVERY_MS: '20000' } }); });
  test.afterAll(async () => { await stop756(X); });

  test('Approve and "send" are refused as expired and the card retires; nothing is typed', async () => {
    const file = async (text) => {
      const r = await X.asker.post('/api/mc/message-request', { data: { session: X.to, text, from: X.from } });
      expect(r.status(), await r.text()).toBe(202);
      return (await r.json()).id;
    };
    const ids = [await file('too late to approve'), await file('too late to edit')];
    await until(async () => (await (await X.asker.get(`/api/mc/message-request/${ids[1]}`)).json()).status === 'expired', 'the requests to expire');
    for (const [id, data] of [[ids[0], { decision: 'approve' }], [ids[1], { decision: 'send', text: 'my own words' }]]) {
      const r = await X.owner.post(`/api/supervisor/cards/${id}`, { data });
      expect(r.status(), await r.text()).toBe(409);
      expect(await r.json()).toMatchObject({ delivered: false, refused: 'expired', retired: true });
    }
    const screen = (await (await X.owner.get(`/api/sessions/${X.to}/scrollback`)).json()).data || '';
    expect(screen).not.toContain(TAG);
  });
});

/** A second machine (`beta`) holding one idle session. Its gated prompt answers as [mode] says: 'error500' a server
 *  error, else delivered after [delayMs]. */
async function fakePeer(session) {
  const peer = { mode: 'ok', delayMs: 0, prompts: 0 };
  const srv = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && url === '/api/sessions') return json(200, [{ id: session, name: 'w756-far', status: 'idle' }]);
    if (req.method === 'POST' && url === `/api/sessions/${session}/prompt`) {
      peer.prompts++;
      req.resume();
      if (peer.mode === 'error500') return json(500, { error: 'boom' });
      if (peer.mode.startsWith('refuse:')) return json(409, { delivered: false, refused: peer.mode.slice(7) });
      return void setTimeout(() => json(200, { delivered: true }), peer.delayMs);
    }
    json(404, { error: 'not found' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return Object.assign(peer, { url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) });
}

test.describe.serial('#756 a message for another machine: never typed twice', () => {
  test.setTimeout(150000);
  const FAR = '2b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
  const TTL = 6000;
  let X; let peer;
  const decide = (id, data) => X.owner.post(`/api/supervisor/cards/${id}`, { data });
  const state = async (id) => (await (await X.asker.get(`/api/mc/message-request/${id}`)).json()).status;
  const filed = async (text) => {
    const r = await X.asker.post('/api/mc/message-request', { data: { session: FAR, text, from: X.from } });
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };
  test.beforeAll(async () => {
    peer = await fakePeer(FAR);
    X = await boot756('c756p', 18570, { peerUrl: peer.url, env: { WT_START_REQUEST_TTL_MS: String(TTL) } });
    await until(async () => ((await (await X.owner.get('/api/supervisor/state')).json()).sessions || []).some((n) => n.id === FAR), 'the far session in the scan');
  });
  test.afterAll(async () => { await stop756(X); try { await peer.close(); } catch { /* gone */ } });

  test('the machine answers with a server error: uncertain, and a second Approve never asks it again', async () => {
    const id = await filed('the machine errors');
    peer.mode = 'error500';
    const n = peer.prompts;
    const r = await decide(id, { decision: 'approve' });
    expect(await r.json()).toMatchObject({ delivered: false, uncertain: true });
    expect(await state(id)).toBe('uncertain');
    expect((await decide(id, { decision: 'approve' })).status()).toBe(409);
    expect(peer.prompts).toBe(n + 1);
  });

  test('#763 the machine refuses for now: asked again by itself, until it types it; a server error then is never repeated', async () => {
    peer.mode = 'refuse:typing'; // what a machine from before 1.200.0 answers for ten minutes after a keystroke
    const a = await filed('typed at last');
    expect(await (await decide(a, { decision: 'approve' })).json()).toMatchObject({ waiting: true });
    let n = peer.prompts;
    await until(async () => peer.prompts > n + 1, 'the scans to ask again');
    Object.assign(peer, { mode: 'ok', delayMs: 0 });
    await until(async () => (await state(a)) === 'sent', 'the message sent');
    peer.mode = 'refuse:typing';
    const b = await filed('maybe typed');
    expect(await (await decide(b, { decision: 'approve' })).json()).toMatchObject({ waiting: true });
    peer.mode = 'error500';
    await until(async () => (await state(b)) === 'uncertain', 'the answer that may mean typed');
    n = peer.prompts;
    await sleep(2500);
    expect(peer.prompts).toBe(n);
  });

  test('#763 a refusal nothing can clear ends the card at the first Approve: it says why once and never comes back', async () => {
    for (const [code, says] of [['agent-gone', /^Not sent\. The agent in that session has exited.* The card was retired\.$/], ['handed-off', /^Not sent\. That session has already handed off to a new one\. The card was retired\.$/]]) {
      const id = await filed(`ends with ${code}`);
      peer.mode = `refuse:${code}`;
      const r = await decide(id, { decision: 'approve' });
      expect(r.status(), code).toBe(409);
      expect(await r.json(), code).toMatchObject({ delivered: false, refused: code, retired: true, reason: expect.stringMatching(says) });
      expect(await (await X.asker.get(`/api/mc/message-request/${id}`)).json(), code).toMatchObject({ status: 'withdrawn', reason: code });
      const n = peer.prompts;
      const again = await decide(id, { decision: 'approve' });
      expect(again.status(), code).toBe(409);
      await sleep(1500);
      expect(peer.prompts, `${code}: never asked again`).toBe(n);
      const cards = (await (await X.owner.get('/api/supervisor/state')).json()).cards;
      expect(cards.filter((k) => k.id === id && !k.decision), `${code}: no card waits`).toEqual([]);
    }
  });

  test('#763 what this server does not know comes back at the press, and can be approved again', async () => {
    const id = await filed('an unknown answer');
    peer.mode = 'refuse:something-new';
    const r = await decide(id, { decision: 'approve' });
    expect(r.status()).toBe(409);
    expect(await r.json()).toMatchObject({ delivered: false, refused: 'something-new' });
    expect(await state(id)).toBe('pending');
    Object.assign(peer, { mode: 'ok', delayMs: 0 });
    expect(await (await decide(id, { decision: 'approve' })).json()).toMatchObject({ delivered: true });
  });

  test('any other card stays as it was: a server error refuses it, and it can be approved again', async () => {
    const a = await X.owner.post('/api/supervisor/act', { data: { session: FAR, verb: 'wake', text: 'push the branch when ready' } });
    const { card } = await a.json();
    expect(card, 'a reserved word makes it a card').toBeTruthy();
    peer.mode = 'error500';
    const r = await decide(card, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(409);
    expect(await r.json()).toMatchObject({ delivered: false, refused: 'boom' });
    Object.assign(peer, { mode: 'ok', delayMs: 0 });
    expect(await (await decide(card, { decision: 'approve' })).json()).toMatchObject({ delivered: true });
  });

  test('while it is being sent: a second Approve, a Dismiss and a Later are busy, and the scan does not expire it', async () => {
    const id = await filed('a slow machine');
    Object.assign(peer, { mode: 'ok', delayMs: TTL + 4000 });
    const n = peer.prompts;
    const first = decide(id, { decision: 'approve' });
    await until(async () => peer.prompts === n + 1, 'the first Approve at the machine');
    for (const data of [{ decision: 'approve' }, { decision: 'send', text: 'other words' }, { decision: 'dismiss' }, { decision: 'later' }]) {
      const r = await decide(id, data);
      expect(r.status(), await r.text()).toBe(409);
      expect((await r.json()).refused, data.decision).toBe('busy');
    }
    await sleep(TTL + 1500); // past its time, several scans in
    expect(await state(id)).toBe('pending');
    const done = await first;
    expect(await done.json()).toMatchObject({ delivered: true });
    expect(await state(id)).toBe('sent');
    expect(peer.prompts).toBe(n + 1);
  });
});

test.describe.serial('#763 a server that was off since the owner approved', () => {
  test.setTimeout(150000);
  const FAR = '3b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
  const AWAY = '4b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
  let X; let peer;
  const at = Date.now() - 2 * R.TTL_MS;
  const card = (id, sessionId) => ({ event: 'card', at, card: { id, cls: 'message', sessionId, server: 'beta', name: 'w756-far', text: `old words ${id}`, at, askedBy: 'x' } });
  const state = async (id) => (await (await X.asker.get(`/api/mc/message-request/${id}`)).json());
  test.beforeAll(async () => {
    peer = await fakePeer(FAR);
    X = await boot756('c756o', 18670, { peerUrl: peer.url, journal: [
      card('aaaa0001', FAR), { event: 'sending', cardId: 'aaaa0001', by: 'companion', why: 'not-idle', at },
      card('aaaa0002', FAR), { event: 'sending', cardId: 'aaaa0002', by: 'companion', why: 'not-idle', at }, { event: 'applying', cardId: 'aaaa0002', at },
      { ...card('aaaa0003', AWAY), at: Date.now(), card: { ...card('aaaa0003', AWAY).card, at: Date.now(), server: 'gamma' } }] }); // a machine no scan reads: never proven gone
    await until(async () => ((await (await X.owner.get('/api/supervisor/state')).json()).sessions || []).some((n) => n.id === FAR), 'the far session in the scan');
  });
  test.afterAll(async () => { await stop756(X); try { await peer.close(); } catch { /* gone */ } });

  test('an approval over an hour old is not typed into a session that is free now: it comes back; one cut off while typing is never repeated', async () => {
    await until(async () => (await state('aaaa0001')).unsent === 'not-idle', 'the old approval back with the owner');
    expect((await state('aaaa0002')).status).toBe('uncertain');
    await sleep(2500);
    expect(peer.prompts).toBe(0);
  });

  test('a session whose machine is off: Approve waits for it, and asks nothing of a machine that cannot answer', async () => {
    const r = await X.owner.post('/api/supervisor/cards/aaaa0003', { data: { decision: 'approve' } });
    expect(await r.json()).toMatchObject({ waiting: true, reason: expect.stringContaining('its machine does not answer') });
    expect(await state('aaaa0003')).toMatchObject({ approved: true, waitsFor: 'not-in-scan' });
    expect(peer.prompts).toBe(0);
  });
});
