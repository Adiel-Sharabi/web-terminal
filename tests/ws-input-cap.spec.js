// @ts-check
// #201 — the WS input caps, and which of them actually bounds anything.
//
// The per-frame app cap in `handleMessage` was 65536 from commit a96e7ba (2026-03-23),
// an inherited default: no measurement, never revisited, and the tightest limit on the
// whole path. It also bounded no memory, which is the job it was added for — `ws`
// assembles the entire message before any application handler runs, so the check
// rejected a frame that had ALREADY been buffered in full. Meanwhile the transport was
// left at the library default of 100 MB.
//
// So #201 does two separate things and this spec pins them separately:
//
//   1. `WS_INPUT_MAX` is now 256KB, equal to the companion's `_inputBufferHardCap`, so
//      nothing the offline buffer can hold within its ceiling is refused at the wire.
//      (`scripts/check-shared-constants.js` is what stops the two drifting apart; this
//      spec is what proves the server half is live.)
//   2. `WS_MAX_PAYLOAD` (4 MiB) is set on the transport, which is the bound that
//      actually bounds — and it behaves DIFFERENTLY from the app cap: `ws` closes the
//      socket (1009) rather than letting the app report the refusal. That asymmetry is
//      why the two numbers are far apart rather than snug, and it is asserted here so a
//      later "tidy-up" that pulls maxPayload down onto the app cap has to argue with a
//      red test first.
//
// The verdict for delivery is taken from a FILE the reader wrote, never from the echo: a
// terminal echoes what it was sent as it is typed, so "the text is on screen" cannot
// distinguish a frame that arrived whole from one that arrived truncated.
//
// The reader is a native program in raw mode (what an agent is), not the shell's `cat` (#836).
// How fast an msys program reads a ConPTY depends on the msys runtime of the installed Git, and
// on some it all but stops. Measured with node-pty alone, no server: `cat` got 69,920 bytes in
// under 0.5 s on msys 3.1.7, and under 6 KB in 20 s on 3.4.10 and 3.5.7, with the echo off and in
// raw mode too. The native reader got all of it in 1-3 s on all three. So with `cat` the test
// measured the PC's Git, not the cap.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { BASE, AUTH, authCtx, emptyCwd } = require('./test-helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mirrors server.js. Deliberately literal rather than imported: requiring server.js
// from a spec would run it, and a test that reads its expectation out of the code it
// is testing cannot fail when that code changes.
const WS_INPUT_MAX = 256 * 1024;         // per frame, UTF-16 code units
const WS_MAX_PAYLOAD = 4 * 1024 * 1024;  // per message, UTF-8 bytes
const OLD_CAP = 65536;                   // what a96e7ba shipped

async function rawCookie() {
  const res = await fetch(`${BASE}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ user: AUTH.user, password: AUTH.password }),
    redirect: 'manual',
  });
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

// Opens a real session and attaches a real socket to it, collecting the two things a
// cap can be observed through: JSON control frames (the `inputDropped` echo) and the
// session's folder, where startReader's program writes what the PTY delivered.
async function attach(ctx, label) {
  const cookie = await rawCookie();
  const cwd = emptyCwd(label);
  const id = (await (await ctx.post('/api/sessions', { data: { name: label, cwd } })).json()).id;
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws/${id}`, { headers: { Cookie: cookie } });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.on('error', () => {}); // a transport-level refusal tears the socket down; not a test failure
  const json = [];
  ws.on('message', (data) => {
    const s = data.toString('utf8');
    if (s.charCodeAt(0) === 0x7B) { try { json.push(JSON.parse(s)); } catch {} }
  });
  ws.send(JSON.stringify({ mode: 'active', browserId: label }));
  await sleep(400);
  return {
    id,
    ws,
    cwd,
    notices: () => json.filter((f) => f && f.inputDropped),
    clear: () => { json.length = 0; },
  };
}

const STALLED_MS = 45000; // nothing new for this long: the rest is not coming

// Lines of 80, ending in CR. Exact total length, which is the whole point.
function padTo(n) {
  const LINE = 80;
  const chunk = 'z'.repeat(LINE - 1) + '\r';
  const s = chunk.repeat(Math.floor(n / LINE));
  return s + 'z'.repeat(n - s.length);
}

// Start a native raw-mode reader in the session and wait until it reads. It writes every byte it
// gets to a file, which it creates only once raw mode is on: the file IS the readiness signal, so
// a payload never lands on the shell's prompt.
async function startReader(s) {
  const file = path.join(s.cwd, 'captured.bin');
  fs.rmSync(file, { force: true });
  fs.writeFileSync(path.join(s.cwd, 'reader.js'), [
    "const fs = require('fs');",
    'process.stdin.setRawMode(true);',
    "const out = fs.openSync('captured.bin', 'w');",
    "process.stdin.on('data', (d) => fs.writeSync(out, d));",
  ].join('\n'));
  s.ws.send(`"${process.execPath.replace(/\\/g, '/')}" reader.js\r`);
  await expect.poll(() => fs.existsSync(file), { timeout: 60000, message: 'the reader never started, so nothing below is about the cap' }).toBe(true);
  const read = () => fs.readFileSync(file, 'latin1');
  return {
    /** Wait until exactly [want] has arrived. The wait ends when bytes STOP coming, not at a total
     *  time: on a PC at 100% CPU a ConPTY passes 1 KB blocks seconds apart and loses none, so a total
     *  would measure the load (the test's own timeout is only the backstop). Lengths first: a diff of 256 KB says nothing. */
    async got(want, what) {
      let size = -1;
      for (let grewAt = Date.now(); size < want.length && Date.now() - grewAt < STALLED_MS; await sleep(100)) {
        const now = read().length;
        if (now !== size) { size = now; grewAt = Date.now(); }
      }
      expect(read().length, what).toBe(want.length);
      expect(read() === want, `${what}: the bytes are the ones sent`).toBe(true);
    },
  };
}

