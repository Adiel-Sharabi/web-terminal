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
const R = require('../lib/mc-start-request');
const C = require('../lib/supervisor-cases');
const { emptyCwd } = require('./test-helpers');
const { until, startServer, bearer } = require('./supervisor-rig');

const FROM = '0b0e1d2c-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
const NOW = 1_800_000_000_000;

test.describe('#739 start request rules (lib/mc-start-request.js)', () => {
  test('the request takes project, server, task and from, nothing else; task is the brief, never pasted', () => {
    const ok = R.parseRequest({ project: 'p', server: 'Home', task: '  fix the build  ', from: FROM.toUpperCase() });
    expect(ok).toEqual({ value: { start: { project: 'p', server: 'Home', brief: 'fix the build', paste: false }, from: FROM } });
    // Anything Start work would take beyond these (a mission, a line, a hunt, a name, paste) is refused, named.
    for (const k of ['subjects', 'mission', 'line', 'hunt', 'name', 'paste', 'brief', 'cwd', 'autoCommand']) {
      expect(R.parseRequest({ project: 'p', server: 'h', task: 't', from: FROM, [k]: 'x' }).error).toContain(`unknown field "${k}"`);
    }
    expect(R.parseRequest({ project: 'p', server: 'h', task: 't' }).error).toContain('from is required');
    expect(R.parseRequest({ project: 'p', server: 'h', task: 't', from: 'me' }).error).toContain('from is required');
    expect(R.parseRequest({ project: 'p', server: 'h', task: '  ', from: FROM }).error).toContain('task is required');
    expect(R.parseRequest({ project: 'p', server: 'h', task: 'x'.repeat(R.TASK_MAX + 1), from: FROM }).error).toContain(`at most ${R.TASK_MAX}`);
    expect(R.parseRequest(null).error).toBeTruthy();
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

  test('what the owner reads is all that runs: the longest task shows whole, on the card and in what Approve does', () => {
    const task = 'Fix the build, then check each machine and report: '.repeat(10).slice(0, R.TASK_MAX).trim();
    expect(task.length).toBeGreaterThan(450);
    const p = R.parseRequest({ project: 'p', server: 'Home', task, from: FROM });
    const checked = { project: 'p', projectName: 'Widgets', server: 'Home', command: 'claude --dangerously-skip-permissions' };
    const c = R.cardOf(p.value.start, checked, { id: FROM, name: 'Duet bridge' });
    // The brief Approve runs is the card's task, character for character.
    expect(c.start.task).toBe(c.start.body.brief);
    expect(c.text.endsWith(task)).toBe(true);
    const view = C.cardView({ id: 'abcd1234', cls: 'start', sessionId: FROM, server: 'Home', name: 'Duet bridge', text: c.text, at: NOW, start: c.start }, null);
    expect(view.does).toContain(`to: ${task}. Asked by`);
  });
});

test.describe.serial('#739 a start request end to end: nothing starts until the owner approves', () => {
  test.setTimeout(120000);
  const LAUNCH = "printf '\\xe2\\x9d\\xaf\\xc2\\xa0 ready\\n\\x1b[>0q'; echo claude";
  const port = 18260 + Math.floor(Math.random() * 40);
  const url = `http://127.0.0.1:${port}`;
  const askerTok = crypto.randomBytes(32).toString('hex');
  const ownerTok = crypto.randomBytes(32).toString('hex');
  let dir; let S; let asker; let owner; let from; let projectDir;
  const started = [];
  const rows = async () => (await (await owner.get('/api/sessions')).json());
  const state = async () => (await owner.get('/api/supervisor/state')).json();
  const ask = (data) => asker.post('/api/mc/start-request', { data });
  const body = (extra = {}) => ({ project: 'widgets', server: 'alpha', task: 'fix the build', from, ...extra });

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt739-'));
    projectDir = emptyCwd('w739-project');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      serverName: 'alpha', publicUrl: url, cluster: [{ name: 'alpha', url }], leases: { authority: 'alpha' }, supervisor: {},
      projects: [{ id: 'widgets', name: 'Widgets', match: { repos: ['acme/widgets'], paths: [projectDir] } }],
      mc: { startCommand: 'echo' },
    }));
    const t = (label) => ({ label, created: Date.now(), expires: Date.now() + 3600e3 });
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [askerTok]: t('client:wt-mcp'), [ownerTok]: t('companion') }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), '{}');
    S = await startServer(dir, port, 'c739', { WT_SUPERVISOR_DISPATCHER_CMD: LAUNCH, WT_SUPERVISOR_MINUTE_MS: '300' });
    asker = await bearer(S.base, askerTok);
    owner = await bearer(S.base, ownerTok);
    // The asking session (the Duet bridge's place), in the supervisor's scan.
    const r = await owner.post('/api/sessions', { data: { name: 'w739-asker', cwd: emptyCwd('w739-asker') } });
    expect(r.ok(), await r.text()).toBe(true);
    from = (await r.json()).id;
    await until(async () => (await state()).sessions?.some((n) => n.id === from), 'the asker in the scan');
  });
  test.afterAll(async () => {
    for (const id of [from, ...started]) { try { await owner.delete(`/api/sessions/${id}`); } catch { /* gone */ } }
    try { await asker.dispose(); await owner.dispose(); } catch { /* gone */ }
    try { await S.stop(); } catch { /* gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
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
    expect((await bad.json()).error).toContain('no project "nope"');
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
});
