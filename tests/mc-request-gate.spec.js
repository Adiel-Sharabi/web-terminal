// @ts-check
// #771 - ONE request gate over REQUEST_CLASSES (lib/mc-start-request.js requestRefusal): "the credential that asked
// never approves" and "a request expires" are written once and applied to start (#739), message (#756) and close
// (#771) alike. This file pins the gate itself (pure), proves it in source (one call site, no copy), and walks EVERY
// class end to end (a class added to REQUEST_CLASSES without a filing fixture here fails the walk).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const R = require('../lib/mc-start-request');
const { sleep, until } = require('./supervisor-rig');
const { bootRig } = require('./mc-request-rig');
const { startFakeAdo } = require('./mc-ado-fake');

const NOW = 1_000_000_000_000;
const ME = R.askerKey('bearer:owner');
const THEM = R.askerKey('scoped:duet-bridge');
const ROOT = path.join(__dirname, '..');

test.describe('#771 what is a request class', () => {
  test('`close` (the supervisor\'s own R5 card) is not a request; `close-request` is', () => {
    expect(R.isRequest({ cls: 'close' })).toBe(false);
    expect(R.isRequest({ cls: 'close-request' })).toBe(true);
    expect(R.isRequest({ cls: 'start' })).toBe(true);
    expect(R.isRequest({ cls: 'message' })).toBe(true);
    // An R5 close card has no asker; the owner's Approve must work on it however old it is.
    const r5 = { id: 'c1', cls: 'close', sessionId: 'x', at: NOW - 10 * R.TTL_MS };
    expect(R.expired(r5, NOW)).toBe(false);
    expect(R.requestRefusal({ card: r5, me: ME, now: NOW, decision: 'approve' })).toBeNull();
    expect(Object.keys(R.REQUEST_CLASSES)).not.toContain('close');
  });

  test('every class carries what the gate and the card words need', () => {
    for (const [cls, c] of Object.entries(R.REQUEST_CLASSES)) {
      expect(c.noun, cls).toMatch(/requests$/);
      expect(Number.isInteger(c.pending) && c.pending > 0, cls).toBe(true);
      expect(Number.isInteger(c.perHour) && c.perHour >= c.pending, cls).toBe(true);
      expect(['started', 'delivered', 'closed', 'applied', 'restarted'], cls).toContain(c.key);
      expect(c.word, cls).toMatch(/^[A-Za-z][A-Za-z ]*$/);
      expect(c.nothing, cls).toMatch(/^nothing was /);
      expect(c.unless, cls).toMatch(/^Nothing .* unless you approve\.$/);
      expect(c.decisions, cls).toContain('approve');
      expect(c.decisions, cls).toContain('dismiss');
      expect(c.decisions, cls).toContain('later');
    }
    expect(R.REQUEST_CLASSES['close-request']).toMatchObject({ pending: 5, perHour: 20, key: 'closed', word: 'close' });
    expect(R.REQUEST_CLASSES['ado-change']).toMatchObject({ pending: 5, perHour: 20, key: 'applied', word: 'Azure DevOps change' });
  });
});

