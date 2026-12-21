// @ts-check
// lib/claude-relogin-relay.js + lib/claude-relogin-cluster.js (#764): the loopback relay on the browser PC,
// the pure renewal/alert rules, and the orchestrator driven with fake peers. No server is started.
const { test, expect } = require('@playwright/test');
const http = require('http');
const net = require('net');
const { createRelay } = require('../lib/claude-relogin-relay');
const {
  loginsOf, planRenewal, alertDecision, dayKey, createOrchestrator, MAX_RELAY_RESTARTS, NoSuchMachine,
} = require('../lib/claude-relogin-cluster');
const { createPeerReads } = require('../lib/peer-reads');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const CODE = 'abcd1234efgh';
const STATE = 'state5678ijkl';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- socket helpers
function listenOn(host, port = 0, handler) {
  return new Promise((resolve, reject) => {
    const s = http.createServer(handler || ((req, res) => { res.end('foreign'); }));
    s.once('error', reject);
    s.listen({ port, host, exclusive: true }, () => resolve(s));
  });
}
const closeServer = (s) => new Promise((r) => { try { s.close(() => r(undefined)); } catch { r(undefined); } });
async function freePort() {
  const s = await listenOn('127.0.0.1', 0);
  const { port } = /** @type {import('net').AddressInfo} */ (s.address());
  await closeServer(s);
  return port;
}
async function hasIPv6() {
  try { const s = await listenOn('::1', 0); await closeServer(s); return true; } catch { return false; }
}
function req(host, port, path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const r = http.request({ host, port, path, method }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    r.on('error', reject);
    r.end();
  });
}
const canConnect = (host, port) => new Promise((resolve) => {
  const c = net.connect({ host, port }, () => { c.destroy(); resolve(true); });
  c.on('error', () => resolve(false));
});
/** The port can be bound again on [host] (retries: a close finishes a moment after close()). */
async function becomesFree(host, port) {
  for (let i = 0; i < 20; i++) {
    try { const s = await listenOn(host, port); await closeServer(s); return true; } catch { await sleep(25); }
  }
  return false;
}