test.describe('#201 the WS input caps', () => {
  test('a frame over the OLD 64KB cap reaches the PTY whole', async () => {
    test.setTimeout(420000);
    const ctx = await authCtx();
    let s;
    try {
      s = await attach(ctx, 'ws-cap-delivers');

      const reader = await startReader(s);

      // 874 CR-terminated 80-character lines, exactly: over the old cap, inside the new one.
      const PAD = 69920;
      const payload = padTo(PAD);
      expect(payload.length).toBe(PAD);
      expect(payload.length).toBeGreaterThan(OLD_CAP);
      expect(payload.length).toBeLessThanOrEqual(WS_INPUT_MAX);

      s.ws.send(payload);

      // Red before the fix: the old cap answers this one frame with
      // {inputDropped:true,bytes:69920} and never writes a byte to the PTY.
      //
      // The whole frame INCLUDING its last CR, which `splitTrailingCr` writes separately:
      // "arrived minus its submit CR" is this codebase's typed-but-not-submitted bug (#55).
      // The marker behind it says nothing followed: the frame arrived once.
      s.ws.send('END');
      await reader.got(`${payload}END`, 'the frame over the old cap');
      expect(s.notices(), 'a legal frame must not be refused').toEqual([]);
      expect(s.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      try { s?.ws.close(); } catch {}
      if (s?.id) { try { await ctx.delete(`/api/sessions/${s.id}`); } catch {} }
      await ctx.dispose();
    }
  });

  test('the app cap is exactly WS_INPUT_MAX: at it passes, one over is refused', async () => {
    test.setTimeout(420000);
    const ctx = await authCtx();
    let s;
    try {
      s = await attach(ctx, 'ws-cap-boundary');

      const reader = await startReader(s);

      const overCap = padTo(WS_INPUT_MAX + 1);
      expect(overCap.length).toBe(WS_INPUT_MAX + 1);
      s.ws.send(overCap);
      await expect.poll(() => s.notices().length, { timeout: 30000 }).toBeGreaterThan(0);

      // AND THE REFUSED FRAME REACHED NO PTY. A notice alone cannot tell "refused" from "refused
      // and forwarded anyway". Input arrives in order, so once a marker sent AFTER the refused
      // frame is in the file, anything of that frame would already be in front of it.
      s.ws.send('END');
      await reader.got('END', 'only the marker, nothing of the refused frame');
      const n = s.notices();
      expect(n.length, `notices: ${JSON.stringify(n)}`).toBe(1);
      expect(n[0].bytes).toBe(WS_INPUT_MAX + 1);
      expect(s.ws.readyState, 'a refusal must not kill the socket').toBe(WebSocket.OPEN);
      s.clear();

      const atCap = padTo(WS_INPUT_MAX);
      expect(atCap.length).toBe(WS_INPUT_MAX);
      s.ws.send(atCap);
      s.ws.send('END');
      await reader.got(`END${atCap}END`, 'the frame at the cap');
      expect(s.notices(), 'a frame exactly AT the cap is legal').toEqual([]);
    } finally {
      try { s?.ws.close(); } catch {}
      if (s?.id) { try { await ctx.delete(`/api/sessions/${s.id}`); } catch {} }
      await ctx.dispose();
    }
  });

  test('maxPayload is configured: past it the TRANSPORT closes with 1009, no app notice', async () => {
    test.setTimeout(120000);
    const ctx = await authCtx();
    let s;
    try {
      s = await attach(ctx, 'ws-cap-maxpayload');

      // BOTH edges, because only pinning the upper one would let a later "tidy-up"
      // pull maxPayload down towards the app cap and still pass. That is the change
      // the comment in server.js argues against: below ~786,432 bytes it would start
      // CLOSING sockets over frames the app can still report honestly, turning a
      // recoverable refusal into a dropped session.
      s.ws.send('y'.repeat(WS_MAX_PAYLOAD));
      await sleep(3000);
      const at = s.notices();
      expect(at.length, `notices: ${JSON.stringify(at)}`).toBe(1);
      expect(at[0].bytes).toBe(WS_MAX_PAYLOAD);
      expect(s.ws.readyState, 'a frame AT maxPayload is the app\'s to refuse, not the transport\'s')
        .toBe(WebSocket.OPEN);

      s.clear();
      const closed = new Promise((resolve) => s.ws.once('close', (code) => resolve(code)));
      s.ws.send('y'.repeat(WS_MAX_PAYLOAD + 1));

      const code = await Promise.race([closed, sleep(30000).then(() => -1)]);
      // Without maxPayload set, `ws` accepts up to its 100 MB default: the socket stays
      // open and the app answers with an `inputDropped` notice instead. Both halves of
      // this go red on the unfixed server.
      expect(code, 'the transport must refuse a frame past maxPayload').toBe(1009);
      expect(s.notices(), 'the app must never have seen it').toEqual([]);
    } finally {
      try { s?.ws.close(); } catch {}
      if (s?.id) { try { await ctx.delete(`/api/sessions/${s.id}`); } catch {} }
      await ctx.dispose();
    }
  });
});
