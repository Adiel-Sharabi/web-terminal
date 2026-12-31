'use strict';
// --- #1046 What changed since my last look (GET /api/cluster/sessions?since=, wt_sessions since) ----
// The server that merges the cluster's rows remembers, per session, what its STATE read at the last such look and when
// that was first seen. One clock (this server's), any number of readers: a change seen later than a reader's cursor has
// a later time. A restart forgets, so the next look answers everything once.
// State is what a coordinator would act on: status, the wait, the items, the headline, the questions, the reason's kind,
// a hand-off. Not the output, the tokens or what the agent is doing this second.
//
// Pure: no I/O, `now` is passed in.

const GONE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function fingerprint(row) {
  const b = (row && row.brief) || {};
  const w = b.wait || null;
  return JSON.stringify([
    row.status || null, row.waitingFor || null, w ? [w.on, w.what, w.since || w.at || null] : null,
    (b.items || []).map((i) => [i.key || i.ref, i.state || null, i.stage || null]),
    b.headline || null, (b.asks || []).map((a) => a.question), (row.reason && row.reason.kind) || null,
    (row.handoff && row.handoff.state) || null,
  ]);
}

/** A cursor this module gave, or an ISO time: the instant in ms, or null when it is neither. */
function parseSince(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (/^\d{1,15}$/.test(s)) return Number(s);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function createStateSince() {
  const known = new Map(); // id -> {fp, at, server}
  const gone = new Map(); // id -> {at, server}
  /** [rows] the merged sessions, [answered] the names of the servers whose list this merge really holds. */
  function look(rows, answered, since, now) {
    const here = new Set();
    for (const r of rows || []) {
      if (!r || !r.id) continue;
      here.add(r.id);
      gone.delete(r.id);
      const fp = fingerprint(r);
      const was = known.get(r.id);
      if (!was || was.fp !== fp) known.set(r.id, { fp, at: now, server: r.server || null });
    }
    // A machine that did not answer proves nothing about its sessions.
    for (const [id, e] of known) {
      if (!here.has(id) && answered.has(e.server)) { known.delete(id); gone.set(id, { at: now, server: e.server }); }
    }
    for (const [id, e] of gone) if (now - e.at > GONE_KEEP_MS) gone.delete(id);
    return {
      cursor: String(now),
      changed: [...known].filter(([, e]) => e.at > since).map(([id]) => id),
      gone: [...gone].filter(([, e]) => e.at > since).map(([id, e]) => ({ id, server: e.server })),
    };
  }
  return { look };
}

module.exports = { fingerprint, parseSince, createStateSince, GONE_KEEP_MS };