// ---------------------------------------------------------------- relay
test.describe('createRelay: the loopback relay', () => {
  /** @type {any[]} */ let relays = [];
  /** @type {any[]} */ let holders = [];
  test.afterEach(async () => {
    for (const r of relays) r.close();
    for (const h of holders) await closeServer(h);
    relays = []; holders = [];
  });
  function relay(onCallback, extra = {}) {
    const r = createRelay({ onCallback, ...extra });
    relays.push(r);
    return r;
  }
  const valid = `/callback?code=${CODE}&state=${STATE}`;

  test('binds 127.0.0.1 and ::1; a valid callback reaches onCallback once and answers 200', async () => {
    const calls = [];
    const r = relay(async (key, cb) => { calls.push([key, cb]); return { ok: true }; });
    const port = await freePort();
    const out = await r.ensure([{ key: 'm1|a@example.com', port }]);
    expect(out).toEqual([{ key: 'm1|a@example.com', port, ok: true }]);
    const res = await req('127.0.0.1', port, valid);
    expect(res.status).toBe(200);
    expect(calls).toEqual([['m1|a@example.com', { code: CODE, state: STATE }]]);
    if (await hasIPv6()) {
      const res6 = await req('::1', port, valid);
      expect(res6.status).toBe(200);
      expect(calls.length).toBe(2);
    }
  });

  test('only an exact GET /callback is served', async () => {
    let n = 0;
    const r = relay(async () => { n++; return { ok: true }; });
    const port = await freePort();
    await r.ensure([{ key: 'k', port }]);
    expect((await req('127.0.0.1', port, '/other')).status).toBe(404);
    expect((await req('127.0.0.1', port, '/')).status).toBe(404);
    expect((await req('127.0.0.1', port, valid, 'POST')).status).toBe(405);
    expect((await req('127.0.0.1', port, `${valid}&extra=1`)).status).toBe(400);
    expect((await req('127.0.0.1', port, `${valid}&code=zzzzzzzzzz`)).status).toBe(400);
    expect((await req('127.0.0.1', port, `/callback?code=${CODE}%20x&state=${STATE}`)).status).toBe(400);
    expect((await req('127.0.0.1', port, `/callback?code=short&state=${STATE}`)).status).toBe(400);
    expect((await req('127.0.0.1', port, `/callback?code=${CODE}`)).status).toBe(400);
    expect((await req('127.0.0.1', port, '/callback')).status).toBe(400);
    expect(n).toBe(0);
  });

  test('a failed hand-over answers 502 and never echoes the code or state', async () => {
    const port = await freePort();
    let mode = 'notok';
    const r = relay(async () => {
      if (mode === 'notok') return { ok: false, error: 'answered 500' };
      throw new Error(`boom ${CODE} ${STATE}`);
    });
    await r.ensure([{ key: 'k', port }]);
    for (const m of ['notok', 'reject']) {
      mode = m;
      const res = await req('127.0.0.1', port, valid);
      expect(res.status).toBe(502);
      expect(res.body).not.toContain(CODE);
      expect(res.body).not.toContain(STATE);
    }
  });

  test('the relay never logs the query (console spied during a callback)', async () => {
    const port = await freePort();
    const r = relay(async () => ({ ok: true }));
    await r.ensure([{ key: 'k', port }]);
    const seen = [];
    const names = ['log', 'info', 'warn', 'error', 'debug'];
    const orig = names.map((n) => console[n]);
    names.forEach((n) => { console[n] = (...a) => { seen.push(a.join(' ')); }; });
    try { await req('127.0.0.1', port, valid); } finally { names.forEach((n, i) => { console[n] = orig[i]; }); }
    expect(seen.join('\n')).not.toContain(CODE);
    expect(seen.join('\n')).not.toContain(STATE);
  });

  test('edge 3: a port held on 127.0.0.1 is EADDRINUSE, the holder is untouched, ::1 is released', async () => {
    test.skip(!(await hasIPv6()), 'no IPv6 on this machine: no other family to release');
    const port = await freePort();
    const holder = await listenOn('127.0.0.1', port);
    holders.push(holder);
    const r = relay(async () => ({ ok: true }));
    const out = await r.ensure([{ key: 'k', port }]);
    expect(out).toEqual([{ key: 'k', port, ok: false, error: 'EADDRINUSE' }]);
    expect((await req('127.0.0.1', port, '/x')).body).toBe('foreign');
    expect(await becomesFree('::1', port)).toBe(true);
    expect(r.status()).toEqual([]);
  });

  test('edge 3: a port held on ::1 is EADDRINUSE, the holder is untouched, 127.0.0.1 is released', async () => {
    test.skip(!(await hasIPv6()), 'no IPv6 on this machine');
    const port = await freePort();
    const holder = await listenOn('::1', port);
    holders.push(holder);
    const r = relay(async () => ({ ok: true }));
    const out = await r.ensure([{ key: 'k', port }]);
    expect(out[0]).toMatchObject({ ok: false, error: 'EADDRINUSE' });
    expect((await req('::1', port, '/x')).body).toBe('foreign');
    expect(await becomesFree('127.0.0.1', port)).toBe(true);
  });

  test('seam: EACCES is reported, closing what it bound; EADDRNOTAVAIL on ::1 alone is ignored', async () => {
    const closed = [];
    const mk = (host) => ({ server: { close: () => closed.push(host) } });
    const eacces = relay(async () => ({ ok: true }), { listenFn: async (h, p, host) => (host === '::1' ? { error: 'EACCES' } : mk(host)) });
    expect(await eacces.ensure([{ key: 'k', port: 40000 }])).toEqual([{ key: 'k', port: 40000, ok: false, error: 'EACCES' }]);
    expect(closed).toEqual(['127.0.0.1']);
    const noV6 = relay(async () => ({ ok: true }), { listenFn: async (h, p, host) => (host === '::1' ? { error: 'EADDRNOTAVAIL' } : mk(host)) });
    expect(await noV6.ensure([{ key: 'k', port: 40001 }])).toEqual([{ key: 'k', port: 40001, ok: true }]);
    // IPv4 refusing for EADDRNOTAVAIL is NOT ignored (only the optional family is)
    const v4 = relay(async () => ({ ok: true }), { listenFn: async (h, p, host) => (host === '127.0.0.1' ? { error: 'EADDRNOTAVAIL' } : mk(host)) });
    expect((await v4.ensure([{ key: 'k', port: 40002 }]))[0].ok).toBe(false);
  });

  test('two keys on one port: the second is EADDRINUSE; invalid ports are EINVAL', async () => {
    const binds = [];
    const r = relay(async () => ({ ok: true }), { listenFn: async (h, p, host) => { binds.push([p, host]); return { server: { close() {} } }; } });
    const out = await r.ensure([{ key: 'a', port: 41000 }, { key: 'b', port: 41000 }, { key: 'c', port: 80 }, { key: 'd', port: 70000 }, { key: 'e', port: 'x' }, { key: 'f', port: 41000.5 }]);
    expect(out.map((o) => [o.key, o.ok, o.error])).toEqual([
      ['a', true, undefined], ['b', false, 'EADDRINUSE'], ['c', false, 'EINVAL'], ['d', false, 'EINVAL'], ['e', false, 'EINVAL'], ['f', false, 'EINVAL'],
    ]);
    expect(binds.length).toBe(2); // 127.0.0.1 + ::1 for 'a' only
  });

  test('ensure is idempotent; a dropped key stops listening; close frees everything', async () => {
    const r = relay(async () => ({ ok: true }));
    const p1 = await freePort();
    const p2 = await freePort();
    const t = [{ key: 'a', port: p1 }, { key: 'b', port: p2 }];
    expect(await r.ensure(t)).toEqual(t.map((x) => ({ ...x, ok: true })));
    expect(await r.ensure(t)).toEqual(t.map((x) => ({ ...x, ok: true })));
    expect(r.status().length).toBe(2);
    await r.ensure([{ key: 'a', port: p1 }]);
    expect(r.status()).toEqual([{ key: 'a', port: p1 }]);
    expect(await becomesFree('127.0.0.1', p2)).toBe(true);
    expect(await canConnect('127.0.0.1', p1)).toBe(true);
    r.close();
    expect(r.status()).toEqual([]);
    expect(await becomesFree('127.0.0.1', p1)).toBe(true);
  });

  test('the ceiling closes everything', async () => {
    const r = relay(async () => ({ ok: true }), { ceilingMs: 120 });
    const port = await freePort();
    await r.ensure([{ key: 'k', port }]);
    expect(await canConnect('127.0.0.1', port)).toBe(true);
    await sleep(400);
    expect(r.status()).toEqual([]);
    expect(await becomesFree('127.0.0.1', port)).toBe(true);
  });
});

// ---------------------------------------------------------------- pure cluster rules
const L = (email, days, extra = {}) => ({ label: email, email, organization: null, active: false, refreshExpiresAt: days === null ? null : NOW + days * DAY, daysLeft: days, ...extra });
const machine = (name, logins, relogins = [], extra = {}) => ({ name, reachable: true, supported: true, logins, relogins, ...extra });

