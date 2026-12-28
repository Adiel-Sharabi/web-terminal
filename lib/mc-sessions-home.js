'use strict';
// #603 - Mission Control: the session list as the home. Every session the person started is a row
// (a mission when it opened others, a single session when it did not); what waits for the person is
// listed above, each with the chain it came down (`mission > child > grandchild`) and the work item it is
// about; a row counts its open work items by stage and its finished ones as one number.
//
// A projection, never a second rule. It reads:
//  - the missions: lib/mc-efforts.js buildEfforts's `efforts` (one per lead session tree: state, doing,
//    sessions with parentId and depth, the cards its live sessions owe in `needsYou` and `todo`);
//  - the subjects: lib/mc-subjects.js buildView's `subjects` (an item's stage, station, sessions, meta);
//  - the tracker details by key: the view's `metaByKey` (lib/tracker-meta.js: type, parent, closed);
//  - the items the person attached to a mission (lib/mc-state.js `attached`, by the lead's id).
// What is its own: which items of a row are FINISHED (counted, not listed - owner, 2026-12-02) and how
// the open rest are counted; a card's chain; who in a row waits on the person. Pure: no I/O.
// docs/mission-control.md "Sessions home (#603)".
const { idleClassOf, owesAnswer } = require('./mc-efforts');
const { stageIndex } = require('./mc-stage');
const { TRACKER_KEY_RE } = require('./mc-subjects');

/// The stages an open item is counted under, in the order a row lists them; `to-start` = no stage yet.
const OPEN_ORDER = Object.freeze(['in-review', 'pr-open', 'fixing', 'planned', 'reproduced', 'triage', 'to-start']);
/// How a finished item is counted: merged (the code is in), tested, or done (the tracker closed it).
const FINISHED_KINDS = Object.freeze(['merged', 'tested', 'done']);

const str = (v) => (typeof v === 'string' && v ? v : null);
const num = (v) => (Number.isFinite(v) ? v : null);

/** How one item of a row counts: `{finished: 'merged'|'tested'|'done'}` or `{open: <OPEN_ORDER entry>}`.
 *  Finished: the tracker closed it or says Done, its stage is tested, or the code is merged (stage
 *  merged, station Merged) - "finished/merged work items are counted, not listed" (owner, 2026-12-02);
 *  every other item finished by lib/mc-efforts.js idleClassOf (every session on it said done) too. */
function itemCountOf(subject) {
  const s = subject || {};
  const stage = s.stage && typeof s.stage.current === 'string' ? s.stage.current : null;
  const station = s.stage && typeof s.stage.station === 'string' ? s.stage.station.trim().toLowerCase() : '';
  if (stage === 'tested') return { finished: 'tested' };
  if (stage === 'merged' || station === 'merged') return { finished: 'merged' };
  if (idleClassOf(s) === 'finished') return { finished: 'done' };
  return { open: stageIndex(stage) >= 0 ? stage : 'to-start' };
}

/** A work item as a row or card names it: `{key, ref, title, type, url}`; null without a key. */
function itemFace(key, subjectByKey, metaByKey) {
  if (typeof key !== 'string' || !key) return null;
  const s = subjectByKey.get(key) || null;
  const m = (s && s.meta) || metaByKey[key] || null;
  return { key, ref: (s && s.ref) || (m && str(m.ref)) || key, title: (m && str(m.title)) || (s && str(s.title)) || null,
    type: (m && str(m.type)) || null, url: (s && str(s.url)) || (m && str(m.url)) || null };
}

/** The item a card is about, with the parent it sits under: `under: {key, ref, title, type, count}` where
 *  `count` is how many of the items the view knows sit under that parent (this one included). */
function cardItem(card, subjectByKey, metaByKey, subjects) {
  const face = itemFace(card.subjectKey, subjectByKey, metaByKey);
  if (!face) return null;
  const s = subjectByKey.get(face.key);
  const m = (s && s.meta) || metaByKey[face.key] || null;
  const p = m && m.parent && typeof m.parent.key === 'string' ? m.parent : null;
  if (!p) return { ...face, under: null };
  const pf = itemFace(p.key, subjectByKey, metaByKey) || { key: p.key, ref: p.ref || p.key, title: null, type: null };
  const count = subjects.filter((x) => x && x.meta && x.meta.parent && x.meta.parent.key === p.key).length;
  return { ...face, under: { key: pf.key, ref: str(p.ref) || pf.ref, title: pf.title, type: pf.type, count: Math.max(1, count) } };
}

/** The chain from a mission's lead down to `sessionId`, lead excluded: [{id, name, depth}], nearest the
 *  lead first. Empty when the card is the lead's own. Walks `parentId` inside the effort only (the tree
 *  is lib/mc-tree.js's, already resolved into the effort's `sessions`), each id once. */
function chainOf(effort, sessionId) {
  const byId = new Map((effort.sessions || []).map((s) => [s.id, s]));
  const out = [];
  const seen = new Set();
  for (let s = byId.get(sessionId); s && s.id !== effort.id && !seen.has(s.id); s = byId.get(s.parentId)) {
    seen.add(s.id);
    out.unshift({ id: s.id, name: s.name || null, depth: Number.isInteger(s.depth) ? s.depth : null });
  }
  return out;
}

/** #917 - the ids a mission's lead has had: its own, then the sessions it replaced, nearest first (`spawn.replaces`, the
 *  chain lib/mc-binding.js follows for a binding). An attachment made before a hand-off is still the mission's. */
function leadIds(id, nodes) {
  const n = (Array.isArray(nodes) ? nodes : []).find((x) => x && x.id === id);
  return [id, ...((n && n.replaces) || [])];
}

