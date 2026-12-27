// @ts-check
// #686/#769 - a scoped token can do what its grants list (lib/wt-grants.js) and NOTHING else.
//
// The danger this gates: api-tokens.json keys are full-power bearers, signing keys for
// direct-terminal tokens (`/ws/:id?dt=`) and valid `?token=` logins for every WebSocket.
// A scoped token must therefore live in a store of its own that only the auth gate
// reads (lib/scoped-tokens.js). Every test below that says "refused" has a positive control
// beside it (the same request with a full token, or an allowed route, succeeds), so a
// refusal is never an artefact of a broken request.
//
// Two grants: `read` (the cluster) and `bridge` (read, plus filing a start or a message request that
// waits for the owner's Approve). The request flow itself, end to end, is
// tests/wt-scoped-token-requests.spec.js; this file is the store, the door and the walk.
const { test, expect } = require('@playwright/test');
const WebSocket = require('ws');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const rt = require('../lib/scoped-tokens');
const grants = require('../lib/wt-grants');
const { mintDirectToken } = require('../lib/cluster-token');
const { AUTH, authCtx, BASE, readHookToken, restoreTestConfig } = require('./test-helpers');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'wt-scoped-token.js');
const PORT = Number(new URL(BASE).port);
const UUID = '0123abcd-4567-89ab-cdef-0123456789ab';
const CARD = 'deadbeef';
const PEER = `/cluster/${encodeURIComponent('https://peer.example:8443')}`;
const DENIED = { error: 'This token is not granted that request' };
const ALL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const allowed = (g, method, p) => grants.isAllowed([g], method, p);
const readAllowed = (method, p) => allowed('read', method, p);

/** Run the real CLI against [file] (a scratch store, or the suite's). Never prints a token: the CLI writes it to --out. */
function cli(args, file, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true, env: { ...process.env, WT_SCOPED_TOKENS_FILE: file, ...extraEnv },
  });
}
const scratchDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wt769-'));