test.describe('#771 requestRefusal: the one gate (pure)', () => {
  const card = (cls, extra = {}) => ({ id: 'abcd1234', cls, sessionId: 's', at: NOW, askedBy: THEM, ...extra });
  const WORDS = { start: ['started', 'start', 'nothing was started'], message: ['delivered', 'message', 'nothing was sent'], 'close-request': ['closed', 'close', 'nothing was closed'], 'ado-change': ['applied', 'Azure DevOps change', 'nothing was changed in Azure DevOps'] };

  test('the owner (another key) passes, for approve and for send; other decisions are not the gate\'s', () => {
    for (const cls of Object.keys(R.REQUEST_CLASSES)) {
      expect(R.requestRefusal({ card: card(cls), me: ME, now: NOW, decision: 'approve' }), cls).toBeNull();
      expect(R.requestRefusal({ card: card(cls), me: ME, now: NOW, decision: 'send' }), cls).toBeNull();
      for (const d of ['later', 'dismiss', 'tell', 'nonsense']) expect(R.requestRefusal({ card: card(cls), me: THEM, now: NOW + 10 * R.TTL_MS, decision: d }), `${cls} ${d}`).toBeNull();
    }
  });

  test('the asker never approves: 403 `asker`, the class\'s own key false, the words byte-for-byte as before', () => {
    for (const [cls, [key, word, nothing]] of Object.entries(WORDS)) {
      const r = R.requestRefusal({ card: card(cls), me: THEM, now: NOW, decision: 'approve' });
      expect(r, cls).toEqual({ status: 403, json: { [key]: false, refused: 'asker', reason: `The caller that asked for this ${word} cannot approve it. Approve it in the app.` } });
      expect(nothing).toBeTruthy();
    }
    // The strings the start and message specs have always asserted.
    expect(R.requestRefusal({ card: card('start'), me: THEM, now: NOW, decision: 'approve' }).json.reason).toBe('The caller that asked for this start cannot approve it. Approve it in the app.');
    expect(R.requestRefusal({ card: card('message'), me: THEM, now: NOW, decision: 'send' }).json.reason).toBe('The caller that asked for this message cannot approve it. Approve it in the app.');
  });

  test('an unknown asker on either side is no proof of the owner: 403 for every class', () => {
    for (const cls of Object.keys(R.REQUEST_CLASSES)) {
      for (const [askedBy, me] of [[null, ME], [THEM, null], [null, null], [undefined, ME], [THEM, undefined], ['', ME]]) {
        const r = R.requestRefusal({ card: card(cls, { askedBy }), me, now: NOW, decision: 'approve' });
        expect(r, `${cls} ${askedBy}/${me}`).toMatchObject({ status: 403 });
        expect(r.json.refused).toBe('asker');
      }
    }
  });

  test('a request past its time: 409 `expired`, retired, "<nothing>. Ask again."; expiry is checked before the asker', () => {
    for (const [cls, [key, word, nothing]] of Object.entries(WORDS)) {
      const late = NOW + R.TTL_MS;
      const r = R.requestRefusal({ card: card(cls), me: ME, now: late, decision: 'approve' });
      expect(r, cls).toEqual({ status: 409, json: { [key]: false, refused: 'expired', reason: `This ${word} request expired, so ${nothing}. Ask again.`, retired: true }, retire: 'expired' });
      // The asker's own late Approve reads expired too (not asker): the order is expired first, as before.
      expect(R.requestRefusal({ card: card(cls), me: THEM, now: late, decision: 'approve' })).toMatchObject({ status: 409, retire: 'expired' });
      // One tick before the end still passes.
      expect(R.requestRefusal({ card: card(cls), me: ME, now: late - 1, decision: 'approve' }), cls).toBeNull();
    }
  });

  test('a card of a class that is not a request is never gated', () => {
    for (const cls of ['close', 'spawn', 'wake', 'coach', 'answer', 'lead', 'owner']) {
      expect(R.requestRefusal({ card: { id: 'x', cls, at: 0 }, me: null, now: NOW, decision: 'approve' }), cls).toBeNull();
    }
    expect(R.requestRefusal({ card: null, me: ME, now: NOW, decision: 'approve' })).toBeNull();
  });
});

test.describe('#771 decisionRefusal: what each class takes', () => {
  test('start and close-request take approve, later, dismiss only; message also takes send, never tell', () => {
    const k = (cls) => ({ cls });
    expect(R.decisionRefusal(k('start'), 'send')).toEqual({ status: 400, json: { error: 'a start request is approved, put off or dismissed', reason: 'A start request can only be approved, put off or dismissed.' } });
    expect(R.decisionRefusal(k('start'), 'tell')).toMatchObject({ status: 400 });
    expect(R.decisionRefusal(k('message'), 'tell')).toEqual({ status: 400, json: { error: 'a message request is approved, edited, put off or dismissed', reason: 'A message request can be approved, sent in your own words, put off or dismissed.' } });
    expect(R.decisionRefusal(k('message'), 'send')).toBeNull();
    for (const d of ['send', 'tell']) {
      const r = R.decisionRefusal(k('close-request'), d);
      expect(r, d).toMatchObject({ status: 400 });
      expect(r.json.reason).toMatch(/close request/i);
      // #777: `send` would type the change into a session and `tell` the asker's words into the dispatcher: an Azure DevOps change takes neither.
      const a = R.decisionRefusal(k('ado-change'), d);
      expect(a, d).toMatchObject({ status: 400 });
      expect(a.json.reason).toMatch(/Azure DevOps request/);
    }
    for (const cls of Object.keys(R.REQUEST_CLASSES)) for (const d of ['approve', 'later', 'dismiss']) expect(R.decisionRefusal(k(cls), d), `${cls} ${d}`).toBeNull();
    // Not a request: not the table's call.
    expect(R.decisionRefusal({ cls: 'close' }, 'send')).toBeNull();
    expect(R.decisionRefusal({ cls: 'wake' }, 'tell')).toBeNull();
  });
});

