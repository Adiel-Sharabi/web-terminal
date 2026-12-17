'use strict';
// #715 - a peer that is down never holds up the cluster view.
//
// Every fan-out (GET /api/cluster/sessions, Mission Control's view, its slots) used to wait on every
// peer up to the fetch timeout, so with one peer down EVERY poll paid that wait, and the readers
// stacked: measured 2026-12-16 with two peers down, the cluster view took ~5 s and Mission Control's
// home 10.2 s. The rule here: a peer whose LAST read found it unreachable is answered at once with
// that record, while ONE read runs in the background (never two at a time per peer); the first read
// that reaches it again is what the next fan-out serves. A peer that answered last time, or was never
// read, is waited for as before (bounded by the fetch's own timeout), so a live peer's sessions are
// never served from memory.
//
// `read(url, start)`: `start()` runs one read of that peer and must RESOLVE with its record (the
// caller turns every failure into `{ online: false, ... }`). Resolves with the record to serve.
// "Unreachable" is `online: false` WITHOUT `needsAuth`: a peer we hold no token for is a credential
// problem, answered at once anyway, and one just logged in to must show on the very next read.
function createPeerReads({ isDown = (r) => !!r && r.online === false && !r.needsAuth } = {}) {
  const peers = new Map(); // url -> { last: record|null, inflight: Promise|null, gen: number }
  let generation = 0;
  function read(url, start) {
    let p = peers.get(url);
    if (!p) { p = { last: null, inflight: null, gen: 0 }; peers.set(url, p); }
    const entry = p;
    if (!entry.inflight) {
      entry.gen = generation;
      const run = Promise.resolve().then(start).then((rec) => rec, (e) => ({ online: false, sessions: [], reason: e && e.message }));
      entry.inflight = run.then((rec) => { entry.last = rec; entry.inflight = null; return rec; });
    }
    if (entry.last && isDown(entry.last)) return Promise.resolve(entry.last);
    // A read that started before a write ([refresh]) may predate it: a fresh read waits for that one to
    // finish (one at a time per peer), then reads again, instead of joining it.
    if (entry.gen !== generation) return entry.inflight.then(() => read(url, start));
    return entry.inflight;
  }
  // A write was made (a rename, a kill, a start): no read already out may be joined by a read asked from now on.
  function refresh() { generation++; }
  return { read, refresh };
}

module.exports = { createPeerReads };