test.describe('loginsOf', () => {
  test('active first with live numbers; the saved copy of the active account is dropped', () => {
    const out = loginsOf({
      active: { email: 'a@example.com', label: 'Work', organization: 'Org', refreshExpiresAt: NOW + 10 * DAY },
      saved: [
        { email: 'a@example.com', active: true, refreshExpiresAt: NOW + 1 * DAY },
        { email: 'b@example.com', refreshExpiresAt: NOW + 3 * DAY },
      ],
    }, NOW);
    expect(out.map((l) => [l.email, l.active, l.daysLeft])).toEqual([['a@example.com', true, 10], ['b@example.com', false, 3]]);
    expect(out[0]).toMatchObject({ label: 'Work', organization: 'Org' });
    expect(out[1].label).toBe('b@example.com');
  });
  test('broken and email-less entries are skipped; an unknown deadline gives daysLeft null; rounding to 0.1', () => {
    const out = loginsOf({
      active: { email: 'a@example.com', broken: true },
      saved: [{ email: 'b@example.com' }, { label: 'x' }, { email: 'c@example.com', broken: true }, { email: 'd@example.com', refreshExpiresAt: NOW + 1.26 * DAY }, null],
    }, NOW);
    expect(out.map((l) => [l.email, l.daysLeft])).toEqual([['b@example.com', null], ['d@example.com', 1.3]]);
    expect(out[0].refreshExpiresAt).toBeNull();
    expect(loginsOf(null, NOW)).toEqual([]);
  });
});

test.describe('planRenewal (edge 14)', () => {
  const plan = (machines, o = {}) => planRenewal(machines, { now: NOW, ...o });

  test('one email in two organizations on a machine: only its ACTIVE login is planned, the other is skipped in words (review S4)', () => {
    // A renewal is keyed by the email: two starts for it would reach ONE folder, and the second would find the first.
    const org = (o) => ({ organization: o });
    const withActive = plan([machine('m1', [L('x@example.com', 3, { ...org('P'), active: true }), L('x@example.com', 3, org('T'))])]);
    expect(withActive.planned.map((p) => p.email)).toEqual(['x@example.com']);
    expect(withActive.skipped).toHaveLength(1);
    expect(withActive.skipped[0].why).toMatch(/another organization.*active/);
    // none of them active (another account is): none is planned - the rule names the way out, it does not dead-end
    const noneActive = plan([machine('m1', [L('y@example.com', 3, { active: true }), L('x@example.com', 3, org('P')), L('x@example.com', 4, org('T'))])]);
    expect(noneActive.planned.map((p) => p.email)).toEqual(['y@example.com']);
    expect(noneActive.skipped.map((s) => s.email)).toEqual(['x@example.com', 'x@example.com']);
    // a same-case-insensitive email counts as the same email; a lone login is unaffected
    const mixed = plan([machine('m1', [L('X@Example.com', 3, { active: true }), L('x@example.com', 3)]), machine('m2', [L('x@example.com', 3)])]);
    expect(mixed.planned.map((p) => p.machine)).toEqual(['m1', 'm2']);
  });
  test('inside the window is planned, outside is skipped "not due yet"', () => {
    const r = plan([machine('m1', [L('a@example.com', 10), L('b@example.com', 40)])]);
    expect(r.planned.map((p) => p.email)).toEqual(['a@example.com']);
    expect(r.skipped).toEqual([expect.objectContaining({ email: 'b@example.com', why: 'not due yet' })]);
  });
  test('windowDays is honoured both ways', () => {
    const m = [machine('m1', [L('a@example.com', 10)])];
    expect(plan(m, { windowDays: 5 }).planned).toEqual([]);
    expect(plan(m, { windowDays: 15 }).planned.length).toBe(1);
  });
  test('an expired login is planned', () => {
    expect(plan([machine('m1', [L('a@example.com', -2)])]).planned.length).toBe(1);
  });
  test('an in-flight relogin is skipped, a finished-failed one is not', () => {
    for (const phase of ['starting', 'waiting', 'delivered', 'verifying']) {
      const r = plan([machine('m1', [L('A@example.com', 3)], [{ email: 'a@example.com', phase }])]);
      expect(r.planned).toEqual([]);
      expect(r.skipped[0].why).toBe('already being renewed');
    }
    expect(plan([machine('m1', [L('a@example.com', 3)], [{ email: 'a@example.com', phase: 'failed' }])]).planned.length).toBe(1);
  });
  test('renewed within recentDays is skipped, longer ago is planned, recentDays honoured', () => {
    const m = (ago) => [machine('m1', [L('a@example.com', 3)], [{ email: 'a@example.com', phase: 'installed', finishedAt: NOW - ago }])];
    expect(plan(m(1 * DAY)).planned).toEqual([]);
    expect(plan(m(1 * DAY)).skipped[0].why).toBe('renewed recently');
    expect(plan(m(5 * DAY)).planned.length).toBe(1);
    expect(plan(m(1 * DAY), { recentDays: 0.5 }).planned.length).toBe(1);
    expect(plan(m(5 * DAY), { recentDays: 10 }).planned).toEqual([]);
  });
  test('an unknown deadline is `unknown`, never planned', () => {
    const r = plan([machine('m1', [L('a@example.com', null)])]);
    expect(r.planned).toEqual([]);
    expect(r.unknown.map((u) => u.email)).toEqual(['a@example.com']);
  });
  test('an unreachable or unsupported machine contributes nothing', () => {
    const r = plan([
      machine('m1', [L('a@example.com', 1)], [], { reachable: false }),
      machine('m2', [L('b@example.com', 1)], [], { supported: false }),
      machine('m3', [L('c@example.com', 1)]),
    ]);
    expect(r.planned.map((p) => p.machine)).toEqual(['m3']);
    expect(r.skipped).toEqual([]);
    expect(r.unknown).toEqual([]);
  });
  test('the same email on two machines is judged per machine', () => {
    const r = plan([machine('m1', [L('a@example.com', 3)], [{ email: 'a@example.com', phase: 'waiting' }]), machine('m2', [L('a@example.com', 3)])]);
    expect(r.planned.map((p) => p.machine)).toEqual(['m2']);
  });
});

