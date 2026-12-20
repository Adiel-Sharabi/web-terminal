// @ts-check
// #771 - ONE request gate over REQUEST_CLASSES (lib/mc-start-request.js requestRefusal): "the credential that asked
// never approves" and "a request expires" are written once and applied to start (#739), message (#756) and close
// (#771) alike. This file pins the gate itself (pure), proves it in source (one call site, no copy), and walks EVERY
// class end to end (a class added to REQUEST_CLASSES without a filing fixture here fails the walk).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const R = require('../lib/mc-start-request');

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
      expect(['started', 'delivered', 'closed'], cls).toContain(c.key);
      expect(c.word, cls).toMatch(/^[a-z]+$/);
      expect(c.nothing, cls).toMatch(/^nothing was /);
      expect(c.unless, cls).toMatch(/^Nothing .* unless you approve\.$/);
      expect(c.decisions, cls).toContain('approve');
      expect(c.decisions, cls).toContain('dismiss');
      expect(c.decisions, cls).toContain('later');
    }
    expect(R.REQUEST_CLASSES['close-request']).toMatchObject({ pending: 5, perHour: 20, key: 'closed', word: 'close' });
  });
});

test.describe('#771 requestRefusal: the one gate (pure)', () => {
  const card = (cls, extra = {}) => ({ id: 'abcd1234', cls, sessionId: 's', at: NOW, askedBy: THEM, ...extra });
  const WORDS = { start: ['started', 'start', 'nothing was started'], message: ['delivered', 'message', 'nothing was sent'], 'close-request': ['closed', 'close', 'nothing was closed'] };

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
    for (const [cls, unless] of Object.entries({ start: 'Nothing starts unless you approve.', message: 'Nothing is sent unless you approve.', 'close-request': 'Nothing is closed unless you approve.' })) {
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
