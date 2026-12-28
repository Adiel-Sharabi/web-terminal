// @ts-check
// lib/cluster-fetch.js - #715: a peer that is down must cost the timeout the caller asked for, no more.
//
// `request.setTimeout` is an IDLE timer that Node arms only once the socket has CONNECTED, so a
// connect that never completes (an offline tailnet peer: the SYN goes unanswered) was bounded by
// nothing we chose. Measured 2026-12-16 with two peers down: a fetch asked for 3000 ms took 5012 ms,
// every cluster fan-out paid it, and Mission Control's home read (two fan-outs) took 10.2 s - past
// the companion's 10 s client timeout, so it never arrived while a peer was down.
const { test, expect } = require('@playwright/test');
const http = require('http');
const { clusterFetch, peerUrlProblem } = require('../lib/cluster-fetch');

/** A DNS answer that never comes: the socket stays "connecting" for good, deterministically. */
const neverResolves = () => {};

function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test.describe('clusterFetch', () => {
  test('a connect that never completes rejects at the asked timeout', async () => {
    const t0 = Date.now();
    const err = await clusterFetch('http://peer.invalid/api/sessions', { timeout: 300, lookup: neverResolves }).then(() => null, (e) => e);
    const took = Date.now() - t0;
    expect(err && err.message).toBe('Timeout');
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(1500);
  });

  test('a peer that accepts and never answers rejects at the asked timeout', async () => {
    const srv = await serve(() => { /* never answers */ });
    try {
      const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
      const t0 = Date.now();
      const err = await clusterFetch(`http://127.0.0.1:${port}/api/x`, { timeout: 300 }).then(() => null, (e) => e);
      expect(err && err.message).toBe('Timeout');
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally { srv.closeAllConnections(); srv.close(); }
  });

  test('a body that keeps arriving is not cut by the deadline (idle timer only, once answered)', async () => {
    // Headers at once, then a chunk every 150 ms for ~900 ms: longer than the 400 ms timeout in
    // total, never idle that long. The cluster proxy relays large answers this way.
    const srv = await serve((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      let n = 0;
      const t = setInterval(() => { res.write(`c${n}`); if (++n === 6) { clearInterval(t); res.end(); } }, 150);
    });
    try {
      const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
      const r = await clusterFetch(`http://127.0.0.1:${port}/api/x`, { timeout: 400 });
      expect(r).toEqual({ ok: true, status: 200, body: 'c0c1c2c3c4c5' });
    } finally { srv.close(); }
  });

  test('#988: a character split between two chunks arrives whole', async () => {
    const text = JSON.stringify({ messages: [{ text: String.fromCodePoint(0x5e9, 0x5dc, 0x5d5, 0x5dd, 0x1f600) }] });
    const bytes = Buffer.from(text, 'utf8');
    const srv = await serve(async (req, res) => {
      res.socket.setNoDelay(true);
      for (const b of bytes) { res.write(Buffer.from([b])); await new Promise((r) => setTimeout(r, 3)); }
      res.end();
    });
    try {
      const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
      expect((await clusterFetch(`http://127.0.0.1:${port}/api/x`, { timeout: 3000 })).body).toBe(text);
    } finally { srv.closeAllConnections(); srv.close(); }
  });

  test('answers {ok, status, body}; a non-2xx is an answer, not a rejection', async () => {
    const srv = await serve((req, res) => { res.writeHead(401); res.end('no'); });
    try {
      const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
      expect(await clusterFetch(`http://127.0.0.1:${port}/api/x`, { timeout: 1000 })).toEqual({ ok: false, status: 401, body: 'no' });
    } finally { srv.close(); }
  });
});

// #767 - the proxy builds the path it forwards from a DECODED route wildcard, and this helper parses that path
// again: `new URL` folds dot segments (also as %2e / %2E), reads a backslash as `/`, strips tabs and newlines and
// drops a '#' fragment, so the path that was sent was not the path that was built. The URL is judged BEFORE any
// connection: a plain `/api/...` path, no dot or empty segment, nothing the parser would rewrite.
//
// No traversal-shaped bytes ever go over a socket here: some endpoint-protection products read such a request to
// 127.0.0.1 as an attack and cut every loopback connect of the machine for minutes. A refused URL is therefore aimed at a
// port nobody listens on: it is refused only if the answer is the 400 and not a connection error, and a library that
// let it through would fail with ECONNREFUSED before a byte was written. The accepted look-alikes are judged as a parse,
// and the real peer stub only ever sees plain paths.
const TAB = String.fromCodePoint(9);
const LF = String.fromCodePoint(10);
const CR = String.fromCodePoint(13);
const BS = String.fromCodePoint(92);

test.describe('#767 clusterFetch refuses a path that is not the plain /api/ path it was given', () => {
  /** @type {import('http').Server} */ let peer;
  let base = '';
  let deadBase = '';
  /** @type {string[]} */ const seen = [];
  test.beforeAll(async () => {
    peer = await serve((req, res) => { seen.push(String(req.url)); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); });
    base = `http://127.0.0.1:${/** @type {import('net').AddressInfo} */ (peer.address()).port}`;
    // A port nobody listens on: the one a server just released.
    const gone = await serve(() => {});
    const gonePort = /** @type {import('net').AddressInfo} */ (gone.address()).port;
    await new Promise((resolve) => gone.close(resolve));
    deadBase = `http://127.0.0.1:${gonePort}`;
  });
  test.afterAll(() => { peer.close(); });
  test.beforeEach(() => { seen.length = 0; });

  const REFUSED = { ok: false, status: 400, body: '{"error":"Bad path"}', refused: true };
  // [why, what is appended to the peer's base url]. Each row is caught by ONE gate on its own.
  /** @type {Array<[string, string]>} */
  const BAD = [
    ['dot segments leave /api/', '/api/x/../../other/y'],
    ['a dot segment that stays under /api/ (one rule: no dot segment at all)', '/api/a/../b'],
    ['a single dot', '/api/./x'],
    ['an encoded single dot', '/api/a/%2e/b'],
    ['%2e%2e', '/api/x/%2e%2e/%2e%2e/other/y'],
    ['%2E%2E', '/api/x/%2E%2E/%2E%2E/other/y'],
    ['.%2e and %2e.', '/api/x/.%2e/y/%2e./z'],
    ['double-encoded %252e', '/api/x/%252e%252e/%252e%252e/other/y'],
    ['triple-encoded %25252e', '/api/x/%25252e%25252e/y'],
    ['backslashes (the parser reads them as /)', `/api/x${BS}..${BS}..${BS}other${BS}y`],
    ['%5c', '/api/x%5c..%5c..%5cother'],
    ['%5C', '/api/x%5C..%5Cy'],
    ['double-encoded %255c', '/api/x%255c..%255cy'],
    ['a tab inside a dot segment', `/api/x/.${TAB}./y`],
    ['a newline inside a dot segment', `/api/x/.${LF}./y`],
    ['a carriage return', `/api/x/..${CR}/y`],
    ['a tab alone', `/api/x${TAB}/y`],
    ['a trailing space (the parser strips it, then folds the dot segment)', '/api/.. '],
    ['a trailing space after a segment that is %2e%2e', '/api/x/%2e%2e '],
    ['a trailing space after a single dot', '/api/x/. '],
    ['a trailing space after the query', '/api/x?a=1 '],
    ['a # fragment', '/api/x#frag'],
    ['a # after the query', '/api/x?y=1#z'],
    ['a # that hides a slash', '/api/x#/y'],
    ['an empty segment (//host/...)', '/api//evil/api/x'],
    ['an absolute url as a segment', '/api/http://evil/api/x'],
    ['an empty segment in the middle', '/api/x//y'],
    ['a path starting //', '//evil/api/x'],
    ['not under /api/', '/other/y'],
    ['the root', '/'],
    ['no path at all', ''],
    ['/api without the slash', '/api'],
    ['/apix/', '/apix/y'],
    ['/API/ (the rule is the literal /api/)', '/API/x'],
  ];
  /** @type {Array<[string, () => any]>} */
  const BAD_WHOLE = [
    ['userinfo that changes the host', () => `${deadBase}@peer.invalid/api/x`],
    ['a backslash after the host', () => `http://peer.invalid${BS}127.0.0.1/api/x`],
    ['a file: url', () => 'file:///api/x'],
    ['an ftp: url', () => 'ftp://127.0.0.1/api/x'],
    ['a url with no scheme', () => '//127.0.0.1/api/x'],
    ['a host with no scheme', () => '127.0.0.1:1/api/x'],
    ['not a url', () => 'not a url'],
    ['an empty string', () => ''],
    ['undefined', () => undefined],
    ['null', () => null],
    ['a number', () => 5],
  ];

  for (const [why, tail] of BAD) {
    test(`refused, nothing sent: ${why}`, async () => {
      // The rule says no, and the call answers the 400 without a connection (a closed port would otherwise reject).
      expect(peerUrlProblem(deadBase + tail), why).not.toBeNull();
      expect(await clusterFetch(deadBase + tail, { timeout: 1000 })).toEqual(REFUSED);
    });
  }
  for (const [why, make] of BAD_WHOLE) {
    test(`refused, nothing sent: ${why}`, async () => {
      expect(peerUrlProblem(make()), why).not.toBeNull();
      expect(await clusterFetch(make(), { timeout: 1000 })).toEqual(REFUSED);
    });
  }

  // The refusal is about the URL, never the method: a POST's body is not written either.
  test('refused for a POST too', async () => {
    expect(await clusterFetch(`${deadBase}/api/x/../y`, { method: 'POST', body: '{"a":1}', timeout: 1000 })).toEqual(REFUSED);
  });

  // The positive control: what real callers send keeps working, byte for byte (over a real socket: plain paths only).
  /** @type {string[]} */
  const GOOD_WIRE = [
    '/api/sessions',
    '/api/sessions/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/transcript?limit=3&before=ab%3D1',
    '/api/work-items/Adiel-Sharabi%2Fweb-terminal%235',
    '/api/sessions/',
    '/api/',
    '/api/x%20y/%C3%A9',
  ];
  for (const tail of GOOD_WIRE) {
    test(`still sent as is: ${tail}`, async () => {
      const r = await clusterFetch(base + tail, { timeout: 1000 });
      expect(r.status).toBe(200);
      expect(seen).toEqual([tail]);
    });
  }
  // A space inside a segment is data: the parser sends it percent-encoded, nothing stripped or folded.
  test('still sent, the space encoded: /api/x y/z', async () => {
    const r = await clusterFetch(`${base}/api/x y/z`, { timeout: 1000 });
    expect(r.status).toBe(200);
    expect(seen).toEqual(['/api/x%20y/z']);
  });
  // Look-alikes of the refused shapes that are plain data: accepted, and the path the fetch would send (pathname + search,
  // as lib/cluster-fetch.js builds it) is the path given. Judged as a parse, never put on a wire.
  /** @type {string[]} */
  const GOOD_LOOKALIKE = [
    '/api/a%2F..%2Fb',
    '/api/x?next=../../y',
    '/api/x?u=http://evil/z',
    '/api/files/a..b',
    '/api/.hidden',
    '/api/x/...',
    '/api/x%zz',
  ];
  for (const tail of GOOD_LOOKALIKE) {
    test(`accepted, parsed as given: ${tail}`, () => {
      const url = deadBase + tail;
      expect(peerUrlProblem(url)).toBeNull();
      const u = new URL(url);
      expect(u.pathname + u.search).toBe(tail);
    });
  }

  // The rules above are an enumeration of what `new URL` rewrites; this is the proof it is complete. Every URL of up to
  // five atoms after `/api/` that the helper ACCEPTS must parse to the same origin, still under /api/, with the segments
  // it was given: nothing folded, nothing dropped, nothing split, nothing stripped. A rewrite the rules above do not know of
  // shows up here (a trailing space did: it is stripped, and the dot segment before it then folded).
  test('anything it accepts parses to the same origin and the same segments', () => {
    const origin = 'http://127.0.0.1:1';
    const atoms = ['.', '/', BS, '%2e', '%2E', '%5c', '%252e', TAB, LF, ' ', 'a', '?', '#', '%2f', '@', ':'];
    /** @type {string[]} */ const bad = [];
    let accepted = 0;
    /** @param {string} tail @param {number} left */
    const walk = (tail, left) => {
      const url = origin + '/api/' + tail;
      if (peerUrlProblem(url) === null) {
        accepted++;
        const u = new URL(url);
        const raw = url.slice(origin.length).split('?')[0].split('/');
        const parsed = u.pathname.split('/');
        // Percent-encoding only LENGTHENS a segment; folding, stripping and splitting shorten, drop or add one.
        const same = parsed.length === raw.length && parsed.every((seg, i) => seg.length >= raw[i].length && (seg !== '' || raw[i] === ''));
        if (u.origin !== origin || !u.pathname.startsWith('/api/') || u.hash || !same || u.pathname.includes(BS)) {
          if (bad.length < 5) bad.push(JSON.stringify(url));
        }
      }
      if (left === 0) return;
      for (const a of atoms) walk(tail + a, left - 1);
    };
    walk('', 5);
    expect(bad).toEqual([]);
    expect(accepted).toBeGreaterThan(1000); // the gate is not simply refusing everything
  });
});

// #913 - a peer's answer arrives in chunks, and a chunk may end inside a character.
test('a character split across two chunks arrives whole', async () => {
  const text = '"שלום ─ done"';
  const bytes = Buffer.from(text, 'utf8');
  const srv = await serve((req, res) => {
    res.writeHead(200);
    res.write(bytes.subarray(0, 2)); // inside the first Hebrew letter
    setTimeout(() => res.end(bytes.subarray(2)), 50);
  });
  try {
    const { port } = /** @type {import('net').AddressInfo} */ (srv.address());
    const r = await clusterFetch(`http://127.0.0.1:${port}/api/x`, { timeout: 3000 });
    expect(r.body).toBe(text);
  } finally {
    srv.close();
  }
});
