'use strict';
// A short per-key cache for an expensive answer (the cluster view, Mission Control's view): ONE
// compute in flight per key, and its answer reused for `ttlMs` after it ARRIVES.
//
// Counting from arrival is the point (#715). Counted from the START, a compute that takes longer
// than the TTL is already stale the moment it lands, so the very next reader starts the whole thing
// again: the cluster view (ttl 1.5 s) took ~5 s with a peer down, and Mission Control's efforts and
// home read it twice in a row - 10.2 s, past the companion's 10 s timeout. A failed compute is
// dropped, so the next reader retries instead of being served the error. `clear()` drops every
// entry, an in-flight one too: a write made during a compute may postdate what it read.
function createSettledCache({ ttlMs, compute, now = Date.now }) {
  const entries = new Map(); // key -> { doneAt: number|null, promise }
  return {
    get(key) {
      const t = now();
      let entry = entries.get(key);
      if (!entry || (entry.doneAt !== null && t - entry.doneAt > ttlMs)) {
        const e = { doneAt: null, promise: null };
        e.promise = Promise.resolve().then(() => compute(key)).then((v) => { e.doneAt = now(); return v; }, (err) => {
          if (entries.get(key) === e) entries.delete(key);
          throw err;
        });
        entries.set(key, e);
        entry = e;
      }
      return entry.promise;
    },
    clear() { entries.clear(); },
  };
}

module.exports = { createSettledCache };
