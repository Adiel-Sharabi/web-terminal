// @ts-check
// #958 - nothing development-related reaches the owner in quiet time, whatever sends it: the clock at its edges, the gate
// the senders outside this server post to, one alert per event for the cluster, and ONE notice when quiet hours end.
// Pure rules on a fake clock first; then two isolated servers (the authority and a peer) with a captured ntfy.
const { test, expect } = require('@playwright/test');
const http = require('http');
const Q = require('../lib/quiet-hours');
const A = require('../lib/owner-alert');
const S = require('../lib/supervisor');
const sw = require('../lib/account-autoswitch');
const { sleep, until } = require('./supervisor-rig');
const { bootRig } = require('./mc-request-rig');

const HOUR = 3600e3, MIN = 60e3;
const cfg = Q.quietConfig(undefined);
/** An instant given as a Jerusalem wall clock. */
const at = (y, m, d, hh, mm) => Q.zonedTime(y, m, d, hh * 60 + mm, 'Asia/Jerusalem');
const quiet = (...t) => Q.quietAt(at(...t), cfg).quiet;

test.describe('#958 the clock at its edges (Jerusalem)', () => {
  test('a week night: 21:59 sounds, 22:00 is quiet, 07:59 is quiet, 08:00 sounds', () => {
    for (const [y, m, d] of [[2026, 12, 22], [2027, 7, 13]]) { // winter and summer time
      expect(quiet(y, m, d, 21, 59)).toBe(false);
      expect(quiet(y, m, d, 22, 0)).toBe(true);
      expect(quiet(y, m, d + 1, 7, 59)).toBe(true);
      expect(quiet(y, m, d + 1, 8, 0)).toBe(false);
    }
  });

  test('Shabbat covers at least an hour before the Friday sunset to an hour after the Saturday one, and one run with its nights', () => {
    for (const [y, m, d] of [[2026, 12, 25], [2027, 3, 26], [2027, 6, 25], [2027, 10, 29]]) { // Fridays
      const sunset = (day) => Q.sunBelow(y, m, day, cfg.latitude, cfg.longitude, 0.833);
      const start = Q.quietAt(sunset(d), cfg).since, end = Q.quietAt(sunset(d), cfg).until;
      expect(start).toBeLessThanOrEqual(sunset(d) - HOUR);
      expect(start).toBeGreaterThan(sunset(d) - 2.5 * HOUR); // Friday noon is not quiet
      expect(Q.quietAt(start - MIN, cfg).quiet).toBe(false);
      expect(Q.quietAt(start, cfg).quiet).toBe(true);
      expect(end).toBeGreaterThanOrEqual(sunset(d + 1) + HOUR);
      expect(Q.quietAt(at(y, m, d + 1, 12, 0), cfg).quiet).toBe(true); // Saturday noon
      expect(Q.quietAt(end - MIN, cfg).quiet).toBe(true);
      const afterEnd = Q.quietAt(end, cfg).quiet;
      expect(afterEnd).toBe(false);
    }
  });

  test('today, Friday 2026-12-25: quiet from before 15:40 until Saturday evening', () => {
    expect(quiet(2026, 12, 25, 14, 0)).toBe(false);
    expect(quiet(2026, 12, 25, 15, 40)).toBe(true);
    expect(quiet(2026, 12, 26, 8, 0)).toBe(true); // Shabbat morning is not the end of the night
    expect(quiet(2026, 12, 26, 17, 40)).toBe(true);
    expect(quiet(2026, 12, 26, 19, 0)).toBe(false);
  });

  test('the two clock changes keep the wall clock: Friday 2027-03-26 forward, Sunday 2026-10-25 back', () => {
    // The night before a change and the night after it, both edges.
    for (const [y, m, d] of [[2027, 3, 25], [2026, 10, 25], [2026, 10, 26]]) {
      expect(quiet(y, m, d, 21, 59), `${y}-${m}-${d} 21:59`).toBe(false);
      expect(quiet(y, m, d, 22, 0)).toBe(true);
      expect(quiet(y, m, d + 1, 7, 59)).toBe(true);
      expect(quiet(y, m, d + 1, 8, 0)).toBe(false);
    }
  });
});

