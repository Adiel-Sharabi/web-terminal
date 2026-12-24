'use strict';
// #505 - Mission Control's persisted state, on the authority only (docs/mission-control.md
// "Who answers"): each subject's stage history (#505), and the person's to-dos and "later"s
// (#506; their rules are lib/mc-needs.js), the Done records of action cards (#522). #512: the sessions Start work bound to a project
// and subjects, under their own key `bindings` (the rule is lib/mc-binding.js). #523: the
// person's Move-to-line overrides, by subject key, under `lineOverrides` (lib/mc-lines.js reads them).
//
// One JSON file, written atomically (tmp + rename), a few seconds after a change. An
// unreadable file is moved aside (`<file>.corrupt-<ms>`) and logged, never half-read and
// never written over, as the brief store does. A subject not seen for `keepMs` is dropped,
// and at most `maxKeys` are kept (the least recently seen go first).
const fs = require('fs');
const path = require('path');
const mcBinding = require('./mc-binding');

const HELD_KEYS = ['since', 'to', 'body', 'action', 'card', 'lost'];
/** #522, #882 - a stored Done or Tell record, or null. `since`, `to`, `body` (and a Done's `action`, `card`)
 *  are what a later try reads; one without them is never held. */
function recordOf(v) {
  if (!v || typeof v.state !== 'string' || !Number.isFinite(v.at)) return null;
  const out = { state: v.state, why: typeof v.why === 'string' ? v.why : null, at: v.at };
  for (const k of HELD_KEYS) if (v[k] !== undefined) out[k] = v[k];
  if (out.state === 'held' && !(Number.isFinite(out.since) && out.to && typeof out.to.sessionId === 'string' && out.body && typeof out.body.text === 'string')) return null;
  return out;
}
/** #882 - at most this many served action cards are remembered, for this long. */
const SEEN_MAX = 100;
const SEEN_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_KEYS = 2000;
/// #523 - a Move-to-line override is the person's own choice: kept 90 days from when it was made.
const OVERRIDE_KEEP_MS = 90 * 24 * 60 * 60 * 1000;

/** #603 - a stored attachment {key, ref, at} validated, or null (a hand-edited file is read, never trusted). */
function attachedOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const key = typeof raw.key === 'string' && raw.key && raw.key.length <= 200 ? raw.key : null;
  if (!key || !Number.isFinite(raw.at)) return null;
  const ref = typeof raw.ref === 'string' && raw.ref && raw.ref.length <= 200 ? raw.ref : key;
  return { key, ref, at: raw.at };
}

/** #523 - the overrides still kept at `t`: younger than OVERRIDE_KEEP_MS, the newest `max`. */
function keptOverrides(entries, t, max) {
  return entries.filter(([, o]) => t - o.at <= OVERRIDE_KEEP_MS).sort((a, b) => b[1].at - a[1].at).slice(0, Math.max(0, max));
}