/** Attach `item` to the mission [id] leads, or detach it (null). A detach also clears what the sessions it replaced had
 *  (#917), or theirs would show again. `store` is lib/mc-state.js. false = not saved. */
function attach(store, id, item, nodes) {
  return (item ? [id] : leadIds(id, nodes)).every((x) => store.setAttached(x, item));
}

/** The home. `efforts`: buildEfforts's answer; `subjects`: buildView's; `metaByKey`: the view's tracker
 *  details; `attached`: {leadId: {key, ref, at}} (the person's own attachment of an item to a mission). */
function buildSessionsHome({ efforts: view, subjects = [], metaByKey = {}, attached = {}, nodes = [], now = Date.now() }) {
  const ev = view || {};
  const subjectList = (Array.isArray(subjects) ? subjects : []).filter((s) => s && typeof s.key === 'string');
  const subjectByKey = new Map(subjectList.map((s) => [s.key, s]));
  const meta = metaByKey && typeof metaByKey === 'object' ? metaByKey : {};
  const att = attached && typeof attached === 'object' ? attached : {};
  const effortList = Array.isArray(ev.efforts) ? ev.efforts : [];

  // Which mission each session is in (every member, closed ones included: a closed child's item still counts).
  const leadOf = new Map();
  for (const e of effortList) for (const s of e.sessions || []) if (s && !leadOf.has(s.id)) leadOf.set(s.id, e.id);
  // Each mission's items: every subject one of its sessions is on (never capped - buildEfforts lists 60).
  const keysOfLead = new Map();
  for (const s of subjectList) {
    for (const x of s.sessions || []) {
      const lead = x && leadOf.get(x.id);
      if (!lead) continue;
      if (!keysOfLead.has(lead)) keysOfLead.set(lead, new Set());
      keysOfLead.get(lead).add(s.key);
    }
  }

  const waiting = [];
  const rows = [];
  for (const e of effortList) {
    const live = (e.sessions || []).filter((s) => s && !s.closed);
    const kids = live.filter((s) => s.id !== e.id).map((s) => ({ id: s.id, name: s.name || null, server: s.server || null,
      status: s.status || null, depth: s.depth, parentId: s.parentId || null, wait: s.wait || null, verdict: s.verdict || null }));
    const closedCount = (e.sessions || []).filter((s) => s && s.closed && s.id !== e.id).length;

    const open = {};
    const finished = { total: 0 };
    for (const k of FINISHED_KINDS) finished[k] = 0;
    for (const key of keysOfLead.get(e.id) || []) {
      const c = itemCountOf(subjectByKey.get(key));
      if (c.finished) { finished.total += 1; finished[c.finished] += 1; } else open[c.open] = (open[c.open] || 0) + 1;
    }
    const openList = OPEN_ORDER.filter((k) => open[k]).map((k) => ({ stage: k, count: open[k] }));

    // Cards: every card its live sessions owe (the efforts' own list: Answer now's ids), with its chain.
    const cards = [...(e.needsYou || []), ...(e.todo || [])];
    const owed = cards.filter(owesAnswer).sort((a, b) => (num(a.askedAt) || Infinity) - (num(b.askedAt) || Infinity));
    for (const c of cards) {
      const chain = chainOf(e, c.sessionId);
      waiting.push({ ...c, mission: { id: e.id, name: e.name || null, server: e.server || null }, chain,
        item: cardItem(c, subjectByKey, meta, subjectList), owed: owesAnswer(c) });
    }
    // Who in the row waits on the person: the session of its oldest owed card, by generation.
    const first = owed[0] || null;
    const firstChain = first ? chainOf(e, first.sessionId) : [];
    const waitsYou = first ? { count: owed.length, depth: firstChain.length, sessionId: first.sessionId,
      sessionName: first.sessionName || (firstChain.length ? firstChain[firstChain.length - 1].name : e.name) || null,
      what: str(first.title) || str(first.question) || null } : null;

    // The tracker item: the one the person attached; else the lead's own reported item is offered.
    const a = leadIds(e.id, nodes).map((id) => att[id]).find((x) => x && typeof x.key === 'string') || null;
    const item = a ? itemFace(a.key, subjectByKey, meta) : null;
    let suggest = null;
    if (!a) {
      const own = subjectList.find((s) => TRACKER_KEY_RE.test(s.key) && (s.sessions || []).some((x) => x && x.id === e.id));
      if (own) suggest = itemFace(own.key, subjectByKey, meta);
    }

    rows.push({
      id: e.id, name: e.name || null, server: e.server || null, machines: e.machines || [], state: e.state || null,
      single: (e.sessions || []).length === 1, status: (live.find((s) => s.id === e.id) || {}).status || null,
      doing: str(e.doing), verdict: e.verdict || null, startedAt: num(e.startedAt), lastActivity: num(e.lastActivity),
      waitsYou, item, suggest, open: openList, openTotal: openList.reduce((n, o) => n + o.count, 0), finished,
      kids, closedCount, partial: e.partial === true,
    });
  }
  // What waits: the real debts first, oldest ask first; then the ones that may already be answered.
  waiting.sort((x, y) => (y.owed === true) - (x.owed === true) || (num(x.askedAt) || Infinity) - (num(y.askedAt) || Infinity)
    || String(x.id).localeCompare(String(y.id)));
  return { waiting, waitingCount: waiting.filter((w) => w.owed).length, rows, machines: ev.machines || [], servers: ev.servers || [],
    complete: ev.complete === true, generatedAt: ev.generatedAt || now };
}

module.exports = { OPEN_ORDER, FINISHED_KINDS, itemCountOf, chainOf, leadIds, attach, buildSessionsHome };