test.describe('dayKey and alertDecision', () => {
  test('dayKey is the local calendar day', () => {
    expect(dayKey(new Date(2026, 0, 5, 23, 59).getTime())).toBe('2026-01-05');
    expect(dayKey(new Date(2026, 11, 31, 0, 1).getTime())).toBe('2026-12-31');
  });
  const dec = (machines, o = {}) => alertDecision({ machines, now: NOW, ...o });
  test('nothing due: no send, no message', () => {
    const d = dec([machine('m1', [L('a@example.com', 20)])]);
    expect(d).toMatchObject({ send: false, due: [], message: null });
  });
  test('due: send with a message naming machine and label and containing Renew', () => {
    const d = dec([machine('m1', [L('a@example.com', 2, { label: 'Work' })])]);
    expect(d.send).toBe(true);
    expect(d.message.message).toContain('m1');
    expect(d.message.message).toContain('Work');
    expect(d.message.message).toContain('Renew');
    expect(d.message.title).toBeTruthy();
  });
  test('alertDays is honoured', () => {
    const ms = [machine('m1', [L('a@example.com', 8)])];
    expect(dec(ms).send).toBe(false);
    expect(dec(ms, { alertDays: 10 }).send).toBe(true);
  });
  test('an already-expired login counts and says so', () => {
    const d = dec([machine('m1', [L('a@example.com', -1)])]);
    expect(d.send).toBe(true);
    expect(d.message.message).toContain('expired');
  });
  test('an in-flight login and an unreachable machine are excluded', () => {
    expect(dec([machine('m1', [L('a@example.com', 1)], [{ email: 'a@example.com', phase: 'waiting' }])]).send).toBe(false);
    expect(dec([machine('m1', [L('a@example.com', 1)], [], { reachable: false })]).send).toBe(false);
    expect(dec([machine('m1', [L('a@example.com', null)])]).send).toBe(false);
  });
  test('ONE per calendar day; the next day sends again', () => {
    const ms = [machine('m1', [L('a@example.com', 1)])];
    expect(dec(ms, { lastAlertDay: dayKey(NOW) }).send).toBe(false);
    expect(dec(ms, { lastAlertDay: dayKey(NOW - DAY) }).send).toBe(true);
    expect(alertDecision({ machines: ms, now: NOW + DAY, lastAlertDay: dayKey(NOW) }).send).toBe(true);
    expect(dec(ms).day).toBe(dayKey(NOW));
  });
  test('publicUrl gives click = base + /claude-logins, trailing slashes trimmed; none without', () => {
    const ms = [machine('m1', [L('a@example.com', 1)])];
    expect(dec(ms, { publicUrl: 'https://wt.example.com///' }).message.click).toBe('https://wt.example.com/claude-logins');
    expect(dec(ms, { publicUrl: 'https://wt.example.com' }).message.click).toBe('https://wt.example.com/claude-logins');
    expect(dec(ms).message.click).toBeUndefined();
  });
  test('sorted most urgent first; more than 8 -> "and N more"', () => {
    const logins = Array.from({ length: 10 }, (_, i) => L(`u${i}@example.com`, 4 - i * 0.3, { label: `L${i}` }));
    const d = dec([machine('m1', logins.slice().reverse())]);
    expect(d.due.map((x) => x.label)).toEqual(logins.slice().reverse().map((l) => l.label).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1))));
    expect(d.due[0].label).toBe('L9');
    expect(d.message.message).toContain('and 2 more');
    expect(d.message.message).not.toContain('L0');
    const few = dec([machine('m1', logins.slice(0, 3))]);
    expect(few.message.message).not.toContain('more');
    expect(few.message.message.indexOf('L2')).toBeLessThan(few.message.message.indexOf('L0'));
  });
});

// ---------------------------------------------------------------- orchestrator
const view = (logins = [], relogins = [], support = { ok: true }) => ({ support, logins, relogins });
const ok = (json) => ({ ok: true, status: 200, json });

function rig({ peers = ['m2', 'm3'], peerViews = {}, callPeer, localView, relay, options } = {}) {
  const calls = [];
  const starts = [];
  const cancels = [];
  const peerList = peers.map((n) => ({ name: n, url: `https://${n}.example.com` }));
  const defaultCallPeer = async (peer, method, path, body) => {
    calls.push({ peer: peer.name, method, path, body });
    if (method === 'GET') {
      const v = peerViews[peer.name];
      if (v instanceof Error) throw v;
      if (v && v.__status) return { ok: v.__status < 300, status: v.__status, json: {} };
      return ok(v || view());
    }
    return ok({ state: { phase: 'starting', machine: peer.name, email: body && body.email } });
  };
  const local = {
    view: async () => localView || view(),
    start: async (email, o) => { starts.push([email, o]); return { state: { phase: 'starting', email } }; },
    deliver: async () => ({}),
    cancel: async (email, target) => { cancels.push(target ? [email, target] : email); return { phase: 'cancelled', email }; },
  };
  const orch = createOrchestrator({
    self: { name: 'm1' }, local, peers: () => peerList, callPeer: callPeer || defaultCallPeer,
    relay: relay || { ensure: async () => [], status: () => [] }, now: () => NOW, reads: createPeerReads(), log: () => {}, options,
  });
  return { orch, calls, starts, cancels };
}