test.describe('#769 lib/scoped-tokens: the store', () => {
  test('a token verifies; only its hash is stored; a copy of the file is not a credential', () => {
    const store = {};
    const token = rt.mint(store, 'gateway', ['read'], 1000);
    expect(token).toMatch(rt.TOKEN_SHAPE);
    expect(rt.verify(store, token, 1001)).toMatchObject({ label: 'gateway', grants: ['read'], id: rt.idOf(rt.hashOf(token)) });
    expect(JSON.stringify(store)).not.toContain(token);
    expect(Object.keys(store)).toEqual([rt.hashOf(token)]);
    // the stored key is NOT itself accepted as a token
    expect(rt.verify(store, rt.hashOf(token), 1001)).toBeNull();
  });

  test('expired, malformed, unknown, revoked and entry-without-expiry tokens are refused', () => {
    const store = {};
    const token = rt.mint(store, 'g', ['read'], 1000);
    expect(rt.verify(store, token, 1000 + rt.DEFAULT_DAYS * rt.DAY_MS + 1)).toBeNull();
    expect(rt.verify(store, token, 1000 + rt.DEFAULT_DAYS * rt.DAY_MS)).not.toBeNull(); // the last instant still counts
    expect(rt.verify(store, token.slice(0, -1), 1001)).toBeNull();
    expect(rt.verify(store, 'x'.repeat(47), 1001)).toBeNull();
    expect(rt.verify(store, `${rt.PREFIX}${'A'.repeat(43)}`, 1001)).toBeNull();
    expect(rt.verify(store, undefined, 1001)).toBeNull();
    expect(rt.verify(null, token, 1001)).toBeNull();
    delete store[rt.hashOf(token)].expires; // unlike api-tokens.json, no expiry is NOT immortal
    expect(rt.verify(store, token, 1001)).toBeNull();
    const revoked = rt.mint(store, 'r', ['read'], 1000);
    expect(rt.revokeById(store, rt.idOf(rt.hashOf(revoked)))).toBe(1);
    expect(rt.verify(store, revoked, 1001)).toBeNull();
  });

  test('labels are validated; list shows ids and days left, never a token or a hash', () => {
    const store = {};
    expect(() => rt.mint(store, 'bad\nlabel', ['read'])).toThrow();
    expect(() => rt.mint(store, '', ['read'])).toThrow();
    expect(() => rt.mint(store, 'x'.repeat(61), ['read'])).toThrow();
    const now = 5_000_000;
    const a = rt.mint(store, 'one', ['read'], now); rt.mint(store, 'two', ['bridge'], now, 7);
    const rows = rt.list(store, now);
    expect(rows.map((r) => r.label).sort()).toEqual(['one', 'two']);
    expect(rows.find((r) => r.label === 'one')).toMatchObject({ id: rt.idOf(rt.hashOf(a)), daysLeft: 90, grants: ['read'] });
    expect(rows.find((r) => r.label === 'two')).toMatchObject({ daysLeft: 7, grants: ['bridge'] });
    for (const r of rows) expect(r.id).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(rows)).not.toMatch(/wts_|[0-9a-f]{64}/);
    expect(rt.list(store, now + 100 * rt.DAY_MS).find((r) => r.label === 'two').daysLeft).toBeLessThan(0); // past its end: negative, the CLI says "expired"
  });

  test('two tokens with one label: revoking ONE by id leaves the other verifying (the renewal bug)', () => {
    const store = {};
    const oldTok = rt.mint(store, 'duet-bridge', ['bridge']);
    const newTok = rt.mint(store, 'duet-bridge', ['bridge']);
    expect(Object.keys(store)).toHaveLength(2);
    expect(rt.revokeById(store, rt.idOf(rt.hashOf(oldTok)))).toBe(1);
    expect(rt.verify(store, oldTok)).toBeNull();
    expect(rt.verify(store, newTok)).toMatchObject({ label: 'duet-bridge', grants: ['bridge'] });
  });

  test('revokeById removes exactly one token and only for a well-formed 12-hex id; a label, a prefix or the hash removes nothing', () => {
    const store = {};
    const t = rt.mint(store, 'keep', ['read']);
    const hash = rt.hashOf(t);
    const before = JSON.stringify(store);
    for (const bad of ['', 'abc', hash.slice(0, 11), hash.slice(0, 13), hash, hash.slice(0, 12).toUpperCase(), 'keep', 'zzzzzzzzzzzz', undefined, null, 12, {}, [rt.idOf(hash)]]) {
      expect(rt.revokeById(store, /** @type {any} */ (bad)), JSON.stringify(bad)).toBe(0);
      expect(JSON.stringify(store), JSON.stringify(bad)).toBe(before);
    }
    expect(rt.verify(store, t)).not.toBeNull();
    expect(rt.revokeById(store, 'a'.repeat(12))).toBe(0); // well-formed, no match
    expect(rt.revokeById(store, rt.idOf(hash))).toBe(1);
    expect(store).toEqual({});
  });

  test('the lifetime is a whole number from 1 to 180 days, default 90, and mint is where it is enforced', () => {
    const store = {};
    for (const bad of [0, 181, 1.5, '30', NaN, -1, Infinity, null, 1e9]) {
      expect(() => rt.mint(store, 'g', ['read'], 1000, /** @type {any} */ (bad)), String(bad)).toThrow(/days/);
    }
    expect(store).toEqual({});
    for (const good of [1, 180]) {
      const tok = rt.mint(store, 'g', ['read'], 1000, good);
      expect(store[rt.hashOf(tok)].expires - store[rt.hashOf(tok)].created, String(good)).toBe(good * rt.DAY_MS);
    }
    const def = rt.mint({}, 'g', ['read'], 1000);
    expect(rt.DEFAULT_DAYS).toBe(90);
    expect(rt.MAX_DAYS).toBe(180);
    const s2 = {}; const d = rt.mint(s2, 'g', ['read'], 1000);
    expect(s2[rt.hashOf(d)].expires - s2[rt.hashOf(d)].created).toBe(90 * rt.DAY_MS);
    expect(def).toMatch(rt.TOKEN_SHAPE);
  });

  test('a bridge token renews by itself when used with under 30 days left: its own life again, never more, never wider, never back from the end', () => {
    const DAY = 86400000; const T0 = 1_800_000_000_000;
    const dir = scratchDir();
    try {
      const f = path.join(dir, 'scoped-tokens.json');
      const cli = rt.createStore(f); const server = rt.createStore(f);
      const raw = {};
      const bridge = rt.mint(raw, 'b', ['bridge'], T0); const read = rt.mint(raw, 'r', ['read'], T0); const said = rt.mint(raw, 'n', ['bridge'], T0);
      raw[rt.hashOf(said)].renews = false;
      cli.save(raw);
      const bytes = fs.readFileSync(f, 'utf8');
      expect(server.renew(bridge, T0 + 59 * DAY), 'not due with 31 days left').toBeNull();
      expect(server.renew(bridge, T0 + 61 * DAY)).toBe(T0 + 151 * DAY);
      expect(rt.verify(server.load(T0 + 120 * DAY), bridge, T0 + 120 * DAY)).toMatchObject({ label: 'b', grants: ['bridge'], expires: T0 + 151 * DAY });
      expect(server.renew(bridge, T0 + 62 * DAY), 'once, not on every use').toBeNull();
      expect(server.renew(bridge, T0 + 130 * DAY), 'the second renewal gives the life it was minted with, not a longer one').toBe(T0 + 220 * DAY);
      // Neither a read token nor one whose owner said no; and never one that has ended.
      for (const t of [read, said]) { expect(server.renew(t, T0 + 80 * DAY)).toBeNull(); expect(rt.verify(server.load(T0 + 91 * DAY), t, T0 + 91 * DAY)).toBeNull(); }
      expect(server.renew(bridge, T0 + 221 * DAY)).toBeNull();
      expect(rt.verify(server.load(T0 + 221 * DAY), bridge, T0 + 221 * DAY)).toBeNull();
      // The store is the CLI's: a renewal does not write it, holds no token, and is still there after a restart.
      expect(fs.readFileSync(f, 'utf8')).toBe(bytes);
      expect(fs.readdirSync(dir).sort()).toEqual(['scoped-tokens.json', 'scoped-tokens.renewed.json']);
      expect(fs.readFileSync(path.join(dir, 'scoped-tokens.renewed.json'), 'utf8')).not.toContain(bridge);
      expect(rt.verify(rt.createStore(f).load(T0 + 200 * DAY), bridge, T0 + 200 * DAY)).not.toBeNull();
      // Revoked at the CLI: gone at once, renewed or not, and a later renewal of another one does not bring it back.
      const now = cli.read().tokens; rt.revokeById(now, rt.idOf(rt.hashOf(bridge))); cli.save(now);
      expect(rt.verify(server.load(T0 + 200 * DAY), bridge, T0 + 200 * DAY)).toBeNull();
      expect(server.renew(bridge, T0 + 200 * DAY)).toBeNull();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('the owner is told once per stage of a token that should have renewed and did not; one that did is never named', () => {
    const DAY = 86400000; const T0 = 1_800_000_000_000;
    const dir = scratchDir();
    try {
      const f = path.join(dir, 'scoped-tokens.json');
      const s = rt.createStore(f); const raw = {};
      const idle = rt.mint(raw, 'idle', ['bridge'], T0); const used = rt.mint(raw, 'used', ['bridge'], T0); rt.mint(raw, 'read', ['read'], T0);
      s.save(raw);
      s.renew(used, T0 + 70 * DAY);
      const at = (d) => s.notices(T0 + d * DAY).map((n) => { s.told(n); return `${n.label}:${n.stage}`; });
      expect(at(75)).toEqual([]);
      expect(s.notices(T0 + 77 * DAY)).toHaveLength(1); // not delivered: it is still owed
      expect(at(77)).toEqual(['idle:soon']);
      expect(at(78)).toEqual([]);
      expect(rt.createStore(f).notices(T0 + 78 * DAY), 'not again after a restart').toEqual([]);
      expect(at(88)).toEqual(['idle:last']);
      expect(at(91)).toEqual(['idle:ended']);
      expect(at(92)).toEqual([]);
      expect(JSON.stringify(s.notices(T0 + 159 * DAY))).not.toContain(idle);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a renewal that cannot be read or saved costs nothing it has: never written over, tried again an hour later', () => {
    const DAY = 86400000; const T0 = 1_800_000_000_000; const HOUR = 3600000;
    const dir = scratchDir();
    try {
      const f = path.join(dir, 'scoped-tokens.json'); const rf = path.join(dir, 'scoped-tokens.renewed.json');
      const raw = {}; const a = rt.mint(raw, 'a', ['bridge'], T0); const b = rt.mint(raw, 'b', ['bridge'], T0);
      rt.createStore(f).save(raw);
      rt.createStore(f).renew(a, T0 + 65 * DAY);
      const good = fs.readFileSync(rf, 'utf8');
      fs.writeFileSync(rf, good.slice(0, -3)); // cut short: unreadable, not empty
      const s = rt.createStore(f); const at = T0 + 70 * DAY;
      expect(() => s.renew(b, at)).toThrow();
      for (const n of s.notices(T0 + 80 * DAY)) s.told(n);
      expect(fs.readFileSync(rf, 'utf8'), 'nothing was written over it').toBe(good.slice(0, -3));
      expect(s.notices(T0 + 80 * DAY), 'told once all the same').toEqual([]);
      expect(rt.verify(s.load(at), a, at), 'a token still has its own end').not.toBeNull();
      fs.writeFileSync(rf, good);
      expect(rt.verify(s.load(T0 + 100 * DAY), a, T0 + 100 * DAY), 'readable again: the renewal counts again').not.toBeNull();
      expect(s.renew(b, at + HOUR / 2), 'not at every use').toBeNull();
      expect(s.renew(b, at + 2 * HOUR)).toBe(at + 2 * HOUR + 90 * DAY);
      // A folder in the way of the write: the old file stays, and no temporary file is left.
      expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a renewal counts only over the end it was given for and within the token\'s own life; those of a revoked token are dropped', () => {
    const DAY = 86400000; const T0 = 1_800_000_000_000;
    const dir = scratchDir();
    try {
      const f = path.join(dir, 'scoped-tokens.json'); const rf = path.join(dir, 'scoped-tokens.renewed.json');
      const raw = {}; const a = rt.mint(raw, 'a', ['bridge'], T0); const h = rt.hashOf(a);
      const s = rt.createStore(f); s.save(raw);
      const live = (d) => rt.verify(s.load(T0 + d * DAY), a, T0 + d * DAY) !== null;
      // A clock 80 days ahead renews it; put right, the token has its own end and renews again in its time.
      expect(s.renew(a, T0 + 80 * DAY)).toBe(T0 + 170 * DAY);
      expect(s.load(T0 + DAY)[h].expires).toBe(T0 + 90 * DAY);
      expect(live(120)).toBe(true);
      // The owner shortens it by hand: that end holds.
      s.save({ [h]: { ...raw[h], expires: T0 + 85 * DAY } });
      expect(live(86)).toBe(false);
      s.save(raw);
      for (const bad of [{ from: T0 + 90 * DAY, expires: 1e15 }, { from: T0 + 90 * DAY, expires: null }, { expires: T0 + 150 * DAY }, null, 'x', 7]) {
        fs.writeFileSync(rf, JSON.stringify({ [h]: bad, __proto__: null, padding: String(bad && JSON.stringify(bad)) }));
        expect(live(89), JSON.stringify(bad)).toBe(true);
        expect(live(100), JSON.stringify(bad)).toBe(false);
      }
      // Revoked, then an old copy of the store is put back: the renewal is gone with the revoke.
      s.renew(a, T0 + 80 * DAY); s.save({}); s.notices(T0 + 81 * DAY); s.save(raw);
      expect(live(120)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a generator that returns the wrong shape is refused, and nothing is stored', () => {
    const store = {};
    for (const gen of [() => 'short', () => `${rt.PREFIX}${'!'.repeat(43)}`, () => undefined, () => 'a'.repeat(47)]) {
      expect(() => rt.mint(store, 'g', ['read'], 1000, 30, /** @type {any} */ (gen))).toThrow(/shape/);
    }
    expect(store).toEqual({});
  });

  test('a token is minted only with known grants; an entry with none, or unknown ones, may do nothing', () => {
    const store = {};
    for (const bad of [undefined, [], 'read', ['write'], ['read', 'admin'], ['__proto__'], ['constructor']]) {
      expect(() => rt.mint(store, 'g', /** @type {any} */ (bad)), JSON.stringify(bad)).toThrow(/grants/);
    }
    expect(store).toEqual({});
    const token = rt.mint(store, 'g', ['read', 'read'], 1000);
    expect(store[rt.hashOf(token)].grants).toEqual(['read']);
    for (const g of [undefined, 'read', [], ['write'], ['constructor'], ['__proto__']]) {
      store[rt.hashOf(token)].grants = g;
      const v = rt.verify(store, token, 1001);
      expect(v.grants, JSON.stringify(g)).toEqual([]);
      expect(grants.isAllowed(v.grants, 'GET', '/api/sessions')).toBe(false);
    }
    expect(grants.isAllowed(undefined, 'GET', '/api/sessions')).toBe(false);
    expect(grants.isAllowed('read', 'GET', '/api/sessions')).toBe(false);
  });

  test('a missing, corrupt or non-object store file fails CLOSED (empty), never throws; a save takes effect at once', () => {
    const dir = scratchDir();
    try {
      const f = path.join(dir, 'scoped-tokens.json');
      const s = rt.createStore(f);
      expect(s.load()).toEqual({});
      fs.writeFileSync(f, '{not json'); expect(s.load()).toEqual({});
      fs.writeFileSync(f, '[1,2]'); expect(s.load()).toEqual({});
      fs.writeFileSync(f, 'null'); expect(s.load()).toEqual({});
      const store = {}; const token = rt.mint(store, 'g', ['read']); s.save(store);
      expect(rt.verify(s.load(), token)).not.toBeNull();
      expect(rt.revokeById(store, rt.idOf(rt.hashOf(token)))).toBe(1); s.save(store);
      expect(rt.verify(s.load(), token)).toBeNull(); // takes effect without a restart
      expect(fs.readdirSync(dir)).toEqual(['scoped-tokens.json']); // the atomic write leaves no sibling behind
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------------------------------------
// The door: lib/wt-grants.js `isAllowed`, pure.
// ---------------------------------------------------------------------------------------------------------

/** Every rule of every grant carries an example here, keyed `${method} ${rule.path.source}` (the key is spelled
 *  as a regex literal so its source is the rule's). The spec FAILS on a rule with no example and on an example
 *  no rule owns, so a rule added to lib/wt-grants.js cannot slip in untested. */
const EXAMPLES = new Map([
  [/^\/api\/scoped-token\/self$/, ['/api/scoped-token/self']],
  [/^\/api\/cluster\/sessions$/, ['/api/cluster/sessions']],
  [/^\/api\/usage-freeze$/, ['/api/usage-freeze']],
  [/^\/api\/sessions$/, ['/api/sessions']],
  [/^\/api\/sessions\/[0-9a-f-]{36}\/recap$/, [`/api/sessions/${UUID}/recap`, `/api/sessions/${UUID}/recap?full=1`]],
  [/^\/api\/sessions\/[0-9a-f-]{36}\/pending-question$/, [`/api/sessions/${UUID}/pending-question`]],
  [/^\/api\/sessions\/[0-9a-f-]{36}\/transcript$/, [`/api/sessions/${UUID}/transcript`, `/api/sessions/${UUID}/transcript?limit=12`, `/api/sessions/${UUID}/transcript?limit=6&before=MTIzNA%3D%3D`]],
  [/^\/api\/sessions\/[0-9a-f-]{36}\/scrollback$/, [`/api/sessions/${UUID}/scrollback?offset=0&limit=4000`]],
  [/^\/api\/mc\/start-request$/, ['/api/mc/start-request']],
  [/^\/api\/usage\/external$/, ['/api/usage/external']],
  [/^\/api\/mc\/message-request$/, ['/api/mc/message-request']],
  [/^\/api\/mc\/close-request$/, ['/api/mc/close-request']],
  [/^\/api\/mc\/ado-request$/, ['/api/mc/ado-request']],
  [/^\/api\/mc\/restart-request$/, ['/api/mc/restart-request']],
  [/^\/api\/mc\/(start|message|close|ado|restart)-request\/[0-9a-f]{8}$/, [`/api/mc/restart-request/${CARD}`, `/api/mc/start-request/${CARD}`, `/api/mc/message-request/${CARD}`, `/api/mc/close-request/${CARD}`, `/api/mc/ado-request/${CARD}`]],
].map(([re, ex]) => [re.source, ex]));
const ruleKey = (r) => `${r.method} ${r.path.source}`;
const METHOD_OF = new Map([[/^\/api\/usage\/external$/.source, 'POST'], [/^\/api\/mc\/start-request$/.source, 'POST'], [/^\/api\/mc\/message-request$/.source, 'POST'], [/^\/api\/mc\/close-request$/.source, 'POST'], [/^\/api\/mc\/ado-request$/.source, 'POST'], [/^\/api\/mc\/restart-request$/.source, 'POST']]);
/** The example's method is the rule's: POST for the five filing rules, GET for every other. */
const methodOfSource = (src) => METHOD_OF.get(src) || 'GET';
const allRules = () => grants.GRANT_NAMES.flatMap((g) => grants.GRANTS[g].map((r) => ({ g, r })));
const SEGMENT_MUTATIONS = ['%2e', '%2F', '.', '..', '', '\\'];

/** Every way the door must refuse to be walked out of: a segment replaced by, or suffixed with, a dot spelling, an
 *  encoded slash, an empty or backslash segment; and an inserted `//`. `from` skips the leading segments (a peer prefix). */
function mutationsOf(example, from = 1) {
  const q = example.indexOf('?');
  const p = q < 0 ? example : example.slice(0, q);
  const query = q < 0 ? '' : example.slice(q);
  const segs = p.split('/');
  const out = [];
  for (let i = from; i < segs.length; i += 1) {
    for (const m of SEGMENT_MUTATIONS) {
      out.push([...segs.slice(0, i), m, ...segs.slice(i + 1)].join('/') + query);
      out.push([...segs.slice(0, i), segs[i] + m, ...segs.slice(i + 1)].join('/') + query);
    }
    out.push([...segs.slice(0, i), '', ...segs.slice(i)].join('/') + query); // an inserted `//`
  }
  return out.filter((u) => u !== example); // a suffix of '' changes nothing: that one is the allowed example itself
}
/** Strings built from [example]'s path by inserting or substituting `%`, `.` or `\` at every position. */
function probesOf(example) {
  const p = example.split('?')[0];
  const out = [];
  for (let i = 0; i <= p.length; i += 1) {
    for (const c of ['%', '.', '\\']) {
      out.push(p.slice(0, i) + c + p.slice(i));
      if (i < p.length) out.push(p.slice(0, i) + c + p.slice(i + 1));
    }
  }
  return out;
}

test.describe('#769 lib/wt-grants: every rule has an example, and the door holds against each mutation of it', () => {
  test('the example table and the rules agree, both ways', () => {
    const ruleKeys = new Set(allRules().map(({ r }) => ruleKey(r)));
    const exampleKeys = new Set([...EXAMPLES.keys()].map((src) => `${methodOfSource(src)} ${src}`));
    expect([...ruleKeys].sort()).toEqual([...exampleKeys].sort());
    expect(ruleKeys.size).toBeGreaterThanOrEqual(10);
    // a grant is a list of rules composed from one place: bridge is read plus the request rules, read keeps the base
    const keys = (g) => grants.GRANTS[g].map(ruleKey);
    expect(keys('bridge')).toEqual(expect.arrayContaining(keys('read')));
    for (const g of grants.GRANT_NAMES) expect(keys(g), g).toContain(`GET ${/^\/api\/scoped-token\/self$/.source}`);
    expect(keys('read').some((k) => k.startsWith('POST '))).toBe(false); // read files nothing
  });

  for (const { g, r } of allRules()) {
    const examples = EXAMPLES.get(r.path.source) || [];
    test(`${g}: ${ruleKey(r)} passes its examples, through a peer only when it says so, and no other method`, () => {
      expect(examples.length, 'a rule with no example').toBeGreaterThan(0);
      for (const ex of examples) {
        expect(allowed(g, r.method, ex), ex).toBe(true);
        expect(allowed(g, r.method, `${PEER}${ex}`), `${PEER}${ex}`).toBe(r.peer);
        for (const m of ALL_METHODS.filter((x) => x !== r.method)) expect(allowed(g, m, ex), `${m} ${ex}`).toBe(false);
        for (const m of ['get', 'Post', '', undefined]) expect(allowed(g, /** @type {any} */ (m), ex)).toBe(false);
      }
    });
  }

  for (const { g, r } of allRules()) {
    test(`${g}: ${ruleKey(r)} refuses every walk-out mutation of its examples`, () => {
      for (const ex of EXAMPLES.get(r.path.source) || []) {
        const bad = mutationsOf(ex).filter((u) => allowed(g, r.method, u));
        expect(bad, `local ${ex}`).toEqual([]);
        if (r.peer) {
          // the peer prefix is `/cluster/<url>`: segments after it are the rule's own
          const viaPeer = mutationsOf(`${PEER}${ex}`, 3).filter((u) => allowed(g, r.method, u));
          expect(viaPeer, `peer ${ex}`).toEqual([]);
        }
        // every mutation is a real one (the helper must not quietly produce nothing)
        expect(mutationsOf(ex).length).toBeGreaterThan(10);
      }
    });
  }

  test('no rule\'s PATH pattern matches a string with `%`, `.` or `\\` inserted into or substituted for any position of any example', () => {
    // (a query pattern may allow `%` and `.`: a transcript cursor is base64url text; that is the path spec only)
    const rules = allRules().map(({ r }) => r);
    // Offenders are collected and asserted ONCE: ~140k `expect` calls (each captures its call site) took 26 s on a
    // fast machine and starved to minutes on a loaded one, against the 30 s test timeout.
    let probes = 0;
    const matched = [];
    for (const ex of [...EXAMPLES.values()].flat()) {
      for (const probe of probesOf(ex)) {
        probes += 1;
        for (const r of rules) if (r.path.test(probe)) matched.push(`${r.path.source} vs ${probe}`);
      }
    }
    expect(matched).toEqual([]);
    expect(probes).toBeGreaterThan(1000);
    // positive control: a plain example DOES match its own rule, so the loop above is not vacuous
    expect(grants.GRANTS.bridge.some((r) => r.path.test('/api/mc/start-request'))).toBe(true);
  });

  test('a path regex is anchored and holds no `.`, `\\.` or wide class (a later rule must not widen it by accident)', () => {
    for (const { r } of allRules()) {
      expect(r.path.source.startsWith('^') && r.path.source.endsWith('$'), r.path.source).toBe(true);
      expect(r.path.source, r.path.source).not.toMatch(/(^|[^\\])\.|\\\.|\.\*|\.\+|\\S|\\w|\\d/);
    }
  });

  const refused = [
    '/api/exec', '/api/hostname', '/api/config', '/api/sessions/abc', `/api/sessions/${UUID}`, `/api/sessions/${UUID}/prompt`,
    `/api/sessions/${UUID}/transcript?limit=1&evil=1`, `/api/sessions/${UUID}/scrollback`, `/api/sessions/${UUID}/recap?x=1`,
    '/api/sessions?x=1', '/api/sessions?', '/API/sessions', '/api/sessions/', '/api/sessions#x', '/api/auth/token', '/', '/login', `/ws/${UUID}`,
    '/cluster/../api/sessions', '/cluster/%2e%2e/api/sessions', '/cluster/%2E%2E/api/sessions', '/cluster/./api/sessions',
    '/cluster/Office/api/sessions', '/api//sessions', '/api/sessions%2F..%2Fexec', '/cluster/%zz/api/sessions',
    `${PEER}/api/exec`, `${PEER}/api/sessions/../exec`, `${PEER}/api/sessions%2F..%2Fexec`, `${PEER}/api/sessions/%2e%2e/config`,
    // a peer segment is a url of scheme, host and port: no path, user, other scheme or second encoding
    '/cluster/https%3A%2F%2Fpeer.example%2Fapi/api/sessions', '/cluster/https%3A%2F%2Fu%40peer.example/api/sessions',
    '/cluster/file%3A%2F%2Fhost/api/sessions', '/cluster/https%3A%2F%2Fpeer.example%3Fq%3D1/api/sessions',
    '/cluster/https%253A%252F%252Fpeer.example/api/sessions', '/cluster/https%3A%2F%2Fpeer.example%5C/api/sessions',
    // local-only routes are never proxied
    `${PEER}/api/cluster/sessions`, `${PEER}/api/usage-freeze`, `${PEER}/api/scoped-token/self`,
  ];
  for (const p of refused) test(`GET ${p} is refused`, () => expect(readAllowed('GET', p)).toBe(false));
  test('a peer url that is a whole url passes (positive control for the list above)', () => {
    for (const u of ['https://peer.example', 'https://peer.example:8443', 'http://10.0.0.5:7681', 'https://peer.example/', 'http://[::1]:7681']) {
      expect(readAllowed('GET', `/cluster/${encodeURIComponent(u)}/api/sessions`), u).toBe(true);
    }
  });
});

test.describe('#769 the request rules (a start, a message, a close, an Azure DevOps change, and the status of any)', () => {
  const asks = ['/api/mc/start-request', '/api/mc/message-request', '/api/mc/close-request', '/api/mc/ado-request', '/api/mc/restart-request', '/api/usage/external'];
  const KINDS = ['start', 'message', 'close', 'ado', 'restart'];

  test('bridge files a request with a POST and reads its status with a GET; nothing else is added', () => {
    for (const p of asks) expect(allowed('bridge', 'POST', p), p).toBe(true);
    for (const kind of KINDS) expect(allowed('bridge', 'GET', `/api/mc/${kind}-request/${CARD}`), kind).toBe(true);
    // the request rules, and the token totals a cloud chat reports (numbers into the usage ledger), are the ONLY rules bridge has beyond read
    const extra = grants.GRANTS.bridge.map(ruleKey).filter((k) => !grants.GRANTS.read.map(ruleKey).includes(k));
    expect(extra.sort()).toEqual([
      `GET ${/^\/api\/mc\/(start|message|close|ado|restart)-request\/[0-9a-f]{8}$/.source}`,
      `POST ${/^\/api\/mc\/restart-request$/.source}`,
      `POST ${/^\/api\/mc\/ado-request$/.source}`,
      `POST ${/^\/api\/mc\/close-request$/.source}`,
      `POST ${/^\/api\/mc\/message-request$/.source}`,
      `POST ${/^\/api\/mc\/start-request$/.source}`,
      `POST ${/^\/api\/usage\/external$/.source}`,
    ].sort());
  });

  test('read files nothing and reads no request: every request route is refused to it', () => {
    for (const p of asks) for (const m of ALL_METHODS) expect(allowed('read', m, p), `${m} ${p}`).toBe(false);
    for (const kind of KINDS) expect(allowed('read', 'GET', `/api/mc/${kind}-request/${CARD}`), kind).toBe(false);
  });

  test('a request is never relayed: through a peer, every POST rule and every status route is refused', () => {
    for (const p of asks) expect(allowed('bridge', 'POST', `${PEER}${p}`), p).toBe(false);
    for (const kind of KINDS) expect(allowed('bridge', 'GET', `${PEER}/api/mc/${kind}-request/${CARD}`), kind).toBe(false);
  });

  test('a query on a POST rule is refused, whatever it holds', () => {
    for (const p of asks) for (const q of ['?x=1', '?', '?token=x', '?from=a', '?%2e=1']) expect(allowed('bridge', 'POST', `${p}${q}`), `${p}${q}`).toBe(false);
  });

  test('the wrong method on a request rule is refused: GET/PUT/PATCH/DELETE/HEAD/OPTIONS on a POST rule, POST/HEAD on a GET rule', () => {
    for (const p of asks) for (const m of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) expect(allowed('bridge', m, p), `${m} ${p}`).toBe(false);
    for (const kind of KINDS) for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      expect(allowed('bridge', m, `/api/mc/${kind}-request/${CARD}`), `${m} ${kind}`).toBe(false);
    }
  });

  test('case and a trailing slash are not forgiven: Express routes would take them, the door does not', () => {
    for (const p of ['/API/mc/start-request', '/api/MC/start-request', '/api/mc/Start-Request', '/api/mc/start-request/', '/api/mc/start-request//', '/api/mc/message-request/']) {
      expect(allowed('bridge', 'POST', p), p).toBe(false);
    }
    for (const p of [`/api/mc/start-request/${CARD}/`, `/API/mc/start-request/${CARD}`, `/api/mc/start-request/${CARD.toUpperCase()}`]) expect(allowed('bridge', 'GET', p), p).toBe(false);
  });

  test('a status read wants a request id: exactly 8 lower-case hex characters', () => {
    for (const bad of [UUID, 'deadbee', 'deadbeef0', 'DEADBEEF', 'deadbeeg', '', '..', '%2e%2e', 'dead%62eef']) {
      expect(allowed('bridge', 'GET', `/api/mc/start-request/${bad}`), bad).toBe(false);
      expect(allowed('bridge', 'GET', `/api/mc/message-request/${bad}`), bad).toBe(false);
      expect(allowed('bridge', 'GET', `/api/mc/close-request/${bad}`), bad).toBe(false);
      expect(allowed('bridge', 'GET', `/api/mc/ado-request/${bad}`), bad).toBe(false);
    }
    expect(allowed('bridge', 'GET', '/api/mc/close-request/deadbeef'), 'a close request status is read like the others').toBe(true);
    expect(allowed('bridge', 'POST', '/api/mc/close-request'), 'a close request is filed like the others').toBe(true);
    expect(allowed('bridge', 'POST', '/api/mc/close-request/'), 'trailing slash').toBe(false);
    expect(allowed('bridge', 'POST', '/api/mc/Close-Request'), 'case').toBe(false);
  });
});

// Today's rules are narrow enough to refuse these by themselves, so the path checks are proven
// against a rule with a wide segment: the one a later grant might add.
test('#769 lib/wt-grants: a rule with a wide segment still cannot be walked out of', () => {
  const wide = grants.makeIsAllowed({ read: [{ method: 'GET', path: /^\/api\/wide\/.+$/, query: /^$/, peer: false }] });
  expect(wide(['read'], 'GET', '/api/wide/a%20b')).toBe(true);
  for (const p of ['/api/wide/..', '/api/wide/%2e%2e', '/api/wide/a%2F..%2Fexec', '/api/wide//x', '/api/wide/a%5Cb', '/api/wide/%ZZ', '/api/wide/%2E%2E']) {
    expect(wide(['read'], 'GET', p), p).toBe(false);
  }
});

// ---------------------------------------------------------------------------------------------------------
// The walk: every route server.js declares, judged under every grant.
// ---------------------------------------------------------------------------------------------------------

// Every route server.js registers, so a route added later - or a grant that widens - is judged
// here without anyone remembering to add it to a list.
function serverRoutes() {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const out = [];
  for (const m of src.matchAll(/^\s*app\.(get|post|put|patch|delete|all|ws)\(\s*(\[[^\]]*\]|'[^']*')/gm)) {
    for (const q of m[2].matchAll(/'([^']*)'/g)) out.push({ verb: m[1], pattern: q[1] });
  }
  return out;
}
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const methodsOf = (verb) => (verb === 'all' ? METHODS : verb === 'ws' ? ['GET'] : [verb.toUpperCase()]);
/** A request id is 8 hex (a card), a session id a UUID: try the route with each, since only one of them can match. */
const concretes = (pattern) => [UUID, CARD].map((id) => pattern.replace(':serverUrl', encodeURIComponent('https://peer.example'))
  .replace(/:id\b/g, id).replace(/:[A-Za-z]+/g, '1').replace('*', 'sessions'));
const QUERIES = ['', '?limit=1', '?offset=0&limit=1'];
const passes = (g, method, pattern, prefix = '') => concretes(pattern).some((c) => QUERIES.some((q) => grants.isAllowed([g], method, `${prefix}${c}${q}`)));

/** What each grant may reach, by route pattern: the whole list, local and through a peer. */
const PEER_READABLE = ['GET /api/sessions', 'GET /api/sessions/:id/recap', 'GET /api/sessions/:id/pending-question', 'GET /api/sessions/:id/transcript', 'GET /api/sessions/:id/scrollback'];
const READ_LOCAL = ['GET /api/cluster/sessions', 'GET /api/usage-freeze', 'GET /api/scoped-token/self', ...PEER_READABLE];
const REQUEST_ROUTES = ['POST /api/usage/external', 'POST /api/mc/start-request', 'POST /api/mc/message-request', 'POST /api/mc/close-request', 'GET /api/mc/start-request/:id', 'GET /api/mc/message-request/:id', 'GET /api/mc/close-request/:id', 'POST /api/mc/ado-request', 'GET /api/mc/ado-request/:id', 'POST /api/mc/restart-request', 'GET /api/mc/restart-request/:id'];
const EXPECTED = {
  read: { local: READ_LOCAL, peer: PEER_READABLE },
  bridge: { local: [...READ_LOCAL, ...REQUEST_ROUTES], peer: PEER_READABLE },
};
/** Routes that exist in server.js and that NO grant may ever reach, by the methods named (`*` = every method, HEAD and OPTIONS too).
 *  Each is asserted present in server.js: a rename cannot hide a route from this list. */
const NEVER = [
  ['*', '/api/exec'], ['*', '/api/restart'], ['*', '/api/setup'], ['*', '/login'], ['*', '/api/config'],
  ['*', '/api/auth/token'], ['*', '/api/auth/tokens'], ['*', '/api/auth/tokens/:token'],
  ['*', '/api/cluster/register'], ['*', '/api/cluster/servers'], ['*', '/api/cluster/auth'], ['*', '/api/cluster/auth/:url'],
  ['*', '/api/cluster/client-token'], ['*', '/api/cluster/token'], ['*', '/api/cluster/token/renew'], ['*', '/api/cluster/peer-tokens/renew'],
  ['*', '/api/leases'], ['*', '/api/leases/records'], ['*', '/api/leases/local-sessions'], ['*', '/api/leases/holder-ended'],
  ['*', '/api/leases/released-notice'], ['*', '/api/leases/:id'], ['*', '/api/leases/:id/heartbeat'], ['*', '/api/leases/:id/record'],
  ['POST', '/api/sessions'], ['DELETE', '/api/sessions/:id'], ['PATCH', '/api/sessions/:id'], ['PATCH', '/api/sessions/:id/parent'],
  ['POST', '/api/sessions/:id/children/move'], ['POST', '/api/sessions/:id/handoff'], ['DELETE', '/api/sessions/:id/handoff'],
  ['POST', '/api/sessions/:id/prompt'], ['POST', '/api/sessions/:id/answer'], ['POST', '/api/sessions/:id/close'], ['POST', '/api/sessions/:id/replace'],
  ['POST', '/api/sessions/order'], ['PATCH', '/api/sessions/:id/service'], // #770: the service flag is the owner's
  ['*', '/api/supervisor/cards/:id'], ['*', '/api/supervisor/cases/:id'], ['*', '/api/supervisor/act'], ['*', '/api/supervisor/spawn'],
  ['*', '/api/supervisor/close'], ['*', '/api/supervisor/pause'], ['*', '/api/supervisor/autonomy'],
  ['*', '/api/mc/start'],
  ['*', '/api/maintenance/prepare'], ['*', '/api/maintenance/status'], ['*', '/api/maintenance/answer'], ['*', '/api/maintenance'],
  ['POST', '/api/usage-freeze'], ['DELETE', '/api/usage-freeze'],
];
/** Not asserted present (a route that is not on master, or one that lives elsewhere): only the door is tested against them. */
const DOOR_ONLY = [
  ['*', '/api/sessions/:id/input'], ['*', '/api/sessions/:id/config'], ['*', '/api/config/extra'], ['*', '/api/maintenance/anything'],
  // #764 (not merged when this was written): the Claude login renewal routes
  ['*', '/api/claude-account'], ['*', '/api/claude-account/switch'], ['*', '/api/claude-account/relogin'], ['*', '/api/claude-account/relogin/start'],
  ['*', '/api/claude-account/relogin/deliver'], ['*', '/api/claude-account/relogin/cancel'], ['*', '/api/claude-account/relogin/overview'],
  ['*', '/api/claude-account/relogin/renew'], ['*', '/api/claude-account/relogin/alert-check'], ['*', '/claude-logins'],
  // #797: the signed link's routes
  ['*', '/api/claude-account/relogin/link'], ['*', '/api/claude-account/relogin/link/verify'], ['*', '/api/claude-account/relogin/link-restart'],
  // any scoped-token route but GET self: a token never mints, lists or revokes over HTTP
  ['*', '/api/scoped-token'], ['*', '/api/scoped-token/'], ['*', '/api/scoped-token/mint'], ['*', '/api/scoped-token/revoke'],
  ['*', '/api/scoped-token/list'], ['*', '/api/scoped-token/self/x'], ['*', '/api/scoped-token/self/'],
  ['POST', '/api/scoped-token/self'], ['PUT', '/api/scoped-token/self'], ['PATCH', '/api/scoped-token/self'], ['DELETE', '/api/scoped-token/self'],
  ['HEAD', '/api/scoped-token/self'], ['OPTIONS', '/api/scoped-token/self'],
  ['*', `/api/scoped-token/${CARD}`],
];

test.describe('#769 no grant reaches further than its list', () => {
  const routes = serverRoutes();
  test('the walk sees the server (a broken parser would pass everything vacuously)', () => {
    expect(routes.length).toBeGreaterThan(150);
    for (const [, p] of NEVER) expect(routes.map((r) => r.pattern), p).toContain(p);
    for (const p of ['/api/mc/start-request', '/api/mc/message-request', '/api/mc/close-request', '/api/mc/start-request/:id', '/api/mc/message-request/:id', '/api/mc/close-request/:id', '/api/mc/ado-request', '/api/mc/ado-request/:id', '/api/mc/restart-request', '/api/mc/restart-request/:id', '/api/scoped-token/self']) {
      expect(routes.map((r) => r.pattern), p).toContain(p);
    }
    expect(Object.keys(EXPECTED).sort()).toEqual([...grants.GRANT_NAMES].sort());
  });
  for (const g of grants.GRANT_NAMES) {
    test(`grant "${g}" reaches exactly its expected routes, of every route the server has`, () => {
      const local = new Set(); const peer = new Set();
      for (const r of routes) {
        if (r.pattern.startsWith('/cluster/')) continue; // the proxy is judged through `peer` below
        for (const m of methodsOf(r.verb)) {
          if (passes(g, m, r.pattern)) local.add(`${m} ${r.pattern}`);
          if (passes(g, m, r.pattern, PEER)) peer.add(`${m} ${r.pattern}`);
        }
      }
      expect([...local].sort()).toEqual([...EXPECTED[g].local].sort());
      expect([...peer].sort()).toEqual([...EXPECTED[g].peer].sort());
    });
    test(`grant "${g}" reaches nothing on the never-list, by any method, local or through a peer`, () => {
      const hits = [];
      for (const [methods, pattern] of [...NEVER, ...DOOR_ONLY]) {
        for (const m of methods === '*' ? ALL_METHODS : [methods]) {
          if (passes(g, m, pattern)) hits.push(`${m} ${pattern}`);
          if (passes(g, m, pattern, PEER)) hits.push(`${m} ${PEER}${pattern}`);
        }
      }
      expect(hits).toEqual([]);
    });
  }
  test('the never-list is not vacuous: a route a grant DOES reach would be caught by the same check', () => {
    expect(passes('read', 'GET', '/api/usage-freeze')).toBe(true);
    expect(passes('bridge', 'POST', '/api/mc/start-request')).toBe(true);
    expect(passes('read', 'POST', '/api/mc/start-request')).toBe(false);
    expect(passes('bridge', 'POST', '/api/mc/start-request', PEER)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The server door, on the real test server.
// ---------------------------------------------------------------------------------------------------------

/** Raw request: the path is sent exactly as given (a WHATWG URL would fold `%2e%2e`). */
function rawRequest(method, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: rawPath, method, headers }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.setTimeout(8000, () => req.destroy(new Error('timeout'))); req.end();
  });
}

// express-ws accepts the handshake BEFORE auth runs, so a refusal is a close right after open.
function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    let settled = false; let grace = null;
    ws.on('open', () => { if (!settled) grace = setTimeout(() => { if (!settled) { settled = true; resolve({ ws, code: null }); } }, 600); });
    ws.on('close', (code) => { if (!settled) { settled = true; if (grace) clearTimeout(grace); resolve({ ws: null, code }); } });
    ws.on('error', () => {});
    setTimeout(() => { if (!settled) { settled = true; try { ws.terminate(); } catch { /* gone */ } reject(new Error('timeout')); } }, 6000);
  });
}

test.describe('#769 the server door, on the real test server', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(60000);
  const STORE_FILE = process.env.WT_SCOPED_TOKENS_FILE || '';
  let store; let readTok; let bridgeTok; let expiredTok; let bareTok; let full; let sid; let cookie;
  const mine = [];

  const mintTok = (label, gs, mutate) => {
    const t = store.load();
    const tok = rt.mint(t, label, gs);
    if (mutate) mutate(t[rt.hashOf(tok)]);
    store.save(t);
    mine.push(rt.idOf(rt.hashOf(tok)));
    return tok;
  };
  const bearer = (t) => ({ Authorization: `Bearer ${t}` });
  const body = (r) => JSON.parse(r.body);

  test.beforeAll(async () => {
    // Never mint into the production store: the suite redirects it (playwright.config.js).
    expect(path.basename(STORE_FILE)).toBe('scoped-tokens.test.json');
    store = rt.createStore(STORE_FILE);
    readTok = mintTok('spec-read', ['read']);
    bridgeTok = mintTok('spec-bridge', ['bridge']);
    expiredTok = mintTok('spec-expired', ['read'], (e) => { e.expires = Date.now() - 1000; });
    bareTok = mintTok('spec-bare', ['read'], (e) => { delete e.grants; });
    cookie = await authCtx();
    const r = await cookie.post('/api/auth/token', { data: { user: AUTH.user, password: AUTH.password, label: 'spec-769-full' } });
    expect(r.status()).toBe(200);
    full = (await r.json()).token;
    const s = await cookie.post('/api/sessions', { data: { cwd: process.env.TEMP || 'C:\\Windows\\Temp', name: `rt769-${process.pid}-${Date.now()}` } });
    expect(s.status()).toBe(200);
    sid = (await s.json()).id;
  });
  test.afterAll(async () => {
    try { await cookie.delete(`/api/sessions/${sid}`); } catch { /* gone */ }
    try { await cookie.delete(`/api/auth/tokens/${full}`); } catch { /* gone */ }
    try { const t = store.load(); for (const id of mine) rt.revokeById(t, id); store.save(t); } catch { /* best effort */ }
    try { await cookie.dispose(); } catch { /* gone */ }
  });

  test('allowed routes answer; the same token is refused (403, one fixed body) on everything else, with no side effect', async () => {
    for (const tok of [readTok, bridgeTok]) {
      for (const p of ['/api/sessions', '/api/cluster/sessions', '/api/usage-freeze', `/api/sessions/${sid}/recap`]) {
        expect((await rawRequest('GET', p, bearer(tok))).status, p).toBe(200);
      }
    }
    const n = (x) => (Array.isArray(x) ? x : x.sessions || []).length;
    const before = (await (await cookie.get('/api/sessions')).json());
    const refused = [
      ['POST', '/api/sessions'], ['GET', '/api/hostname'], ['GET', '/api/config'], ['PUT', '/api/config'],
      ['DELETE', `/api/sessions/${sid}`], ['PATCH', `/api/sessions/${sid}`], ['POST', `/api/sessions/${sid}/prompt`], ['POST', `/api/sessions/${sid}/close`],
      ['POST', `/api/sessions/${sid}/answer`], ['POST', `/api/sessions/${sid}/replace`], ['POST', '/api/exec'], ['GET', '/api/exec'], ['POST', '/api/restart'],
      ['GET', '/api/auth/tokens'], ['POST', '/api/cluster/register'], ['GET', '/api/leases'], ['POST', '/api/leases'],
      ['POST', `/api/supervisor/cards/${CARD}`], ['POST', '/api/mc/start'], ['POST', '/api/usage-freeze'], ['DELETE', '/api/usage-freeze'],
      ['POST', '/api/maintenance/prepare'], ['POST', '/api/scoped-token/self'], ['GET', '/api/scoped-token/mint'],
    ];
    for (const tok of [readTok, bridgeTok]) {
      for (const [m, p] of refused) {
        const r = await rawRequest(m, p, { ...bearer(tok), 'Content-Type': 'application/json' });
        expect(r.status, `${m} ${p}`).toBe(403);
        // the answer is fixed: it names no rule, no route, no grant
        expect(body(r), `${m} ${p}`).toEqual(DENIED);
        expect(r.body).not.toContain(p);
      }
    }
    // HEAD on a GET rule is refused too (no body to read, so the status is the whole answer)
    expect((await rawRequest('HEAD', '/api/sessions', bearer(readTok))).status).toBe(403);
    const after = (await (await cookie.get('/api/sessions')).json());
    expect(n(after)).toBe(n(before)); // the refused POST created nothing, the refused DELETE closed nothing
    // POST /api/auth/token sits ABOVE the gate and wants user+password in the body: a bearer, any bearer, buys nothing there
    const mint = await rawRequest('POST', '/api/auth/token', { ...bearer(readTok), 'Content-Type': 'application/json' });
    expect(mint.status).toBe(401);
    // positive control: the SAME refused requests with a full token are not 403
    expect((await rawRequest('GET', '/api/hostname', bearer(full))).status).toBe(200);
    expect((await rawRequest('GET', '/api/leases', bearer(full))).status).not.toBe(403);
  });

  test('dot segments and encoded slashes are refused at the door; an allowed shape passes it', async () => {
    for (const tok of [readTok, bridgeTok]) {
      for (const p of ['/cluster/%2e%2e/api/sessions', '/cluster/a%2Fb/api/sessions', '/cluster/../api/sessions', '/api/sessions%2F..%2Fexec', '/api//sessions', '/API/sessions', '/api/sessions/']) {
        const r = await rawRequest('GET', p, bearer(tok));
        expect(r.status, p).toBe(403);
      }
    }
    const r = await rawRequest('GET', `/cluster/${encodeURIComponent('https://no-such-peer.example')}/api/sessions`, bearer(readTok));
    // past the door: the cluster proxy answers (it has no token for a peer that does not exist, so it says 401 in ITS words)
    expect(r.status).toBe(401);
    expect(r.body).toContain('remote server');
  });

  test('the token learns its id, label, grants and expiry from the server, for every grant; nothing else does', async () => {
    const hashes = [];
    for (const g of grants.GRANT_NAMES) {
      const tok = mintTok(`spec-self-${g}`, [g]);
      const self = await rawRequest('GET', '/api/scoped-token/self', bearer(tok));
      expect(self.status, g).toBe(200);
      const id = rt.idOf(rt.hashOf(tok));
      expect(body(self), g).toEqual({ id, label: `spec-self-${g}`, grants: [g], expires: expect.any(Number) });
      expect(id).toMatch(/^[0-9a-f]{12}$/);
      expect(body(self).expires).toBeGreaterThan(Date.now() + 89 * rt.DAY_MS);
      expect(self.body).not.toContain(rt.hashOf(tok));
      expect(self.body).not.toContain(tok);
      hashes.push(rt.hashOf(tok));
    }
    expect(grants.GRANT_NAMES).toEqual(expect.arrayContaining(['read', 'bridge']));
    expect((await rawRequest('GET', '/api/scoped-token/self', bearer(full))).status).toBe(404);
    expect((await cookie.get('/api/scoped-token/self')).status()).toBe(404);
    for (const p of ['/api/scoped-token/self', '/api/sessions', '/api/cluster/sessions']) {
      const r = await rawRequest('GET', p, bearer(bareTok));
      expect(r.status, p).toBe(403);
      expect(body(r)).toEqual(DENIED);
    }
  });

  test('401 for no token, a query-string token, an unknown, an expired, a revoked and a malformed one', async () => {
    expect((await rawRequest('GET', '/api/sessions')).status).toBe(401);
    expect((await rawRequest('GET', `/api/sessions?token=${readTok}`)).status).toBe(401);
    expect((await rawRequest('GET', `/api/sessions?token=${bridgeTok}`)).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(`${rt.PREFIX}${'A'.repeat(43)}`))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(expiredTok))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(readTok.slice(0, -2)))).status).toBe(401);
    expect((await rawRequest('GET', '/api/sessions', bearer(rt.hashOf(readTok)))).status).toBe(401); // the stored hash is no credential
    expect((await rawRequest('GET', '/api/sessions', bearer(`${rt.PREFIX}`))).status).toBe(401);
    const extra = mintTok('spec-revoked', ['read']);
    expect((await rawRequest('GET', '/api/sessions', bearer(extra))).status).toBe(200);
    const t = store.load(); rt.revokeById(t, rt.idOf(rt.hashOf(extra))); store.save(t);
    expect((await rawRequest('GET', '/api/sessions', bearer(extra))).status).toBe(401);
  });

  test('a bad scoped header never falls through: a valid full ?token= beside it is still 401', async () => {
    for (const bad of [`${rt.PREFIX}${'A'.repeat(43)}`, expiredTok, `${rt.PREFIX}x`]) {
      expect((await rawRequest('GET', `/api/sessions?token=${encodeURIComponent(full)}`, bearer(bad))).status, bad.slice(0, 8)).toBe(401);
    }
    // positive control: the same query token with no scoped header authenticates
    expect((await rawRequest('GET', `/api/sessions?token=${encodeURIComponent(full)}`)).status).toBe(200);
    // and a refused scoped route is 403, not rescued by the query token either
    expect((await rawRequest('GET', `/api/hostname?token=${encodeURIComponent(full)}`, bearer(readTok))).status).toBe(403);
  });

  test('the CLI is live with no restart: create -> 200, revoke --id -> 401; two tokens of one label are revoked one at a time', async () => {
    const dir = scratchDir();
    try {
      const make = (name) => {
        const out = path.join(dir, `${name}.txt`);
        const r = cli(['create', '--label', 'spec-cli', '--grant', 'bridge', '--days', '30', '--out', out], STORE_FILE);
        expect(r.status, r.stderr).toBe(0);
        const m = /created token ([0-9a-f]{12}) "spec-cli"/.exec(r.stdout);
        expect(m, r.stdout).toBeTruthy();
        mine.push(m[1]);
        return { id: m[1], token: fs.readFileSync(out, 'utf8') };
      };
      const first = make('first');
      expect((await rawRequest('GET', '/api/sessions', bearer(first.token))).status).toBe(200);
      const second = make('second'); // a renewal: the same label, both live in between
      expect(second.id).not.toBe(first.id);
      expect((await rawRequest('GET', '/api/sessions', bearer(second.token))).status).toBe(200);
      const self = body(await rawRequest('GET', '/api/scoped-token/self', bearer(first.token)));
      expect(self).toMatchObject({ id: first.id, label: 'spec-cli', grants: ['bridge'] });
      expect(Math.round((self.expires - Date.now()) / rt.DAY_MS)).toBe(30);
      const rev = cli(['revoke', '--id', first.id], STORE_FILE);
      expect(rev.status, rev.stderr).toBe(0);
      expect((await rawRequest('GET', '/api/sessions', bearer(first.token))).status).toBe(401);
      expect((await rawRequest('GET', '/api/sessions', bearer(second.token))).status).toBe(200); // the renewal bug: it used to go with the old one
      expect(cli(['revoke', '--id', second.id], STORE_FILE).status).toBe(0);
      expect((await rawRequest('GET', '/api/sessions', bearer(second.token))).status).toBe(401);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a corrupt, wrong-shaped or missing store makes every scoped call 401 while a full bearer and the cookie still answer', async () => {
    const original = fs.readFileSync(STORE_FILE);
    try {
      // positive control: with the real store both scoped tokens work
      expect((await rawRequest('GET', '/api/sessions', bearer(readTok))).status).toBe(200);
      for (const broken of ['{not json', '[1]', 'null', '', '"text"']) {
        fs.writeFileSync(STORE_FILE, broken);
        for (const tok of [readTok, bridgeTok]) expect((await rawRequest('GET', '/api/sessions', bearer(tok))).status, JSON.stringify(broken)).toBe(401);
        expect((await rawRequest('GET', '/api/sessions', bearer(full))).status, JSON.stringify(broken)).toBe(200);
        expect((await cookie.get('/api/sessions')).status(), JSON.stringify(broken)).toBe(200);
      }
      fs.rmSync(STORE_FILE);
      expect((await rawRequest('GET', '/api/sessions', bearer(readTok))).status).toBe(401);
      expect((await rawRequest('GET', '/api/sessions', bearer(full))).status).toBe(200);
      expect((await cookie.get('/api/sessions')).status()).toBe(200);
    } finally {
      fs.writeFileSync(STORE_FILE, original);
    }
    expect((await rawRequest('GET', '/api/sessions', bearer(readTok))).status).toBe(200); // restored
  });

  test('a bridge token passes the door on the request routes (the route answers, not the door); a read token and a peer path do not', async () => {
    const json = { 'Content-Type': 'application/json' };
    for (const p of ['/api/mc/start-request', '/api/mc/message-request', '/api/mc/close-request', '/api/mc/ado-request', '/api/mc/restart-request']) {
      // an empty body is refused by the route itself (4xx), so no card is filed on the suite server
      const r = await rawRequest('POST', p, { ...bearer(bridgeTok), ...json });
      expect([401, 403], p).not.toContain(r.status);
      expect(r.status, p).toBeGreaterThanOrEqual(400);
      expect(r.status, p).toBeLessThan(500);
      expect((await rawRequest('POST', p, { ...bearer(readTok), ...json })).status, `read ${p}`).toBe(403);
      expect((await rawRequest('POST', `${p}?x=1`, { ...bearer(bridgeTok), ...json })).status, `?x=1 ${p}`).toBe(403);
      expect((await rawRequest('GET', p, bearer(bridgeTok))).status, `GET ${p}`).toBe(403);
      expect((await rawRequest('PUT', p, { ...bearer(bridgeTok), ...json })).status, `PUT ${p}`).toBe(403);
      expect((await rawRequest('POST', `/cluster/${encodeURIComponent('https://peer.example:8443')}${p}`, { ...bearer(bridgeTok), ...json })).status, `peer ${p}`).toBe(403);
    }
    for (const kind of ['start', 'message', 'close']) {
      const ok = await rawRequest('GET', `/api/mc/${kind}-request/${CARD}`, bearer(bridgeTok));
      expect([401, 403], kind).not.toContain(ok.status);
      expect((await rawRequest('GET', `/api/mc/${kind}-request/${CARD}`, bearer(readTok))).status, `read ${kind}`).toBe(403);
      expect((await rawRequest('GET', `/api/mc/${kind}-request/${UUID}`, bearer(bridgeTok))).status, `uuid ${kind}`).toBe(403);
      expect((await rawRequest('GET', `/api/mc/${kind}-request/${CARD}/`, bearer(bridgeTok))).status, `slash ${kind}`).toBe(403);
    }
    // the same token is still refused where a request could do harm: the owner's decision route, and a direct start
    expect((await rawRequest('POST', `/api/supervisor/cards/${CARD}`, { ...bearer(bridgeTok), ...json })).status).toBe(403);
    expect((await rawRequest('POST', '/api/mc/start', { ...bearer(bridgeTok), ...json })).status).toBe(403);
  });

  test('the token is NOT a WebSocket login (?token=), and cannot sign a direct-terminal token (dt)', async () => {
    const enc = encodeURIComponent;
    // positive controls first: a full token and a dt signed with it DO connect
    const okTok = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?token=${enc(full)}`);
    expect(okTok.ws).toBeTruthy(); okTok.ws.close();
    const okDt = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?dt=${enc(mintDirectToken(full, { sid, user: AUTH.user, ttlMs: 30000 }))}`);
    expect(okDt.ws).toBeTruthy(); okDt.ws.close();
    // the same requests with a scoped token, of either grant, are refused
    for (const tok of [readTok, bridgeTok]) {
      const badTok = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?token=${enc(tok)}`);
      expect(badTok.ws).toBeNull();
      const forged = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?dt=${enc(mintDirectToken(tok, { sid, user: AUTH.user, ttlMs: 30000 }))}`);
      expect(forged.ws).toBeNull();
      // and the hash, which is what a stolen copy of the store file would hold, forges nothing either
      const forgedHash = await openWs(`ws://127.0.0.1:${PORT}/ws/${enc(sid)}?dt=${enc(mintDirectToken(rt.hashOf(tok), { sid, user: AUTH.user, ttlMs: 30000 }))}`);
      expect(forgedHash.ws).toBeNull();
    }
  });
});

// What a granted route ANSWERS matters as much as which routes are granted: the cluster view
// carries a direct-terminal token for a `directConnect` peer (#20), and that token types.
test.describe('#769 through the cluster: a peer, as a scoped token sees it', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(90000);
  const CFG_FILE = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.test.json');
  const TOK_FILE = process.env.WT_CLUSTER_TOKENS_FILE || path.join(__dirname, '..', 'cluster-tokens.test.json');
  const STORE_FILE = process.env.WT_SCOPED_TOKENS_FILE || '';
  const PEER_TOKEN = crypto.randomBytes(32).toString('hex');
  const PEER_SID = 'cccccccc-3333-4333-8333-333333333333';
  const LIVE_CONFIG_MS = 5600;
  const seen = [];
  let peer; let PEER_URL; let cfgBefore; let store; let readTok; let bridgeTok; let cookie; let full; let fullAuth;
  const mine = [];

  test.beforeAll(async () => {
    expect(path.basename(STORE_FILE)).toBe('scoped-tokens.test.json');
    peer = http.createServer((req, res) => {
      seen.push(req.url);
      const send = (code, payload) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (req.url === '/api/sessions') return send(200, [{ id: PEER_SID, name: 'peer-row', status: 'idle', lastActivity: Date.now() }]);
      if (req.url === '/api/version') return send(200, { version: '0.0.0', hash: 'fake', capabilities: [] });
      return send(200, { ok: true });
    });
    await new Promise((r) => peer.listen(0, '127.0.0.1', () => r(undefined)));
    PEER_URL = `http://127.0.0.1:${/** @type {any} */ (peer.address()).port}`;
    store = rt.createStore(STORE_FILE);
    const t = store.load();
    readTok = rt.mint(t, 'spec-cluster', ['read']); bridgeTok = rt.mint(t, 'spec-cluster-bridge', ['bridge']);
    mine.push(rt.idOf(rt.hashOf(readTok)), rt.idOf(rt.hashOf(bridgeTok)));
    store.save(t);
    cookie = await authCtx();
    const r = await cookie.post('/api/auth/token', { data: { user: AUTH.user, password: AUTH.password, label: 'spec-769-cluster' } });
    full = (await r.json()).token;
    fullAuth = { Authorization: `Bearer ${full}` };
    let tokens = {};
    try { tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); } catch { /* first to need it */ }
    tokens[PEER_URL] = { token: PEER_TOKEN, name: 'directpeer', authenticated: Date.now() };
    fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2));
    cfgBefore = fs.existsSync(CFG_FILE) ? fs.readFileSync(CFG_FILE, 'utf8') : null;
    fs.writeFileSync(CFG_FILE, JSON.stringify({ ...(cfgBefore ? JSON.parse(cfgBefore) : {}), cluster: [{ name: 'directpeer', url: PEER_URL, directConnect: true }] }, null, 2));
    await new Promise((res) => setTimeout(res, LIVE_CONFIG_MS));
  });
  test.afterAll(async () => {
    await restoreTestConfig(CFG_FILE, cfgBefore, LIVE_CONFIG_MS);
    try { const tokens = JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); delete tokens[PEER_URL]; fs.writeFileSync(TOK_FILE, JSON.stringify(tokens, null, 2)); } catch { /* gone */ }
    try { const t = store.load(); for (const id of mine) rt.revokeById(t, id); store.save(t); } catch { /* best effort */ }
    try { await cookie.delete(`/api/auth/tokens/${full}`); } catch { /* gone */ }
    try { await cookie.dispose(); } catch { /* gone */ }
    await new Promise((r) => peer.close(r));
  });

  const peerRow = async (headers) => {
    const r = await rawRequest('GET', '/api/cluster/sessions', headers);
    expect(r.status).toBe(200);
    return { body: r.body, row: JSON.parse(r.body).sessions.find((s) => s.id === PEER_SID) };
  };

  test('a scoped token (read or bridge) gets the peer rows without the direct-terminal token; a full one still has it', async () => {
    const before = await peerRow(fullAuth);
    expect(before.row.directToken).toBeTruthy();   // positive control: this peer does mint
    for (const tok of [readTok, bridgeTok]) {
      const scoped = await peerRow({ Authorization: `Bearer ${tok}` });
      expect(scoped.row.name).toBe('peer-row');
      expect(scoped.row).not.toHaveProperty('directToken');
      expect(scoped.row).not.toHaveProperty('directUrl');
      expect(scoped.body).not.toMatch(/directToken|directUrl|[?&]dt=/);
      // the cached answer is shared: what a scoped caller was not given is still there for a full one
      expect((await peerRow(fullAuth)).row.directToken).toBeTruthy();
    }
  });

  // clusterReqUser read the user name out of the session cookie WITHOUT checking its signature, and the cluster
  // view is cached per that name. A scoped caller can send any cookie it likes (a forged one fails the cookie
  // branch, then the request goes on to the scoped branch), so each new name was a cache miss: a whole fan-out
  // to every peer and a whole cluster view kept per name. Only a VERIFIED cookie (mode 'cookie') names the user.
  test('forged cookie names do not choose the cache key: a scoped (or full bearer) caller costs the peer ONE read, not one per name', async () => {
    const forged = (i) => `wt_session=${Buffer.from(`forged${i}:x`).toString('base64')}.y`;
    const peerReads = async (headersFor, n) => {
      await new Promise((res) => setTimeout(res, 2000)); // past the 1.5 s cache, so the next read computes
      seen.length = 0;
      for (let i = 0; i < n; i += 1) expect((await rawRequest('GET', '/api/cluster/sessions', headersFor(i))).status).toBe(200);
      return seen.filter((u) => u === '/api/sessions').length;
    };
    // positive control: one request after expiry reaches the peer once, so the counter counts
    expect(await peerReads(() => ({ Authorization: `Bearer ${readTok}` }), 1)).toBe(1);
    for (const [who, auth] of [['scoped read', { Authorization: `Bearer ${readTok}` }], ['scoped bridge', { Authorization: `Bearer ${bridgeTok}` }], ['full bearer', fullAuth]]) {
      const hits = await peerReads((i) => ({ ...auth, Cookie: forged(i) }), 8);
      expect(hits, `${who}: 8 requests, 8 forged names`).toBeLessThanOrEqual(2); // 1; 2 if the 1.5 s cache rolled over mid-burst
    }
  });

  test('no granted route answers with a credential', async () => {
    const enc = encodeURIComponent(PEER_URL);
    const secrets = [PEER_TOKEN, full, readTok, bridgeTok, readHookToken()].filter(Boolean);
    expect(secrets.length).toBe(5);
    for (const tok of [readTok, bridgeTok]) {
      for (const p of ['/api/cluster/sessions', '/api/usage-freeze', '/api/scoped-token/self', '/api/sessions',
        `/cluster/${enc}/api/sessions`, `/cluster/${enc}/api/sessions/${PEER_SID}/recap`]) {
        const r = await rawRequest('GET', p, { Authorization: `Bearer ${tok}` });
        expect(r.status, p).toBe(200);
        for (const s of secrets) expect(r.body.includes(s), p).toBe(false);
        expect(r.body, p).not.toMatch(/directToken|directUrl|[?&]dt=/);
      }
    }
  });

  // The query rules (forwarded byte for byte, a credential in it stops here) are tests/cluster-proxy-query.spec.js
  // (#678), one owner. What is added here is the CALLER: a scoped token goes through the same proxy.
  test('a scoped caller\'s query reaches the peer as asked', async () => {
    const base = `/cluster/${encodeURIComponent(PEER_URL)}/api/sessions/${PEER_SID}`;
    const read = { Authorization: `Bearer ${readTok}` };
    for (const tail of ['scrollback?offset=5&limit=7', 'transcript?limit=3&before=ab%3D1']) {
      seen.length = 0;
      expect((await rawRequest('GET', `${base}/${tail}`, read)).status, tail).toBe(200);
      expect(seen.filter((u) => u.startsWith(`/api/sessions/${PEER_SID}`)), tail).toEqual([`/api/sessions/${PEER_SID}/${tail}`]);
    }
  });

  test('a request is not relayed: a bridge token through the proxy is refused before the peer sees it', async () => {
    const base = `/cluster/${encodeURIComponent(PEER_URL)}/api/mc`;
    seen.length = 0;
    for (const p of ['/start-request', '/message-request', '/close-request', '/ado-request', '/restart-request']) {
      const r = await rawRequest('POST', `${base}${p}`, { Authorization: `Bearer ${bridgeTok}`, 'Content-Type': 'application/json' });
      expect(r.status, p).toBe(403);
    }
    expect((await rawRequest('GET', `${base}/start-request/${CARD}`, { Authorization: `Bearer ${bridgeTok}` })).status).toBe(403);
    expect((await rawRequest('GET', `${base}/close-request/${CARD}`, { Authorization: `Bearer ${bridgeTok}` })).status).toBe(403);
    expect((await rawRequest('GET', `${base}/ado-request/${CARD}`, { Authorization: `Bearer ${bridgeTok}` })).status).toBe(403);
    expect(seen.filter((u) => u.includes('-request'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The CLI, run for real against a scratch store.
// ---------------------------------------------------------------------------------------------------------
test.describe('#769 scripts/wt-scoped-token.js', () => {
  let dir; let file; let out;
  test.beforeEach(() => { dir = scratchDir(); file = path.join(dir, 'scoped-tokens.json'); out = path.join(dir, 'token.txt'); });
  test.afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const create = (extra = []) => cli(['create', '--label', 'cli-spec', '--grant', 'read', '--out', out, ...extra], file);
  const leaks = (r) => `${r.stdout}\n${r.stderr}`.match(/wts_|[0-9a-f]{64}/);

  test('create writes the token to --out only; list shows the same id; stdout and stderr never carry a token or a hash', () => {
    const r = create();
    expect(r.status, r.stderr).toBe(0);
    expect(leaks(r)).toBeNull();
    const token = fs.readFileSync(out, 'utf8');
    expect(token).toMatch(rt.TOKEN_SHAPE);
    const id = /created token ([0-9a-f]{12}) /.exec(r.stdout)[1];
    expect(id).toBe(rt.idOf(rt.hashOf(token)));
    expect(r.stdout).toContain('expires in 90 days');
    const list = cli(['list'], file);
    expect(list.status).toBe(0);
    expect(leaks(list)).toBeNull();
    expect(list.stdout).toMatch(new RegExp(`^${id}\\tcli-spec\\tread\\texpires in 90 days$`, 'm'));
    expect(fs.readFileSync(file, 'utf8')).not.toContain(token);
  });

  test('create --grant bridge --days 180 is accepted, and a store that never held a token lists none', () => {
    expect(cli(['list'], file).stdout).toContain('no scoped tokens');
    const r = cli(['create', '--label', 'b', '--grant', 'bridge', '--days', '180', '--out', out], file);
    expect(r.status, r.stderr).toBe(0);
    expect(cli(['list'], file).stdout).toMatch(/\tb\tbridge\texpires in 180 days/);
    expect(cli(['create', '--label', 'b', '--grant', 'bridge', '--days', '1', '--out', path.join(dir, 'one.txt')], file).status).toBe(0);
  });

  test('--days that is not a whole number from 1 to 180 exits 2 and writes nothing', () => {
    for (const bad of ['0', '181', '1.5', '-1', 'abc', '', '30d', '1e2', '0x10']) {
      const r = create(['--days', bad]);
      expect(r.status, `--days ${bad}\n${r.stderr}`).toBe(2);
      expect(fs.existsSync(out), bad).toBe(false);
      expect(fs.existsSync(file), bad).toBe(false);
      expect(leaks(r)).toBeNull();
    }
  });

  test('create needs a label, a known grant and --out; an unknown grant is refused and nothing is written', () => {
    expect(cli(['create', '--grant', 'read', '--out', out], file).status).toBe(2);
    expect(cli(['create', '--label', 'x', '--out', out], file).status).toBe(2);
    expect(cli(['create', '--label', 'x', '--grant', 'read'], file).status).toBe(2);
    const r = cli(['create', '--label', 'x', '--grant', 'admin', '--out', out], file);
    expect(r.status).toBe(1);
    expect(fs.existsSync(out) || fs.existsSync(file)).toBe(false);
    expect(cli([], file).status).toBe(2);
    expect(cli(['frobnicate'], file).status).toBe(2);
  });

  test('a bridge token says it renews by itself; --no-renew and `renew --id` change that, one token at a time', () => {
    const make = (label, grant, ...extra) => cli(['create', '--label', label, '--grant', grant, '--out', path.join(dir, `${label}.txt`), ...extra], file).stdout;
    expect(make('b', 'bridge')).toContain('and renews by itself while it is used');
    expect(make('n', 'bridge', '--no-renew')).not.toContain('renews');
    expect(make('r', 'read')).not.toContain('renews');
    const rows = () => Object.fromEntries(cli(['list'], file).stdout.trim().split('\n').map((l) => [l.split('\t')[1], l]));
    expect(Object.entries(rows()).filter(([, l]) => l.includes('renews by itself')).map(([k]) => k)).toEqual(['b']);
    const id = rows().r.split('\t')[0];
    expect(cli(['renew', '--id', id, 'on'], file).status).toBe(0);
    expect(rows().r).toContain('renews by itself');
    expect(cli(['renew', '--id', id, 'off'], file).status).toBe(0);
    expect(rows().r).not.toContain('renews by itself');
    const before = fs.readFileSync(file, 'utf8');
    expect(cli(['renew', '--id', '0123456789ab', 'on'], file).status).toBe(1);
    for (const bad of [['--id', id], ['--id', id, 'on', 'off'], ['on']]) expect(cli(['renew', ...bad], file).status, bad.join(' ')).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('revoke --id with no match exits 1 and the store file is byte-for-byte unchanged', () => {
    expect(create().status).toBe(0);
    const before = fs.readFileSync(file);
    for (const id of ['0'.repeat(12), 'abc', 'ABCDEF012345', rt.hashOf('x')]) {
      const r = cli(['revoke', '--id', id], file);
      expect(r.status, id).toBe(1);
      expect(fs.readFileSync(file).equals(before), id).toBe(true);
    }
  });

  test('revoke --label exits 2 with a pointer to list, and changes nothing', () => {
    expect(create().status).toBe(0);
    const before = fs.readFileSync(file);
    for (const args of [['revoke', '--label', 'cli-spec'], ['revoke', '--label', 'cli-spec', '--id', '0'.repeat(12)], ['revoke']]) {
      const r = cli(args, file);
      expect(r.status, args.join(' ')).toBe(2);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
    }
    expect(cli(['revoke', '--label', 'cli-spec'], file).stderr).toContain('list');
  });

  test('revoke --id removes exactly that token', () => {
    expect(create().status).toBe(0);
    const first = rt.idOf(rt.hashOf(fs.readFileSync(out, 'utf8')));
    const out2 = path.join(dir, 'second.txt');
    expect(cli(['create', '--label', 'cli-spec', '--grant', 'read', '--out', out2], file).status).toBe(0);
    const second = rt.idOf(rt.hashOf(fs.readFileSync(out2, 'utf8')));
    const r = cli(['revoke', '--id', first], file);
    expect(r.status, r.stderr).toBe(0);
    const left = rt.list(JSON.parse(fs.readFileSync(file, 'utf8'))).map((x) => x.id);
    expect(left).toEqual([second]);
  });

  // The #264 pattern (CLAUDE.md: a write must first prove it could read): the server's gate reads an
  // unreadable store as EMPTY (fails closed), but the CLI must never write over it - `create` would
  // mint into `{}` and `save()` would rename that over the file, losing every other token.
  const UNREADABLE = {
    'corrupt JSON (a trailing comma)': (f) => fs.writeFileSync(f, '{"a": {"label": "x",}}'),
    'a JSON array': (f) => fs.writeFileSync(f, '[]'),
    'a JSON string': (f) => fs.writeFileSync(f, '"just text"'),
    'null': (f) => fs.writeFileSync(f, 'null'),
    'an empty file (a power cut zero-fills)': (f) => fs.writeFileSync(f, ''),
    'a read error (the path is a folder)': (f) => fs.mkdirSync(f),
  };
  const bytesOf = (f) => (fs.statSync(f).isDirectory() ? 'DIR' : fs.readFileSync(f).toString('hex'));
  for (const [what, make] of Object.entries(UNREADABLE)) {
    test(`a store that is ${what}: create, revoke and list REFUSE (exit 1, file untouched, "unreadable", no token written, nothing leaked)`, () => {
      make(file);
      const before = bytesOf(file);
      const r = create();
      expect(r.status, `create\n${r.stdout}\n${r.stderr}`).toBe(1);
      expect(r.stderr).toMatch(/unreadable/i);
      expect(fs.existsSync(out)).toBe(false); // no plaintext of a token that was never registered
      expect(bytesOf(file)).toBe(before);
      expect(leaks(r)).toBeNull();
      const rv = cli(['revoke', '--id', '0'.repeat(12)], file);
      expect(rv.status, `revoke\n${rv.stdout}\n${rv.stderr}`).toBe(1);
      expect(rv.stderr).toMatch(/unreadable/i);
      expect(`${rv.stdout}${rv.stderr}`).not.toMatch(/no token with id/);
      expect(bytesOf(file)).toBe(before);
      const ls = cli(['list'], file);
      expect(ls.status, `list\n${ls.stdout}\n${ls.stderr}`).toBe(1);
      expect(ls.stderr).toMatch(/unreadable/i);
      expect(`${ls.stdout}${ls.stderr}`).not.toMatch(/no scoped tokens/);
      expect(bytesOf(file)).toBe(before);
      const en = cli(['enroll', '--hash', 'a'.repeat(64), '--label', 'cli-spec', '--grant', 'read'], file);
      expect(en.status, `enroll\n${en.stdout}\n${en.stderr}`).toBe(1);
      expect(JSON.parse(en.stdout)).toMatchObject({ verb: 'enroll', ok: false, reason: expect.stringMatching(/unreadable/) });
      expect(bytesOf(file)).toBe(before);
    });
  }

  // #846: a token made elsewhere is registered by its hash.
  const enroll = (hash, extra = ['--label', 'cli-spec', '--grant', 'bridge'], f = file) => {
    const r = cli(['enroll', ...(hash === undefined ? [] : ['--hash', hash]), ...extra], f);
    return { ...r, json: JSON.parse(r.stdout.trim()) };
  };
  const newHash = () => crypto.randomBytes(32).toString('hex');

  test('#846 enroll: registers the hash, answers one JSON line, and the token made from it verifies', () => {
    const token = `wts_${crypto.randomBytes(32).toString('base64url')}`;
    const r = enroll(rt.hashOf(token));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    expect(r.json).toEqual({ verb: 'enroll', ok: true, id: rt.idOf(rt.hashOf(token)), expires: expect.any(Number), created: true });
    expect(rt.verify(JSON.parse(fs.readFileSync(file, 'utf8')), token)).toMatchObject({ grants: ['bridge'], label: 'cli-spec' });
    expect(r.stdout).not.toContain(rt.hashOf(token));
  });

  test('#846 enroll: bad input exits 2 with a JSON line (never the usage text) and the store stays byte-identical', () => {
    expect(create().status).toBe(0);
    const before = fs.readFileSync(file);
    const token = `wts_${crypto.randomBytes(32).toString('base64url')}`;
    const good = newHash();
    const cases = [
      [good.toUpperCase()], [good.slice(1)], [token], [undefined],
      [good, ['--label', 'bad\nlabel', '--grant', 'bridge']], [good, ['--grant', 'bridge']],
      [good, ['--label', 'x', '--grant', 'admin']], [good, ['--label', 'x']],
      [good, ['--label', 'x', '--grant', 'bridge', '--days', '181']], [good, ['--label', 'x', '--grant', 'bridge', '--days', '1.5']],
    ];
    for (const [hash, extra] of cases) {
      const r = enroll(hash, extra);
      expect(r.status, `${hash} ${extra}`).toBe(2);
      expect(r.json).toMatchObject({ verb: 'enroll', ok: false });
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/usage: wt-scoped-token|wts_[A-Za-z0-9]{8}/);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
    }
  });

  test('#846 enroll: the same hash again is ok, created:false, and its expiry is NOT extended', () => {
    const hash = newHash();
    expect(enroll(hash, ['--label', 'cli-spec', '--grant', 'bridge', '--days', '5']).status).toBe(0);
    const before = fs.readFileSync(file);
    const again = enroll(hash);
    expect(again.status, again.stderr).toBe(0);
    expect(again.json).toMatchObject({ ok: true, created: false, id: rt.idOf(hash), expires: JSON.parse(before.toString())[hash].expires });
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  test('#846 enroll: that hash with another label or grant, or expired, and another entry with the same id, are refused', () => {
    const hash = newHash();
    expect(enroll(hash).status).toBe(0);
    const refusedAndUntouched = (h, extra) => {
      const before = fs.readFileSync(file);
      const r = enroll(h, extra);
      expect(r.status, JSON.stringify(r.json)).toBe(1);
      expect(r.json.ok).toBe(false);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
    };
    refusedAndUntouched(hash, ['--label', 'another', '--grant', 'bridge']);
    refusedAndUntouched(hash, ['--label', 'cli-spec', '--grant', 'read']);
    refusedAndUntouched(hash, ['--label', 'cli-spec', '--grant', 'bridge', '--grant', 'read']);
    refusedAndUntouched(`${hash.slice(0, 12)}${'0'.repeat(52)}`);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    store[hash].expires = Date.now() - 1000;
    fs.writeFileSync(file, JSON.stringify(store));
    refusedAndUntouched(hash);
  });

  test('#846 enroll: a store that cannot be written says so (ok:false, exit 1)', () => {
    const r = enroll(newHash(), undefined, path.join(dir, 'missing-folder', 'scoped-tokens.json'));
    expect(r.status).toBe(1);
    expect(r.json).toMatchObject({ ok: false, reason: expect.stringMatching(/could not be written/) });
  });

  test('a store that is ABSENT is fine: list says none, create makes it, and one that holds {} is fine too', () => {
    expect(fs.existsSync(file)).toBe(false);
    const ls = cli(['list'], file);
    expect(ls.status, ls.stderr).toBe(0);
    expect(ls.stdout).toContain('no scoped tokens');
    expect(create().status).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
    fs.writeFileSync(file, '{}');
    expect(cli(['list'], file).status).toBe(0);
    expect(cli(['create', '--label', 'again', '--grant', 'read', '--out', path.join(dir, 'again.txt')], file).status).toBe(0);
  });

  test('a store that cannot be WRITTEN: create exits 1, says so, and removes the --out file it just made (a token that was never registered)', () => {
    const noDir = path.join(dir, 'missing-folder', 'scoped-tokens.json'); // absent reads as empty; the save then fails
    const r = cli(['create', '--label', 'cli-spec', '--grant', 'read', '--out', out], noDir);
    expect(r.status, r.stderr).toBe(1);
    expect(fs.existsSync(out)).toBe(false);
    expect(r.stderr).toMatch(/removed/i);
    expect(leaks(r)).toBeNull();
    // so a retry is not blocked by a leftover file
    expect(cli(['create', '--label', 'cli-spec', '--grant', 'read', '--out', out], file).status).toBe(0);
  });

  test('--out onto an existing file is refused (exit 1), that file is untouched, and the store is NOT changed', () => {
    fs.writeFileSync(out, 'keep me');
    const r = create();
    expect(r.status).toBe(1);
    expect(fs.readFileSync(out, 'utf8')).toBe('keep me');
    expect(fs.existsSync(file)).toBe(false); // the token file is written first, so a refusal leaves no half-made token in the store
    expect(leaks(r)).toBeNull();
    // and with a store that already holds a token, its bytes stay
    const out2 = path.join(dir, 'other.txt');
    expect(cli(['create', '--label', 'first', '--grant', 'read', '--out', out2], file).status).toBe(0);
    const before = fs.readFileSync(file);
    expect(create().status).toBe(1);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
// One reader.
// ---------------------------------------------------------------------------------------------------------
test.describe('#769 one reader: nothing but the auth gate opens the scoped-token store', () => {
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test-results', 'playwright-report', 'ai-terminal'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out); else if (/\.(js|ps1|vbs)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  test('server.js reads the store in exactly one place, and no other source names it', () => {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    expect(server.split('scopedTokenStore.load(').length - 1).toBe(1);
    expect(server.split('scopedTokensLib.verify(').length - 1).toBe(1);
    const allow = new Set(['server.js', 'lib/scoped-tokens.js', 'scripts/wt-scoped-token.js', 'scripts/reset-test-run-files.js', 'playwright.config.js',
      'tests/supervisor-rig.js', 'tests/mc-request-rig.js', 'tests/wt-scoped-token.spec.js', 'tests/wt-scoped-token-renew.spec.js', 'tests/wt-scoped-token-requests.spec.js', 'tests/api-tokens-isolation.spec.js',
      'tests/duet-bridge-cli.spec.js',
      // #975 mints one into its rig's store, to prove /api/cloud refuses it
      'tests/cloud-sessions.spec.js']);
    const hits = walk(ROOT).map((f) => path.relative(ROOT, f).replace(/\\/g, '/')).filter((rel) => {
      if (allow.has(rel)) return false;
      // code only: a comment may NAME lib/scoped-tokens.js; nothing else may require it or read the store
      return /require\([^)]*scoped-tokens|scopedTokensLib|scopedTokenStore|WT_SCOPED_TOKENS_FILE/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    });
    expect(hits).toEqual([]);
    // positive control: the allow list is real (the walk does find the files it allows)
    expect(walk(ROOT).map((f) => path.relative(ROOT, f).replace(/\\/g, '/'))).toEqual(expect.arrayContaining(['lib/scoped-tokens.js', 'scripts/wt-scoped-token.js']));
  });
  test('no server code mints, registers or revokes: only the CLI does', () => {
    expect(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8')).not.toMatch(/scopedTokensLib\.(mint|register|revoke)|scopedTokenStore\.save/);
  });
  test('#846: only the store (to mint) and the bridge kit (to enrol) ever make a token', () => {
    const makers = walk(ROOT).map((f) => path.relative(ROOT, f).replace(/\\/g, '/'))
      // lib/peer-tokens.js has a maker of the same name for a full API token, which is no scoped token
      .filter((rel) => !rel.startsWith('tests/') && rel !== 'lib/peer-tokens.js' && /\bnewTokenString\b/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
    expect(fs.readFileSync(path.join(ROOT, 'lib', 'peer-tokens.js'), 'utf8')).not.toContain('wt-grants');
    expect(makers.sort()).toEqual(['lib/scoped-tokens.js', 'lib/wt-grants.js', 'scripts/duet-bridge.js']); // lib/wt-grants.js defines it
  });
  test('the worker, the supervisor and every other process never load the store or the grants', () => {
    for (const f of ['pty-worker.js', 'monitor.js', 'lib/worker-client.js', 'lib/ipc.js']) {
      expect(fs.readFileSync(path.join(ROOT, f), 'utf8'), f).not.toMatch(/scoped-tokens|wt-grants/);
    }
  });
  test('the dt candidate list and verifyApiToken never see the scoped store', () => {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const i = server.indexOf('function verifyApiToken(');
    expect(i).toBeGreaterThan(0);
    expect(server.slice(i, i + 400)).not.toMatch(/scoped/i);
    const j = server.indexOf('const candidates = Object.keys(apiTokens)');
    expect(j).toBeGreaterThan(0);
    expect(server.slice(j, j + 200)).not.toMatch(/scoped/i);
  });
  test('a scoped token is judged BEFORE any other credential check, and a bad one stops there', () => {
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const gate = server.indexOf('token.startsWith(scopedTokensLib.PREFIX)');
    expect(gate).toBeGreaterThan(0);
    const block = server.slice(gate, server.indexOf('return next();', gate) + 20); // the scoped block, to its own `return next();`
    expect(block).toContain('if (!st) return res.status(401)');
    expect(block).toContain('isAllowed(st.grants, req.method, req.originalUrl)');
    expect(block).toContain('return next();');
    expect(block.indexOf('verifyApiToken')).toBe(-1); // the full-token check comes after the scoped block, never inside it
  });
});