test.describe('#771 the shared parts of a request: `from`, and who asked', () => {
  const ID = '11111111-2222-3333-4444-555555555555';
  test('`from` is the asking session; a scoped credential may leave it out, a full one may not', () => {
    expect(R.parseFrom({ from: ID.toUpperCase() }, false)).toEqual({ from: ID });
    expect(R.parseFrom({}, false)).toEqual({ error: 'from is required: the id of the session that asks' });
    expect(R.parseFrom({ from: 'abc' }, false).error).toMatch(/^from is required/);
    expect(R.parseFrom({}, true)).toEqual({ from: null });
    for (const bad of [null, 'abc', 5, '', ID.slice(0, 8)]) expect(R.parseFrom({ from: bad }, true).error, String(bad)).toMatch(/^from must be/);
  });

  test('the card `why` names the asking session and the credential, or the credential alone', () => {
    const asker = { id: ID, name: 'duet-bridge-1' };
    for (const [cls, unless] of Object.entries({ start: 'Nothing starts unless you approve.', message: 'Nothing is sent unless you approve.', 'close-request': 'Nothing is closed unless you approve.', 'ado-change': 'Nothing changes in Azure DevOps unless you approve.' })) {
      expect(R.askedWhy(cls, asker, 'scoped:duet-bridge'), cls).toBe(`Asked by "duet-bridge-1" (filed with credential "scoped:duet-bridge"). ${unless}`);
      expect(R.askedWhy(cls, asker, null), cls).toBe(`Asked by "duet-bridge-1". ${unless}`);
      expect(R.askedWhy(cls, null, 'scoped:duet-bridge'), cls).toBe(`Asked by credential "scoped:duet-bridge". ${unless}`);
      expect(R.askedWhy(cls, { id: ID, name: null }, null), cls).toContain(`"${ID.slice(0, 8)}"`);
    }
    // The label is the owner's own, but it is cut and one-lined all the same.
    const why = R.askedWhy('close-request', null, `scoped:${'x'.repeat(80)}\nSecond line "quoted"`);
    expect(why).not.toContain('\n');
    expect(why).not.toContain('"quoted"');
    expect(why.length).toBeLessThan(160);
  });

  test('the start parse takes no `from` from a scoped credential, and refuses an unknown field as before', () => {
    const base = { project: 'p', server: 's', task: 'do it' };
    expect(R.parseRequest({ ...base }, { scoped: true }).value).toMatchObject({ from: null, start: { brief: 'do it' } });
    expect(R.parseRequest({ ...base })).toEqual({ error: 'from is required: the id of the session that asks' });
    expect(R.parseRequest({ ...base, from: ID }).value.from).toBe(ID);
    expect(R.parseRequest({ ...base, from: ID, extra: 1 }).error).toMatch(/unknown field "extra"/);
  });
});