test.describe('createOrchestrator', () => {
  test('overview lists local + every peer', async () => {
    const { orch } = rig({ localView: view([L('a@example.com', 4)]), peerViews: { m2: view([L('b@example.com', 6)]), m3: view([L('c@example.com', 7)]) } });
    const o = await orch.overview();
    expect(o.machines.map((m) => [m.name, m.reachable, m.logins.length])).toEqual([['m1', true, 1], ['m2', true, 1], ['m3', true, 1]]);
    expect(o.self).toBe('m1');
  });

  test('edge 4: a rejecting peer is reachable:false, never blocks the others; a repeat answers from its record at once', async () => {
    let hang = false;
    const callPeer = async (peer, method) => {
      if (method !== 'GET') return ok({});
      if (peer.name === 'm2') { if (hang) return new Promise(() => {}); throw new Error('ECONNREFUSED'); }
      return ok(view([L('c@example.com', 7)]));
    };
    const { orch } = rig({ callPeer });
    const t0 = Date.now();
    const o = await orch.overview();
    expect(Date.now() - t0).toBeLessThan(1000);
    const byName = Object.fromEntries(o.machines.map((m) => [m.name, m]));
    expect(byName.m2).toMatchObject({ reachable: false, reason: 'ECONNREFUSED' });
    expect(byName.m3.logins.length).toBe(1);
    expect(byName.m1.reachable).toBe(true);
    hang = true; // its next read never returns
    const t1 = Date.now();
    const o2 = await orch.overview();
    expect(Date.now() - t1).toBeLessThan(1000);
    expect(o2.machines.find((m) => m.name === 'm2').reachable).toBe(false);
    expect(o2.machines.find((m) => m.name === 'm3').logins.length).toBe(1);
  });

  test('edge 4: peers are read in parallel (a slow peer does not queue the others)', async () => {
    const callPeer = async (peer, method) => { if (method === 'GET') await sleep(300); return ok(view()); };
    const { orch } = rig({ peers: ['m2', 'm3', 'm4'], callPeer });
    const t0 = Date.now();
    const ms = await orch.machines();
    expect(ms.length).toBe(4);
    expect(Date.now() - t0).toBeLessThan(700);
  });

  test('404 -> supported:false "update this machine"; 401 -> unreachable with a reason; 500 -> unreachable', async () => {
    const { orch } = rig({ peers: ['m2', 'm3', 'm4'], peerViews: { m2: { __status: 404 }, m3: { __status: 401 }, m4: { __status: 500 } } });
    const ms = Object.fromEntries((await orch.machines()).map((m) => [m.name, m]));
    expect(ms.m2).toMatchObject({ reachable: true, supported: false, reason: 'update this machine' });
    expect(ms.m3).toMatchObject({ reachable: false, needsAuth: true });
    expect(ms.m3.reason).toBeTruthy();
    expect(ms.m4).toMatchObject({ reachable: false, reason: 'answered 500' });
  });

  test('renew starts each planned login: local direct, peers over the route; allSettled; only; force', async () => {
    const r = rig({
      localView: view([L('a@example.com', 3)]),
      peerViews: { m2: view([L('b@example.com', 3), L('x@example.com', 60)]), m3: view([L('c@example.com', 3)]) },
    });
    const out = await r.orch.renew();
    expect(r.starts).toEqual([['a@example.com', { restart: false }]]);
    const posts = r.calls.filter((c) => c.method === 'POST');
    expect(posts).toEqual([
      { peer: 'm2', method: 'POST', path: '/api/claude-account/relogin/start', body: { email: 'b@example.com', restart: false } },
      { peer: 'm3', method: 'POST', path: '/api/claude-account/relogin/start', body: { email: 'c@example.com', restart: false } },
    ]);
    expect(out.started.every((s) => s.ok)).toBe(true);
    expect(out.skipped.map((s) => s.email)).toEqual(['x@example.com']);

    const only = rig({ localView: view([L('a@example.com', 3)]), peerViews: { m2: view([L('b@example.com', 3)]), m3: view([L('c@example.com', 3)]) } });
    const o2 = await only.orch.renew({ only: [{ machine: 'm3' }] });
    expect(o2.started.map((s) => s.machine)).toEqual(['m3']);
    expect(only.starts).toEqual([]);
    const o3 = await only.orch.renew({ only: [{ email: 'B@example.com' }] });
    expect(o3.started.map((s) => s.email)).toEqual(['b@example.com']);

    const f = rig({ localView: view([L('a@example.com', 100, {})], [{ email: 'a@example.com', phase: 'installed', finishedAt: NOW - 1000 }]) });
    expect((await f.orch.renew()).started).toEqual([]);
    expect((await f.orch.renew({ force: true })).started.map((s) => s.email)).toEqual(['a@example.com']);
  });

  test('one failing start does not stop the rest and is reported ok:false with its error', async () => {
    const callPeer = async (peer, method) => {
      if (method === 'GET') return ok(view([L(`${peer.name}@example.com`, 2)]));
      if (peer.name === 'm2') return { ok: false, status: 500, json: { error: 'claude is missing' } };
      if (peer.name === 'm3') throw new Error('socket hang up');
      return ok({ state: {} });
    };
    const r = rig({ peers: ['m2', 'm3', 'm4'], callPeer, localView: view([L('m1@example.com', 2)]) });
    const out = await r.orch.renew();
    const by = Object.fromEntries(out.started.map((s) => [s.machine, s]));
    expect(by.m2).toMatchObject({ ok: false, error: 'claude is missing' });
    expect(by.m3).toMatchObject({ ok: false, error: 'socket hang up' });
    expect(by.m4.ok).toBe(true);
    expect(by.m1.ok).toBe(true);
  });

  test('syncRelay binds a target per PEER waiting login with a port and none for the local machine', async () => {
    const targets = [];
    const relay = { ensure: async (t) => { targets.push(...t); return t.map((x) => ({ ...x, ok: true })); }, status: () => [] };
    const r = rig({
      relay,
      localView: view([], [{ email: 'a@example.com', phase: 'waiting', port: 50001 }]),
      peerViews: {
        m2: view([], [{ email: 'B@example.com', phase: 'waiting', port: 50002 }, { email: 'n@example.com', phase: 'starting', port: 50003 }, { email: 'p@example.com', phase: 'waiting' }]),
        m3: view([], [{ email: 'c@example.com', phase: 'delivered', port: 50004 }]),
      },
    });
    await r.orch.overview();
    expect(targets).toEqual([{ key: 'm2|b@example.com', port: 50002 }]);
  });

  test('edge 3: a relay bind failure restarts ONLY that peer\'s login, capped by attempt, then relayFailed', async () => {
    const BAD = 51000;
    const mkRelay = () => createRelay({
      onCallback: async () => ({ ok: true }),
      listenFn: async (h, port) => (port === BAD ? { error: 'EACCES' } : { server: { close() {} } }),
    });
    const relay = mkRelay();
    const attempt = { v: 1 };
    const r = rig({
      relay,
      peerViews: {
        m2: view([], [{ email: 'b@example.com', phase: 'waiting', port: BAD, attempt: 1 }]),
        m3: view([], [{ email: 'c@example.com', phase: 'waiting', port: 51001, attempt: 1 }]),
      },
    });
    let o = await r.orch.overview();
    let posts = r.calls.filter((c) => c.method === 'POST');
    expect(posts).toEqual([{ peer: 'm2', method: 'POST', path: '/api/claude-account/relogin/start', body: { email: 'b@example.com', restart: true } }]);
    expect(o.relayFailed).toEqual({});
    expect(o.relay.map((x) => x.key)).toEqual(['m3|c@example.com']);
    relay.close();

    // at the cap: no restart, reported
    const capped = rig({
      relay: mkRelay(),
      peerViews: { m2: view([], [{ email: 'b@example.com', phase: 'waiting', port: BAD, attempt: MAX_RELAY_RESTARTS }]) },
      peers: ['m2'],
    });
    o = await capped.orch.overview();
    posts = capped.calls.filter((c) => c.method === 'POST');
    expect(posts).toEqual([]);
    expect(o.relayFailed['m2|b@example.com']).toContain('EACCES');
    void attempt;
  });

  test('a relayFailed entry is cleared when the login ends', async () => {
    const BAD = 52000;
    const relay = createRelay({ onCallback: async () => ({ ok: true }), listenFn: async (h, port) => (port === BAD ? { error: 'EADDRINUSE' } : { server: { close() {} } }) });
    let phase = 'waiting';
    const callPeer = async (peer, method) => (method === 'GET' ? ok(view([], [{ email: 'b@example.com', phase, port: BAD, attempt: MAX_RELAY_RESTARTS }])) : ok({}));
    const r = rig({ relay, callPeer, peers: ['m2'] });
    expect(Object.keys((await r.orch.overview()).relayFailed)).toEqual(['m2|b@example.com']);
    phase = 'installed';
    expect((await r.orch.overview()).relayFailed).toEqual({});
    relay.close();
  });

  test('edge 11: onCallback POSTs deliver to the named peer with {email, code, state} only', async () => {
    const r = rig();
    const out = await r.orch.onCallback('m3|b@example.com', { code: CODE, state: STATE });
    expect(out).toEqual({ ok: true });
    expect(r.calls).toEqual([{ peer: 'm3', method: 'POST', path: '/api/claude-account/relogin/deliver', body: { email: 'b@example.com', code: CODE, state: STATE } }]);
    expect(Object.keys(r.calls[0].body).sort()).toEqual(['code', 'email', 'state']);
  });

  test('edge 11: unknown machine -> ok:false; unreachable peer -> ok:false with error, never throws; peer error passed through', async () => {
    const r = rig();
    expect(await r.orch.onCallback('nope|b@example.com', { code: CODE, state: STATE })).toMatchObject({ ok: false });
    expect(r.calls).toEqual([]);
    const down = rig({ callPeer: async () => { throw new Error('ECONNRESET'); } });
    expect(await down.orch.onCallback('m2|b@example.com', { code: CODE, state: STATE })).toEqual({ ok: false, error: 'ECONNRESET' });
    const bad = rig({ callPeer: async () => ({ ok: false, status: 409, json: { error: 'not waiting' } }) });
    expect(await bad.orch.onCallback('m2|b@example.com', { code: CODE, state: STATE })).toEqual({ ok: false, error: 'not waiting' });
  });

  test('dailyCheck sends once, persists the day, never twice a day, and is silent when nothing is due', async () => {
    let last = null;
    const notes = [];
    const io = (extra = {}) => ({ getLastDay: () => last, setLastDay: (d) => { last = d; }, notify: async (m) => { notes.push(m); }, publicUrl: 'https://wt.example.com/', ...extra });
    const due = rig({ localView: view([L('a@example.com', 2)]) });
    const a = await due.orch.dailyCheck(io());
    expect(a).toMatchObject({ sent: true, due: 1 });
    expect(notes.length).toBe(1);
    expect(notes[0].click).toBe('https://wt.example.com/claude-logins');
    expect(last).toBe(dayKey(NOW));
    expect(await due.orch.dailyCheck(io())).toEqual({ sent: false, due: 1 });
    expect(notes.length).toBe(1);
    const none = rig({ localView: view([L('a@example.com', 20)]) });
    last = null;
    expect(await none.orch.dailyCheck(io())).toEqual({ sent: false, due: 0 });
    expect(notes.length).toBe(1);
    expect(last).toBeNull();
  });

  test('a notify that fails does not persist the day (it is retried)', async () => {
    let last = null;
    const r = rig({ localView: view([L('a@example.com', 2)]) });
    await expect(r.orch.dailyCheck({ getLastDay: () => last, setLastDay: (d) => { last = d; }, notify: async () => { throw new Error('ntfy down'); } })).rejects.toThrow('ntfy down');
    expect(last).toBeNull();
  });

  test('cancel: local through local.cancel, a peer over its route, an unknown machine rejects', async () => {
    const r = rig();
    expect(await r.orch.cancel({ machine: 'm1', email: 'a@example.com' })).toEqual({ phase: 'cancelled', email: 'a@example.com' });
    expect(r.cancels).toEqual(['a@example.com']);
    expect(r.calls).toEqual([]);
    const out = await r.orch.cancel({ machine: 'm2', email: 'b@example.com' });
    expect(out).toMatchObject({ state: expect.anything() });
    expect(r.calls).toEqual([{ peer: 'm2', method: 'POST', path: '/api/claude-account/relogin/cancel', body: { email: 'b@example.com' } }]);
    const unknown = await r.orch.cancel({ machine: 'nope', email: 'b@example.com' }).catch((e) => e);
    expect(unknown).toBeInstanceOf(NoSuchMachine);
    expect(unknown.message).toBe('no such machine');
    const fail = rig({ callPeer: async () => ({ ok: false, status: 500, json: { error: 'boom' } }) });
    await expect(fail.orch.cancel({ machine: 'm2', email: 'b@example.com' })).rejects.toThrow('boom');
  });
});