function createMcState({ file, log = console.error, now = Date.now, keepMs = KEEP_MS, maxKeys = MAX_KEYS, saveDelayMs = 2000 }) {
  let state = null;
  let timer = null;
  // A file that exists but cannot be read (locked, no permission) is NOT absent: writing over
  // it would lose every to-do and with them the record that a session was already told
  // (#506). Until it reads, nothing is written and a write says it failed.
  let unreadable = false;
  let lastUnreadable = null;

  function load() {
    if (state) return state;
    state = { stages: {}, todos: [], later: {}, actionsDone: {}, tells: {}, actionsSeen: {}, bindings: {}, lineOverrides: {}, attached: {} };
    let raw = null;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e && e.code !== 'ENOENT') {
        // Read again next time: a lock passes. Said once per cause, not on every read.
        const why = e.code || e.message;
        if (why !== lastUnreadable) log(`[mc] state file unreadable (${why}); nothing is written until it reads`);
        lastUnreadable = why;
        unreadable = true;
        const s = state;
        state = null;
        return s;
      }
    }
    unreadable = false;
    lastUnreadable = null;
    if (raw === null) return state;
    try {
      const j = JSON.parse(raw);
      const src = j && j.stages && typeof j.stages === 'object' && !Array.isArray(j.stages) ? j.stages : {};
      for (const [k, e] of Object.entries(src)) {
        if (!e || typeof e !== 'object' || !Array.isArray(e.history)) continue;
        state.stages[k] = { history: e.history, seenAt: Number.isFinite(e.seenAt) ? e.seenAt : 0 };
      }
      // #506 - a to-do needs an id, its card and a time; anything else is not one of ours.
      if (Array.isArray(j.todos)) {
        state.todos = j.todos.filter((t) => t && typeof t === 'object' && typeof t.id === 'string' && typeof t.cardId === 'string'
          && Number.isFinite(t.createdAt));
      }
      if (j.later && typeof j.later === 'object' && !Array.isArray(j.later)) {
        for (const [k, v] of Object.entries(j.later)) if (v && Number.isFinite(v.until)) state.later[k] = { until: v.until, at: Number.isFinite(v.at) ? v.at : null };
      }
      // #522 - the Done records of action cards; #882 - and of "Tell it", both by card id (recordOf).
      for (const key of ['actionsDone', 'tells']) {
        if (!j[key] || typeof j[key] !== 'object' || Array.isArray(j[key])) continue;
        for (const [k, v] of Object.entries(j[key])) { const r = recordOf(v); if (r) state[key][k] = r; }
      }
      // #882 - the action cards served lately: {cardId: {card, at}}.
      if (j.actionsSeen && typeof j.actionsSeen === 'object' && !Array.isArray(j.actionsSeen)) {
        for (const [k, v] of Object.entries(j.actionsSeen)) {
          if (v && Number.isFinite(v.at) && v.card && v.card.id === k && v.card.kind === 'action') state.actionsSeen[k] = { card: v.card, at: v.at };
        }
      }
      // #512 - bindings, each validated; a malformed one is dropped, never trusted.
      const bsrc = j && j.bindings && typeof j.bindings === 'object' && !Array.isArray(j.bindings) ? j.bindings : {};
      for (const [id, raw2] of Object.entries(bsrc)) { const b = mcBinding.bindingOf(raw2); if (b) state.bindings[id] = b; }
      // #523 - overrides, each validated like a binding's line.
      const osrc = j && j.lineOverrides && typeof j.lineOverrides === 'object' && !Array.isArray(j.lineOverrides) ? j.lineOverrides : {};
      const loaded = [];
      for (const [k, o] of Object.entries(osrc)) {
        const line = o && mcBinding.lineTarget(o.line);
        if (line && Number.isFinite(o.at)) loaded.push([k, { line, at: o.at }]);
      }
      state.lineOverrides = Object.fromEntries(keptOverrides(loaded, now(), maxKeys));
      // #603 - the work item the person attached to a mission, by its lead session's id: {key, ref, at}.
      const asrc = j && j.attached && typeof j.attached === 'object' && !Array.isArray(j.attached) ? j.attached : {};
      const att = [];
      for (const [id, a] of Object.entries(asrc)) { const v = attachedOf(a); if (v) att.push([id, v]); }
      state.attached = Object.fromEntries(keptOverrides(att, now(), maxKeys));
    } catch (e) {
      const aside = `${file}.corrupt-${now()}`;
      try { fs.renameSync(file, aside); } catch { /* best effort */ }
      log(`[mc] state file unreadable (${e.message}); moved to ${path.basename(aside)}`);
      state = { stages: {}, todos: [], later: {}, actionsDone: {}, tells: {}, actionsSeen: {}, bindings: {}, lineOverrides: {}, attached: {} };
    }
    return state;
  }

  /** Write now. true when the state is on disk. */
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!state || unreadable) return false;
    try {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, stages: state.stages, todos: state.todos, later: state.later, actionsDone: state.actionsDone, tells: state.tells, actionsSeen: state.actionsSeen, bindings: state.bindings, lineOverrides: state.lineOverrides, attached: state.attached }));
      fs.renameSync(tmp, file);
      return true;
    } catch (e) { log(`[mc] state write failed: ${e.message}`); return false; }
  }
  function saveSoon() {
    if (timer) return;
    timer = setTimeout(flush, saveDelayMs);
    if (timer.unref) timer.unref();
  }
  function prune() {
    const s = load().stages;
    const t = now();
    for (const k of Object.keys(s)) if (t - (s[k].seenAt || 0) > keepMs) delete s[k];
    const keys = Object.keys(s);
    if (keys.length <= maxKeys) return;
    keys.sort((a, b) => (s[a].seenAt || 0) - (s[b].seenAt || 0));
    for (const k of keys.slice(0, keys.length - maxKeys)) delete s[k];
  }

  return {
    /** A subject's stored stage history ([] when none). */
    stageHistory: (key) => { const e = load().stages[key]; return e ? e.history : []; },
    /** Record a subject's history (changed or not: `seenAt` keeps it from expiring). Writes
     *  only when the history changed, or when the subject was last marked seen a day ago. */
    setStageHistory(key, history, { changed }) {
      const s = load().stages;
      const prev = s[key];
      const t = now();
      const stale = !prev || t - (prev.seenAt || 0) > 24 * 60 * 60 * 1000;
      s[key] = { history, seenAt: changed || stale ? t : prev.seenAt };
      if (changed || stale) { prune(); saveSoon(); }
    },
    /** #506 - the stored to-dos (every state; lib/mc-needs.js decides what each means). */
    todos: () => load().todos.slice(),
    /** #506 - replace the stored to-dos. [now] = true writes at once and returns whether
     *  they are on disk (a park message is recorded BEFORE it is sent, so a crash never sends
     *  it twice; a failed write sends nothing); else soon, and true. */
    setTodos(todos, { now: writeNow = false } = {}) {
      const st = load();
      if (unreadable) return false;
      st.todos = todos.slice();
      if (writeNow) return flush();
      saveSoon();
      return true;
    },
    /** #506 - the "later"s, by card id: {until, at}. */
    later: () => ({ ...load().later }),
    setLater(later) {
      const st = load();
      if (unreadable) return false;
      st.later = { ...later };
      saveSoon();
      return true;
    },
    /** #882 - the "Tell it" records by card id (lib/mc-held.js). */
    tells: () => ({ ...load().tells }),
    setTells(rec, { now: writeNow = false } = {}) {
      const st = load();
      if (unreadable) return false;
      st.tells = { ...rec };
      if (writeNow) return flush();
      saveSoon();
      return true;
    },
    /** #882 - the action cards served lately, by id: a Done pressed on one whose session no longer waits
     *  just now is still its card's. Written only when one is new; a week, the newest SEEN_MAX. */
    seenCard(id) { const e = load().actionsSeen; return Object.hasOwn(e, id) ? e[id].card : null; },
    seeActions(cards) {
      const st = load();
      if (unreadable) return;
      const t = now();
      const fresh = (cards || []).filter((c) => c && c.kind === 'action' && typeof c.id === 'string' && !Object.hasOwn(st.actionsSeen, c.id));
      if (!fresh.length) return;
      for (const c of fresh) { const { rank: _r, done: _d, tell: _t, ...card } = c; st.actionsSeen[c.id] = { card, at: t }; }
      st.actionsSeen = Object.fromEntries(Object.entries(st.actionsSeen).filter(([, v]) => t - v.at <= SEEN_KEEP_MS).sort((a, b) => b[1].at - a[1].at).slice(0, SEEN_MAX));
      saveSoon();
    },
    /** #522 - the Done records of action cards, by card id: {state, why, at, ...} (recordOf). */
    actionsDone: () => ({ ...load().actionsDone }),
    /** #522 - replace them. [now] = true writes at once and returns whether they are on disk
     *  (a Done is recorded BEFORE its message goes out, as a park is); else soon, and true. */
    setActionsDone(rec, { now: writeNow = false } = {}) {
      const st = load();
      if (unreadable) return false;
      st.actionsDone = { ...rec };
      if (writeNow) return flush();
      saveSoon();
      return true;
    },
    /** #512 - every live binding by session id (lib/mc-binding.js prunes the old ones). */
    bindings() {
      const st = load();
      st.bindings = mcBinding.pruneBindings(st.bindings, now());
      return st.bindings;
    },
    /** #512 - the bindings still in use (lib/mc-binding.js applyBindings `used`) are marked
     *  seen now, so a long run keeps its binding; written at most once an hour per binding. */
    touchBindings(ids) {
      const st = load();
      const t = now();
      let write = false;
      for (const id of ids || []) {
        const b = st.bindings[id];
        if (!b) continue;
        if (t - (b.seenAt || 0) > 60 * 60 * 1000) write = true;
        b.seenAt = t;
      }
      if (write) saveSoon();
    },
    /** #512 - record that session `id` was started for a project and subjects. Saved soon. */
    setBinding(id, raw) {
      const b = mcBinding.bindingOf(raw);
      if (typeof id !== 'string' || !id || !b) return false;
      const st = load();
      if (unreadable) return false;
      st.bindings[id] = b;
      st.bindings = mcBinding.pruneBindings(st.bindings, now());
      saveSoon();
      return true;
    },
    /** #523 - the Move-to-line overrides by subject key: {line: {id?, name}, at}. */
    lineOverrides() {
      const st = load();
      const t = now();
      const out = {};
      for (const [k, o] of Object.entries(st.lineOverrides)) if (t - o.at <= OVERRIDE_KEEP_MS) out[k] = o;
      return out;
    },
    /** #523 - put subject `key` on a line (`{id?, name}`), or back on its rules (null). Saved
     *  soon; false when the line is not valid or the file cannot be written. */
    setLineOverride(key, line) {
      if (typeof key !== 'string' || !key || key.length > 300) return false;
      const st = load();
      if (unreadable) return false;
      if (line === null) { delete st.lineOverrides[key]; saveSoon(); return true; }
      const v = mcBinding.lineTarget(line);
      if (!v) return false;
      const t = now();
      const kept = keptOverrides(Object.entries(st.lineOverrides).filter(([k]) => k !== key), t, maxKeys - 1);
      st.lineOverrides = Object.fromEntries([[key, { line: v, at: t }], ...kept]);
      saveSoon();
      return true;
    },
    /** #603 - the work items attached to missions, by lead session id: {key, ref, at}; kept 90 days. */
    attached() {
      const st = load();
      const t = now();
      const out = {};
      for (const [id, a] of Object.entries(st.attached)) if (t - a.at <= OVERRIDE_KEEP_MS) out[id] = a;
      return out;
    },
    /** #603 - attach work item `{key, ref}` to the mission led by session `id`, or detach it (null).
     *  Saved soon; false when it is not valid or the file cannot be written. */
    setAttached(id, item) {
      if (typeof id !== 'string' || !id || id.length > 100) return false;
      const st = load();
      if (unreadable) return false;
      if (item === null) { delete st.attached[id]; saveSoon(); return true; }
      const t = now();
      const v = attachedOf({ ...(item || {}), at: t });
      if (!v) return false;
      const kept = keptOverrides(Object.entries(st.attached).filter(([k]) => k !== id), t, maxKeys - 1);
      st.attached = Object.fromEntries([[id, v], ...kept]);
      saveSoon();
      return true;
    },
    flush,
  };
}

module.exports = { createMcState, attachedOf, KEEP_MS, MAX_KEYS, OVERRIDE_KEEP_MS };