test.describe('#958 the gate (pure)', () => {
  const NOW = at(2026, 12, 22, 12, 0);
  const relay = (title, more = {}) => A.fromNtfy({ topic: 't1', headers: { title, priority: '4', ...more }, body: more.body || 'words' }, 'Box').alert;

  test('both publish forms of ntfy are read; what is not one is refused', () => {
    expect(relay('Disk: low', { tags: 'warning, x', click: 'https://a/b' })).toMatchObject({ topic: 't1', title: 'Disk: low', message: 'words', priority: 4, tags: ['warning', 'x'], click: 'https://a/b', server: 'Box', routine: false });
    const j = A.fromNtfy({ body: JSON.stringify({ topic: 't2', title: 'Center: needs a look', message: 'm', priority: 4, tags: ['warning'] }) }, 'Box');
    expect(j.alert).toMatchObject({ topic: 't2', title: 'Center: needs a look', routine: false });
    for (const bad of [{ body: 'x' }, { body: '[]' }, { body: '{"title":"no topic"}' }, { topic: '../x', body: 'x' }, { topic: 'a b', body: 'x' }]) expect(A.fromNtfy(bad, 'Box').ok, JSON.stringify(bad)).toBe(false);
    // A UTF-8 title arrives as latin1 from Node.
    const he = String.fromCodePoint(0x5E9, 0x5DC, 0x5D5, 0x5DD);
    expect(relay(Buffer.from(he, 'utf8').toString('latin1')).title).toBe(he);
  });

  test('routine is good news or ntfy default priority - unless the sender says it needs the owner', () => {
    expect(relay('Center: working again').routine).toBe(true);
    expect(relay('verify RECOVERED on x').routine).toBe(true);
    expect(relay('Report', { priority: '2' }).routine).toBe(true);
    // Words that only sound like good news are an alert (priority 4 and up).
    for (const t of ['Backup not completed', 'CI no longer green', 'Outage not resolved', 'Never recovered']) expect(relay(t, { priority: '5' }), t).toMatchObject({ routine: false, good: false });
    // A quiet report is dropped but is no "it is over": it leaves a held alert standing.
    expect(relay('Center: low news', { priority: '3' })).toMatchObject({ routine: true, good: false });
    expect(relay('Center: ok', { priority: '2', tags: 'white_check_mark' }).good).toBe(true);
    expect(relay('Report', { priority: 'high' }).routine).toBe(false);
    expect(relay('Report', { priority: '2', 'x-needs-owner': '3 worktrees' })).toMatchObject({ routine: false, needs: '3 worktrees' });
  });

  test('one event is one alert: another machine, a retry; new words or a later day are news', () => {
    const f = (server, now) => ({ ...sw.alertOf('all-capped', { server, earliest: { resetAt: NOW + 5 * HOUR }, now }), topic: 't', server, title: 'All spent', message: `m ${server}`, priority: 4 });
    let r = A.decide(A.clean(f('Home', NOW)), { seen: {}, quiet: false, now: NOW });
    expect(r.state).toBe('sent');
    for (const [server, late] of [['XPS', MIN], ['Office', 7 * MIN], ['Help', 9 * MIN]]) {
      r = A.decide(A.clean(f(server, NOW + late)), { seen: r.seen, quiet: false, now: NOW + late });
      expect(r.state, server).toBe('duplicate');
    }
    expect(A.decide(A.clean(f('Home', NOW + 13 * HOUR)), { seen: r.seen, quiet: false, now: NOW + 13 * HOUR }).state).toBe('sent');
    // Two switches between the same accounts are one, a failed one is its machine's own.
    const k = (kind, server, more = {}) => sw.alertOf(kind, { server, from: 'a', to: 'b', now: NOW, ...more }).key;
    expect(k('switched', 'Home')).toBe(k('switched', 'XPS'));
    expect(k('failed', 'Home')).not.toBe(k('failed', 'XPS'));
    // A relayed alert repeats only with the same words.
    const s = A.decide(relay('Disk: low'), { seen: {}, quiet: false, now: NOW }).seen;
    expect(A.decide(relay('Disk: low'), { seen: s, quiet: false, now: NOW + MIN }).state).toBe('duplicate');
    expect(A.decide(relay('Disk: low', { body: 'lower' }), { seen: s, quiet: false, now: NOW + MIN }).state).toBe('sent');
    expect(A.decide(relay('Disk: low'), { seen: s, quiet: false, now: NOW + 2 * HOUR }).state).toBe('sent');
  });

  test('quiet time drops the routine and holds the rest; what ended by itself is not told after it', () => {
    expect(A.decide(relay('x', { priority: '2' }), { quiet: true, now: NOW }).state).toBe('dropped');
    expect(A.decide(relay('x'), { quiet: true, now: NOW }).state).toBe('held');
    const a = A.clean({ key: 'k', topic: 't', title: 'All spent', message: '\n first\nsecond', priority: 4, expiresAt: NOW });
    expect(A.summaryLine(a, NOW - 1)).toEqual({ name: 'All spent', what: 'first' });
    expect(A.summaryLine(a, NOW)).toBeNull();
  });

  test('a peer hands over data, not trust: a bad shape is no alert, and lengths are cut', () => {
    for (const bad of [null, {}, { key: 'k' }, { key: 'k', title: 't', topic: 'a/b' }, { key: 1, title: 't', topic: 'a' }]) expect(A.clean(bad)).toBeNull();
    expect(A.clean({ key: 'k', title: 'x'.repeat(999), topic: 'a', dedupeMs: 1e15, routine: 'yes' })).toMatchObject({ routine: false, dedupeMs: 7 * 24 * HOUR, priority: 3 });
    expect(A.isGateUrl('http://127.0.0.1:7681/ntfy-gate')).toBe(true);
    for (const u of ['https://ntfy.sh', 'http://10.0.0.1:7681/ntfy-gate', undefined]) expect(A.isGateUrl(u)).toBe(false);
  });

  test('the first scan after quiet hours says one thing, also for what never climbed the ladder', () => {
    const wait = { id: 's1', server: 'alpha', name: 'one', reason: { kind: 'you', text: 'approve a tool', source: 'status' } };
    const base = { ladder: {}, quiet: false, now: NOW, cfg: { pushAfterMs: 0 } };
    const plan = (nodes, more) => S.ownerPlan({ ...base, graph: { nodes, complete: true }, ...more });
    expect(plan([wait], {}).summary).toBeNull(); // by day an approval is its own server's push
    expect(plan([wait], { wake: true })).toMatchObject({ pushes: [], summary: { count: 1, id: 's1', items: [{ name: 'one', what: 'approve a tool' }] } });
    expect(plan([wait], { wake: true, night: [{ name: 'Center', what: 'down' }] }).summary).toMatchObject({ count: 2 });
    expect(plan([], { wake: true, night: [{ name: 'Center', what: 'down' }] }).summary).toMatchObject({ count: 1, id: null, items: [{ name: 'Center', what: 'down' }] });
    // A session named by its wait is not counted again by the notice its own server held.
    expect(plan([wait], { wake: true, night: [{ id: 's1', name: 'one', what: 'x' }, { id: 's9', server: 'beta', name: 'nine', what: 'API error' }] }).summary).toMatchObject({ count: 2, id: 's1' });
    expect(plan([], { wake: true, night: [{ id: 's9', server: 'beta', name: 'nine', what: 'API error' }] }).summary).toMatchObject({ count: 1, id: 's9', server: 'beta' });
    // An older server may still report a session as ignoring quiet hours: not when this one allows none.
    const loud = { id: 's2', server: 'old', name: 'two', ignoreQuietHours: true, reason: { kind: 'you', source: 'reported', text: 'pick' }, wait: { on: 'you', what: 'pick', at: NOW - 1 } };
    expect(plan([loud], { quiet: true }).pushes).toHaveLength(1);
    expect(plan([loud], { quiet: true, exceptions: false }).pushes).toEqual([]);
    expect(plan([], { wake: true }).summary).toBeNull(); // nothing needs the owner: no notice
    expect(plan([{ ...wait, notifyLevel: 'off' }], { wake: true }).summary).toBeNull();
  });
});