// ---------------------------------------------------------------- #817: the Duet bridge as a second target
// A login is (machine, target, email): the bridge holds the SAME email as the host, so a rule keyed by
// (machine, email) would merge the two rows, restart the wrong login and relay to the wrong folder.
test.describe('#817: the bridge target in the cluster rules', () => {
  const EMAIL = 'a@example.com';
  const B = (days, extra = {}) => L(EMAIL, days, { target: 'bridge', active: true, ...extra });
  const bridgeView = (relogins = [], bridgeRelogins = []) => ({ support: { ok: true }, logins: [L(EMAIL, 3, { active: true })], relogins, bridgeLogins: [L(EMAIL, 3, { active: true })], bridgeRelogins });

  test('planRenewal keeps both rows for one email, and judges in-flight and renewed per target', () => {
    const both = planRenewal([machine('m1', [L(EMAIL, 3, { active: true }), B(3)])], { now: NOW });
    expect(both.planned.map((p) => p.target || 'host')).toEqual(['host', 'bridge']);
    expect(both.skipped).toEqual([]);
    expect(both.planned[0]).not.toHaveProperty('target'); // the host row is as it always was
    const busyBridge = planRenewal([machine('m1', [L(EMAIL, 3, { active: true }), B(3)], [{ email: EMAIL, phase: 'waiting', target: 'bridge' }])], { now: NOW });
    expect(busyBridge.planned.map((p) => p.target || 'host')).toEqual(['host']);
    const busyHost = planRenewal([machine('m1', [L(EMAIL, 3, { active: true }), B(3)], [{ email: EMAIL, phase: 'installed', finishedAt: NOW - 1000 }])], { now: NOW });
    expect(busyHost.planned.map((p) => p.target || 'host')).toEqual(['bridge']);
    // a second organization on the host does not make the bridge login "another organization"
    const orgs = planRenewal([machine('m1', [L(EMAIL, 3, { organization: 'P' }), L(EMAIL, 3, { organization: 'T' }), B(3)])], { now: NOW });
    expect(orgs.planned.map((p) => p.target || 'host')).toEqual(['bridge']);
    // and the bridge does not make a SAVED host login of its email look like a second organization
    const saved = planRenewal([machine('m1', [L(EMAIL, 3), B(3)])], { now: NOW });
    expect(saved.planned.map((p) => p.target || 'host')).toEqual(['host', 'bridge']);
  });

  test('the alert names the bridge, and a host renewal in flight does not silence it', () => {
    const d = alertDecision({ machines: [machine('m1', [L(EMAIL, 2, { active: true }), B(2)], [{ email: EMAIL, phase: 'waiting' }])], now: NOW });
    expect(d.due.map((x) => x.target || 'host')).toEqual(['bridge']);
    expect(d.message.message).toContain('Duet bridge');
  });

  test('a peer\'s bridge lists become bridge rows; a peer without them is as before; a host row cannot claim the target', async () => {
    const { orch } = rig({
      peers: ['m2', 'm3'],
      localView: bridgeView(),
      peerViews: { m2: bridgeView([], [{ email: EMAIL, phase: 'waiting', port: 50009 }]), m3: view([L(EMAIL, 3, { target: 'bridge' })]) },
    });
    const ms = Object.fromEntries((await orch.machines()).map((m) => [m.name, m]));
    expect(ms.m1.logins.map((l) => l.target || 'host')).toEqual(['host', 'bridge']);
    expect(ms.m2.logins.map((l) => l.target || 'host')).toEqual(['host', 'bridge']);
    expect(ms.m2.relogins.map((r) => r.target)).toEqual(['bridge']);
    expect(ms.m3.logins.map((l) => l.target || 'host')).toEqual(['host']);
  });

  test('renew sends target only for the bridge row, and `only` without a target means the host', async () => {
    const r = rig({ peers: ['m2'], localView: bridgeView(), peerViews: { m2: bridgeView() } });
    await r.orch.renew();
    expect(r.starts).toEqual([[EMAIL, { restart: false }], [EMAIL, { restart: false, target: 'bridge' }]]);
    expect(r.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ email: EMAIL, restart: false }, { email: EMAIL, restart: false, target: 'bridge' }]);
    const host = rig({ peers: [], localView: bridgeView() });
    await host.orch.renew({ only: [{ machine: 'm1', email: EMAIL }] });
    expect(host.starts).toEqual([[EMAIL, { restart: false }]]);
    const bridge = rig({ peers: [], localView: bridgeView() });
    await bridge.orch.renew({ only: [{ machine: 'm1', email: EMAIL, target: 'bridge' }] });
    expect(bridge.starts).toEqual([[EMAIL, { restart: false, target: 'bridge' }]]);
    const all = rig({ peers: [], localView: bridgeView() });
    await all.orch.renew({ only: [{ machine: 'm1' }] });
    expect(all.starts).toHaveLength(2);
  });

  test('a peer that reports no bridge lists is never asked to start or cancel a bridge login (it would act on its host\'s)', async () => {
    const r = rig({ peers: ['m2'], peerViews: { m2: view([L(EMAIL, 3)]) } });
    await expect(r.orch.cancel({ machine: 'm2', email: EMAIL, target: 'bridge' })).rejects.toThrow(/update this machine/);
    expect(r.calls.filter((c) => c.method === 'POST')).toEqual([]);
    // rolled back between the read and the start
    let reads = 0;
    const calls = [];
    const rolled = rig({ peers: ['m2'], callPeer: async (peer, method, path, body) => {
      if (method !== 'GET') { calls.push(body); return ok({}); }
      return ok(reads++ === 0 ? bridgeView() : view([L(EMAIL, 3, { active: true })]));
    } });
    const out = await rolled.orch.renew({ only: [{ machine: 'm2', email: EMAIL, target: 'bridge' }] });
    expect(out.started).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(/update this machine/) })]);
    expect(calls).toEqual([]);
  });

  test('cancel carries the target, local and peer', async () => {
    const r = rig({ peers: ['m2'], peerViews: { m2: bridgeView() } });
    await r.orch.cancel({ machine: 'm1', email: EMAIL, target: 'bridge' });
    await r.orch.cancel({ machine: 'm1', email: EMAIL });
    expect(r.cancels).toEqual([[EMAIL, 'bridge'], EMAIL]);
    await r.orch.cancel({ machine: 'm2', email: EMAIL, target: 'bridge' });
    expect(r.calls.at(-1).body).toEqual({ email: EMAIL, target: 'bridge' });
    await r.orch.cancel({ machine: 'm2', email: EMAIL, target: 'host' });
    expect(r.calls.at(-1).body).toEqual({ email: EMAIL });
  });

  test('the relay keys the two logins apart, restarts the bridge one, and a bridge callback delivers to the bridge', async () => {
    const BAD = 53000;
    const relay = createRelay({ onCallback: async () => ({ ok: true }), listenFn: async (h, port) => (port === BAD ? { error: 'EACCES' } : { server: { close() {} } }) });
    const r = rig({ relay, peers: ['m2'], peerViews: { m2: bridgeView([{ email: EMAIL, phase: 'waiting', port: 53001 }], [{ email: EMAIL, phase: 'waiting', port: BAD, attempt: 1 }]) } });
    const o = await r.orch.overview();
    expect(o.relay.map((x) => x.key)).toEqual([`m2|${EMAIL}`]);
    expect(r.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ email: EMAIL, restart: true, target: 'bridge' }]);
    relay.close();

    const capped = rig({
      relay: createRelay({ onCallback: async () => ({ ok: true }), listenFn: async () => ({ error: 'EACCES' }) }),
      peers: ['m2'], peerViews: { m2: bridgeView([], [{ email: EMAIL, phase: 'waiting', port: BAD, attempt: MAX_RELAY_RESTARTS }]) },
    });
    expect(Object.keys((await capped.orch.overview()).relayFailed)).toEqual([`m2|bridge|${EMAIL}`]);

    const cb = rig({ peers: ['m2'] });
    await cb.orch.onCallback(`m2|bridge|${EMAIL}`, { code: CODE, state: STATE });
    await cb.orch.onCallback(`m2|${EMAIL}`, { code: CODE, state: STATE });
    expect(cb.calls.map((c) => c.body)).toEqual([{ email: EMAIL, code: CODE, state: STATE, target: 'bridge' }, { email: EMAIL, code: CODE, state: STATE }]);
  });
});