test.describe('#771 one gate in source (a copy re-added anywhere fails here)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const lib = fs.readFileSync(path.join(ROOT, 'lib', 'mc-start-request.js'), 'utf8');
  const count = (s, re) => (s.match(re) || []).length;

  test('server.js asks the gate once and holds no asker or expiry check of its own', () => {
    expect(count(src, /requestRefusal\(/g)).toBe(1);
    expect(count(src, /canApprove\(/g)).toBe(0);
    // No per-class copy of the two checks: the expiry sweep (retiring) is the one place the clock is read.
    const approve = src.slice(src.indexOf('async function mcStartApprove('), src.indexOf('// --- API: #510 Mission Control'));
    expect(approve.length).toBeGreaterThan(200);
    expect(approve).not.toMatch(/expired\(/);
    expect(approve).not.toMatch(/askerKey\(/);
    const decide = src.slice(src.indexOf('async function supCardDecide('), src.indexOf("app.post('/api/supervisor/pause'"));
    expect(decide).not.toMatch(/\.expired\(/);
    expect(decide).not.toMatch(/'asker'/);
    expect(decide).toMatch(/requestRefusal\(/);
  });

  test('the library holds one canApprove call, inside requestRefusal', () => {
    // One definition and one use: the function, then the single call in the gate.
    expect(count(lib, /canApprove\(/g)).toBe(2);
    const gate = lib.slice(lib.indexOf('function requestRefusal('));
    expect(gate).toMatch(/canApprove\(/);
    expect(lib.slice(0, lib.indexOf('function requestRefusal('))).toMatch(/function canApprove\(/);
  });
});

// --- every class, end to end -------------------------------------------------------------------------------------------------
// One FIXTURE per class in REQUEST_CLASSES: it files a request with the ASKER's bearer and says whether anything happened
// (`acted`). A class added to the table without a fixture fails the first test; the walks below then prove, for each class, that
// the credential that asked never approves and that a request past its hour is refused and retired.
const ROUTE = { start: 'start-request', message: 'message-request', 'close-request': 'close-request', 'ado-change': 'ado-request', 'restart-request': 'restart-request' };
const TAG = 'walk-the-gate-tag';
/** The rig options that point the server at the fake Azure DevOps [ado] (org `acme`); [env] is added to the rig's environment. */
const adoRig = (ado, env = {}) => ({ config: { mc: { startCommand: 'echo', ado: { org: ado.org } } }, env: { WT_MC_ADO_URL: ado.url, WT_MC_ADO_PAT: ado.pat, ...env } });

/** The fixtures, for rig [X] (with the asking session [X.from]). `file()` -> `{id, acted()}`. */
function fixtures(X) {
  const sessionCount = async () => (await X.rows()).length;
  const filing = async (cls, data, who = 'asker') => {
    const r = await X.c[who].post(`/api/mc/${ROUTE[cls]}`, { data });
    expect(r.status(), await r.text()).toBe(202);
    return (await r.json()).id;
  };
  return {
    start: async () => {
      const before = await sessionCount();
      const id = await filing('start', { project: 'widgets', server: 'alpha', task: 'echo hello', from: X.from });
      return { id, acted: async () => (await sessionCount()) !== before };
    },
    message: async () => {
      const target = await X.finished('walk-message');
      const id = await filing('message', { session: target, text: TAG, from: X.from });
      return { id, acted: async () => ((await (await X.c.owner.get(`/api/sessions/${target}/scrollback`)).json()).data || '').includes(TAG) };
    },
    'close-request': async () => {
      const target = await X.finished('walk-close');
      const id = await filing('close-request', { session: target, from: X.from });
      return { id, acted: async () => !(await X.rows()).some((s) => s.id === target) };
    },
    // #777: a comment on item 12 of the fake Azure DevOps; "acted" = the fake saw something other than a read.
    'ado-change': async () => {
      const before = X.ado.writes().length;
      const id = await filing('ado-change', { op: 'comment', id: 12, comment: 'walk the gate', from: X.from });
      return { id, acted: async () => X.ado.writes().length !== before };
    },
    // #763: this server itself; "acted" = it went down (it has no monitor here to bring it back).
    'restart-request': async () => {
      const id = await filing('restart-request', { server: 'alpha', from: X.from });
      return { id, acted: async () => X.S.log().includes('Restart requested') };
    },
  };
}
const statusOf = async (X, cls, id) => (await (await X.c.asker.get(`/api/mc/${ROUTE[cls]}/${id}`)).json()).status;

test.describe('#771 the walk: every request class meets the one gate', () => {
  test('a request class has a filing fixture here (a new class without one fails)', () => {
    expect(Object.keys(ROUTE).sort()).toEqual(Object.keys(R.REQUEST_CLASSES).sort());
    expect(Object.keys(fixtures({})).sort()).toEqual(Object.keys(R.REQUEST_CLASSES).sort());
  });
});

test.describe.serial('#771 the walk, end to end: the credential that asked never approves', () => {
  test.setTimeout(150000);
  /** @type {any} */ let X;
  /** @type {any} */ let ado;
  test.beforeAll(async () => {
    ado = await startFakeAdo();
    ado.addItem(12, { type: 'Bug', title: 'A bug', rev: 2 });
    X = await bootRig('c771w', 18900, adoRig(ado));
    X.ado = ado;
    X.from = await X.open('walk-asker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); });

  for (const cls of Object.keys(ROUTE)) {
    test(`${cls}: the asker's own Approve is 403 \`asker\`, nothing happens, the card keeps waiting; the owner may still dismiss`, async () => {
      const { id, acted } = await fixtures(X)[cls]();
      const key = R.REQUEST_CLASSES[cls].key;
      const r = await X.decide('asker', id, { decision: 'approve' });
      expect(r.status(), await r.text()).toBe(403);
      expect(await r.json()).toMatchObject({ [key]: false, refused: 'asker' });
      expect(await acted()).toBe(false);
      expect(await statusOf(X, cls, id)).toBe('pending');
      // Never through "send" either (the message class takes it; the others refuse it before the gate).
      const sent = await X.decide('asker', id, { decision: 'send', text: 'my own words' });
      expect([400, 403], 'send by the asker').toContain(sent.status());
      expect(await acted()).toBe(false);
      expect((await X.decide('owner', id, { decision: 'dismiss' })).status()).toBe(200);
    });
  }

  test('cases 7, 8: a scoped credential files with no asking session; a full bearer may not', async () => {
    // Full bearer without `from`: 400 for start and message (close is in tests/mc-close-request.spec.js).
    const target = await X.finished('walk-scoped-message');
    for (const [route, data] of [['start-request', { project: 'widgets', server: 'alpha', task: 'x' }], ['message-request', { session: target, text: 'x' }]]) {
      const r = await X.c.asker.post(`/api/mc/${route}`, { data });
      expect(r.status(), route).toBe(400);
      expect((await r.json()).error, route).toContain('from is required');
    }
    // A scoped bridge token: the message card hangs on the target, the start card on no session at all.
    const m = await X.c.bridge.post('/api/mc/message-request', { data: { session: target, text: 'from the bridge alone' } });
    expect(m.status(), await m.text()).toBe(202);
    const mid = (await m.json()).id;
    expect(await X.cardOf(mid)).toMatchObject({ cls: 'message', sessionId: target });
    const s = await X.c.bridge.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'echo from the bridge' } });
    expect(s.status(), await s.text()).toBe(202);
    const sid = (await s.json()).id;
    const card = await X.cardOf(sid);
    expect(card).toMatchObject({ cls: 'start', sessionId: null, server: 'alpha' });
    expect(card.why).toBe('Asked by credential "scoped:duet-bridge". Nothing starts unless you approve.');
    // No scan may retire it (there is no session to watch): wait past the orphan window and several scans.
    await sleep(10000);
    expect((await X.cardOf(sid)).decision).toBeFalsy();
    expect(await statusOf(X, 'start', sid)).toBe('pending');
    // Its push had no session to name: the server did not throw, and answers.
    expect((await X.c.owner.get('/api/version')).ok()).toBe(true);
    expect(X.S.log()).not.toMatch(/TypeError|at ownerPush|Cannot read prop/);
    for (const id of [mid, sid]) expect((await X.decide('owner', id, { decision: 'dismiss' })).status()).toBe(200);
  });
});

test.describe.serial('#771 the walk, end to end: a request past its hour is refused and retired', () => {
  test.setTimeout(150000);
  /** @type {any} */ let X;
  /** @type {any} */ let ado;
  // A short hour and a slow scan, so the ROUTE's own check (not the sweep) meets the late Approve.
  test.beforeAll(async () => {
    ado = await startFakeAdo();
    ado.addItem(12, { type: 'Bug', title: 'A bug', rev: 2 });
    X = await bootRig('c771x', 18860, adoRig(ado, { WT_START_REQUEST_TTL_MS: '3000', WT_SUPERVISOR_EVERY_MS: '20000' }));
    X.ado = ado;
    X.from = await X.open('walk-asker', { agent: false });
    await X.inScan(X.from);
  });
  test.afterAll(async () => { if (X) await X.stop(); if (ado) await ado.stop(); });

  for (const cls of Object.keys(ROUTE)) {
    test(`${cls}: Approve after the hour is 409 \`expired\`, retired, and nothing happens`, async () => {
      const { id, acted } = await fixtures(X)[cls]();
      await until(async () => (await statusOf(X, cls, id)) === 'expired', `the ${cls} request to expire`);
      const r = await X.decide('owner', id, { decision: 'approve' });
      expect(r.status(), await r.text()).toBe(409);
      expect(await r.json()).toMatchObject({ [R.REQUEST_CLASSES[cls].key]: false, refused: 'expired', retired: true });
      expect(await acted()).toBe(false);
      expect((await X.decide('owner', id, { decision: 'approve' })).status()).toBe(409);
    });
  }

  test('case 8: a start card with no asking session expires too, and Approve is refused', async () => {
    const s = await X.c.bridge.post('/api/mc/start-request', { data: { project: 'widgets', server: 'alpha', task: 'echo late' } });
    expect(s.status(), await s.text()).toBe(202);
    const id = (await s.json()).id;
    await until(async () => (await statusOf(X, 'start', id)) === 'expired', 'the session-less request to expire');
    const r = await X.decide('owner', id, { decision: 'approve' });
    expect(r.status(), await r.text()).toBe(409);
    expect(await r.json()).toMatchObject({ started: false, refused: 'expired', retired: true });
  });
});