test.describe.serial('#958 a cluster: the authority and a peer', () => {
  test.setTimeout(150000);
  /** @type {any} */ let X;
  /** @type {any} */ let P;
  const all = [];
  const drain = async () => {
    for (const s of [X, P]) all.push(...(await (await s.c.owner.get('/api/push/ntfy-test-sink')).json()).items);
    return all;
  };
  const setQuiet = async (on) => { for (const s of [X, P]) await s.c.owner.post('/api/test/quiet', { data: { quiet: on } }); };
  /** What a script on a machine does: ntfy's publish, no credential. */
  const publish = (s, topic, title, body, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request(`${s.S.base}/ntfy-gate/${topic}`, { method: 'POST', headers: { Title: title, Priority: '4', ...headers } }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b || '{}') }));
    });
    r.on('error', reject); r.end(body);
  });

  test.beforeAll(async () => {
    X = await bootRig('c958', 18970, { env: { WT_NTFY_TEST: '1' } });
    const url = X.S.base;
    P = await bootRig('p958', 19030, { env: { WT_NTFY_TEST: '1' }, config: { serverName: 'beta', leases: { authority: 'alpha' }, cluster: [{ name: 'alpha', url }] } });
    require('fs').writeFileSync(require('path').join(P.dir, 'cluster-tokens.json'), JSON.stringify({ [url]: { token: X.tok.asker, name: 'alpha' } }));
    await sleep(5500); // the token file is read again after its 5 s cache
  });
  test.afterAll(async () => { if (P) await P.stop(); if (X) await X.stop(); });

  test('by day an alert goes out once, whichever machine tells it, and only the authority sends', async () => {
    expect((await publish(X, 'spec', 'Box: down', 'same words')).json.state).toBe('sent');
    const other = await publish(P, 'spec', 'Box: down', 'same words');
    expect(other).toMatchObject({ status: 200, json: { state: 'sent' } }); // another machine's own box: its own subject
    expect((await publish(P, 'spec', 'Box: down', 'same words')).json.state).toBe('duplicate');
    const items = (await drain()).filter((i) => i.title === 'Box: down');
    expect(items.map((i) => i.server).sort()).toEqual(['alpha', 'beta']);
    const peerSink = (await (await P.c.owner.get('/api/push/ntfy-test-sink')).json()).items;
    expect(peerSink).toEqual([]);
  });

  test('the gate takes this machine only, and never a web page', async () => {
    expect((await publish(X, 'spec', 'x', 'y', { 'X-Forwarded-For': '100.1.1.1' })).status).toBe(401);
    expect((await publish(X, 'spec', 'x', 'y', { Origin: 'http://evil.example' })).status).toBe(401);
    expect((await publish(X, 'a%2Fb', 'x', 'y')).status).toBe(400);
    const { request } = require('@playwright/test');
    const anon = await request.newContext({ baseURL: X.S.base });
    expect((await anon.post('/api/owner-alerts', { data: { alert: {} } })).status()).toBe(401);
    await anon.dispose();
    expect((await P.c.owner.post('/api/owner-alerts', { data: { alert: {} } })).status()).toBe(409); // not the one that decides
  });

  test('quiet hours: nothing goes out from any machine; then ONE notice with what still stands', async () => {
    await drain();
    const before = all.length;
    await setQuiet(true);
    await sleep(2500); // a scan sees the quiet
    expect((await publish(P, 'spec', 'Cleaner beta', 'freed 3 GB', { Priority: '2' })).json.state).toBe('dropped');
    expect((await publish(P, 'spec', 'Center: needs a look', 'the nightly reading failed')).json.state).toBe('held');
    expect((await publish(X, 'spec', 'Line: broken', 'red')).json.state).toBe('held');
    expect((await publish(X, 'spec', 'Line: working again', 'green')).json.state).toBe('dropped'); // takes the held one with it
    const held = await (await X.c.owner.get('/api/owner-alerts')).json();
    expect(held.held.map((h) => h.title)).toEqual(['Center: needs a look']);
    expect(JSON.stringify(held)).not.toContain('"spec"'); // never the topic
    await sleep(2500);
    expect((await drain()).length).toBe(before);
    await setQuiet(false);
    await until(async () => (await drain()).length > before, 'the one notice');
    await sleep(4000);
    const after = (await drain()).slice(before);
    expect(after.length, JSON.stringify(after)).toBe(1);
    expect(JSON.stringify(after[0])).toContain('Center: needs a look');
    expect(JSON.stringify(after[0])).not.toContain('Line');
  });

  test('a machine that slept through the summary does not add a second notice', async () => {
    await drain();
    const before = all.length;
    const alert = { key: 'relay|gamma|Late', topic: 'spec', title: 'Late: down', message: 'x', priority: 4, sameText: true, dedupeMs: 1000 };
    expect(await (await X.c.owner.post('/api/owner-alerts', { data: { alert, night: true, quiet: false } })).json()).toMatchObject({ state: 'dropped' });
    expect(await (await X.c.owner.post('/api/owner-alerts', { data: { owner: { id: 's', server: 'gamma', name: 'n', text: 't' }, night: true, quiet: false } })).json()).toMatchObject({ state: 'dropped' });
    await sleep(3000);
    expect((await drain()).slice(before)).toEqual([]);
    // Held after the last summary: this server missed that night, so it is told, once.
    expect(await (await X.c.owner.post('/api/owner-alerts', { data: { alert: { ...alert, key: 'relay|gamma|Missed', title: 'Missed: down' }, night: true, quiet: false, at: Date.now() } })).json()).toMatchObject({ state: 'held' });
    await until(async () => (await drain()).length > before, 'its own notice');
    await sleep(4000);
    expect((await drain()).slice(before).length).toBe(1);
  });

  test('a night with nothing left to do ends in silence', async () => {
    await drain();
    const before = all.length;
    await setQuiet(true);
    await sleep(2500);
    await publish(P, 'spec', 'Cleaner beta', 'freed 4 GB', { Priority: '2' });
    await setQuiet(false);
    await sleep(4000);
    expect((await drain()).slice(before)).toEqual([]);
  });

  test('a restart across the end of quiet hours still sends the one notice', async () => {
    await setQuiet(true);
    await sleep(2500);
    expect((await publish(X, 'spec', 'Night: broken', 'still red')).json.state).toBe('held');
    await X.restart(); // the forced quiet dies with the process: it comes up by day
    const sink = async () => (await (await X.c.owner.get('/api/push/ntfy-test-sink')).json()).items;
    const got = await until(async () => { const i = await sink(); return i.length ? i : null; }, 'the notice after the restart');
    await sleep(4000);
    expect(got.concat(await sink()).length, JSON.stringify(got)).toBe(1);
    expect(JSON.stringify(got)).toContain('Night: broken');
  });

  test('the authority away: a quiet alert waits on its machine and is handed over later, never sent from there', async () => {
    await setQuiet(true);
    await X.S.stop();
    expect((await publish(P, 'spec', 'Far: down', 'x')).json.state).toBe('held');
    await sleep(2000);
    expect((await (await P.c.owner.get('/api/push/ntfy-test-sink')).json()).items).toEqual([]);
    expect((await (await P.c.owner.get('/api/owner-alerts')).json()).held.map((h) => h.title)).toEqual(['Far: down']);
  });
});

// The next sender: a script here that posts to ntfy by itself would be one quiet hours never see.
test('#958 nothing in this repo names the ntfy server as a place to post to, but the gate and the one sender', () => {
  const fs = require('fs'), path = require('path');
  const root = path.join(__dirname, '..');
  const files = ['server.js', 'pty-worker.js', 'monitor.js', ...['lib', 'scripts'].flatMap((d) => fs.readdirSync(path.join(root, d)).filter((f) => /\.(js|ps1|sh)$/.test(f)).map((f) => `${d}/${f}`))];
  const named = files.filter((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').some((l) => /https?:\/\/ntfy\./.test(l) && !/^\s*(\/\/|\*|#)/.test(l)));
  expect(named.sort()).toEqual(['lib/notify-push.js', 'server.js']);
});
