'use strict';
// #589 - Mission Control's ONE home: what the person works on, by project > mission > item, with every
// card that waits on them placed ONCE, where it belongs, so it is read and answered in place.
//
// A projection, never a second rule. It reads:
//  - the missions: lib/mc-efforts.js buildEfforts's `efforts` (one per lead session tree: its state,
//    verdict, sessions, items, and the cards and to-dos its live sessions owe) and `idle` (the work nobody runs);
//  - the cards: the ones Answer now SHOWS and the to-dos My to-do lists (lib/mc-needs.js buildNow, the same
//    ids every other view uses), each with its `project` (its item's, else its session's own - #589);
//  - the projects: lib/projects.js projectsView (`other` is the one for whatever no project claims);
//  - each session's own project: lib/mc-subjects.js buildView `sessionProjects`.
// What is its own: WHERE a mission and a card are shown. A mission is in the project most of its live
// sessions are in (the lead's breaks a tie); a card is on the item it is about when the mission carries that
// item, else on its mission, else (no running mission carries it) on its project. `order` is the cards that
// are a real debt to the person (lib/mc-efforts.js owesAnswer) in the order the screen shows them.
// Pure: no I/O. docs/mission-control.md "Home (#589)".
const { owesAnswer, IDLE_CLASSES } = require('./mc-efforts');
const { ownerWait } = require('./mc-subjects'); // #770

const OTHER = 'other';
/// #662 - the pills a Now row can carry besides a stage (lib/mc-stage.js STAGES): it owes the person an
/// answer, it is stuck, it works, it waits on someone else. The order is the screen's rank.
const PILLS = Object.freeze(['you', 'stuck', 'working', 'waiting']);

/** #662 - THE pill of a Now row: an answer owed here (a card on it, or its holder waits on you) beats
 *  stuck (the holder's verdict is suspect, or it reported the item blocked), which beats the item's
 *  stage; with no stage, whether the holder works now. */
function pillOf({ owed = 0, holder = null, blocked = false, stage = null } = {}) {
  const h = holder || {};
  if (owed > 0 || h.waitOn === 'you') return 'you';
  if (h.stuck || blocked) return 'stuck';
  if (typeof stage === 'string' && stage) return stage;
  return h.status === 'working' ? 'working' : 'waiting';
}

/** #662 - the Now rows, counts and folded rest of a built home ({projects}: their missions and the work
 *  nobody runs, `notRunning`, which holds the efforts view's `idle` and the items only closed sessions held). */
function nowOf(projectsOut, order) {
  const rows = [];
  let closedSessions = 0;
  const owedOf = (list) => list.filter(owesAnswer).length;
  for (const p of projectsOut) {
    for (const m of p.missions) {
      closedSessions += (m.sessions || []).filter((s) => s && s.closed).length;
      const mission = { id: m.id, name: m.name || m.id, project: p.id };
      const liveItems = m.items.filter((i) => i.live);
      for (const i of liveItems) {
        rows.push({ key: i.key, ref: i.ref || null, title: i.title || null, doing: i.doing || null, stage: i.stage || null, station: i.station || null,
          session: i.holder, mission, pill: pillOf({ owed: owedOf([...i.cards, ...i.todo]), holder: i.holder, blocked: i.blocked, stage: i.stage }) });
      }
      if (liveItems.length) continue;
      // A live mission that holds no live item: one row of its own, so nothing running is hidden.
      const live = (m.sessions || []).filter((s) => s && !s.closed);
      const lead = live.find((s) => s.depth === 0) || live[0] || null;
      const holder = lead ? { id: lead.id, name: lead.name || null, server: lead.server || null, status: lead.status || null,
        waitOn: ownerWait(lead, lead.wait ? lead.wait.on : null), stuck: m.state === 'stuck' } : null;
      rows.push({ key: null, ref: null, title: null, doing: m.doing || null, stage: null, station: null, session: holder, mission,
        pill: pillOf({ owed: m.owed, holder }) });
    }
  }
  const rest = { finished: 0, waitsTest: 0, notStarted: 0, stranded: 0, closedSessions };
  const field = { finished: 'finished', 'waits-test': 'waitsTest', 'not-started': 'notStarted', stranded: 'stranded' };
  for (const p of projectsOut) for (const g of p.notRunning) for (const i of g.items || []) if (field[i.cls]) rest[field[i.cls]] += 1;
  return { rows, counts: { owed: order.length, rows: rows.length, stuck: rows.filter((r) => r.pill === 'stuck').length }, rest };
}

/** The project a mission is in: the one most of its live sessions are in (`other` counts only when
 *  nothing else does); a tie goes to the lead's, else to the project first met in the tree's order. */
function missionProjectOf(effort, sessionProjects) {
  const live = (effort.sessions || []).filter((s) => s && !s.closed);
  const tally = new Map();
  for (const s of live) {
    const p = sessionProjects[s.id];
    if (typeof p === 'string' && p !== OTHER) tally.set(p, (tally.get(p) || 0) + 1);
  }
  if (!tally.size) return OTHER;
  const top = Math.max(...tally.values());
  const leaders = [...tally.keys()].filter((p) => tally.get(p) === top);
  const lead = sessionProjects[effort.id];
  if (leaders.includes(lead)) return lead;
  return leaders[0];
}

/** The home. `efforts`: buildEfforts's answer; `cards`: the Answer-now cards (faced); `actions`: buildNow's
 *  `actions`; `projects`: projectsView's list ([{id, name, ...}]); `sessionProjects`: {sessionId: projectId}. */
function buildHome({ efforts: view, cards = [], actions = [], projects = [], sessionProjects = {} }) {
  const ev = view || {};
  const owned = new Set();
  const projOf = sessionProjects && typeof sessionProjects === 'object' ? sessionProjects : {};
  const byProject = new Map();
  const nodeOf = (id) => {
    if (!byProject.has(id)) {
      const p = (Array.isArray(projects) ? projects : []).find((x) => x && x.id === id);
      byProject.set(id, { id, name: p ? p.name || id : (id === OTHER ? 'Other' : id), missions: [], cards: [], todo: [], notRunning: [] });
    }
    return byProject.get(id);
  };
  // The configured projects in their configured order, `other` last (order is settled below).
  for (const p of Array.isArray(projects) ? projects : []) if (p && typeof p.id === 'string') nodeOf(p.id);

  for (const e of Array.isArray(ev.efforts) ? ev.efforts : []) {
    const { needsYou = [], todo = [], items = [], ...rest } = e;
    const itemNodes = items.map((i) => ({ ...i, cards: [], todo: [] }));
    const itemByKey = new Map(itemNodes.map((i) => [i.key, i]));
    const mission = { ...rest, project: missionProjectOf(e, projOf), items: itemNodes, cards: [], todo: [] };
    for (const c of needsYou) {
      owned.add(c.id);
      const it = c.subjectKey ? itemByKey.get(c.subjectKey) : null;
      (it ? it.cards : mission.cards).push(c);
    }
    for (const c of todo) {
      owned.add(c.id);
      const it = c.subjectKey ? itemByKey.get(c.subjectKey) : null;
      (it ? it.todo : mission.todo).push(c);
    }
    mission.owed = [...needsYou, ...todo].filter(owesAnswer).length;
    nodeOf(mission.project).missions.push(mission);
  }
  // A card no running mission carries (the dispatcher's own, one whose tree has closed): on its project.
  const projectKey = (c) => (typeof c.project === 'string' && c.project ? c.project : OTHER);
  for (const c of Array.isArray(cards) ? cards : []) if (c && !owned.has(c.id)) nodeOf(projectKey(c)).cards.push(c);
  for (const c of Array.isArray(actions) ? actions : []) if (c && !owned.has(c.id)) nodeOf(projectKey(c)).todo.push(c);
  const lineProject = (line) => (line && typeof line.project === 'string' && line.project ? line.project : OTHER);
  for (const g of Array.isArray(ev.idle) ? ev.idle : []) nodeOf(lineProject(g.line)).notRunning.push({ ...g, items: [...(g.items || [])] });
  // #662 - an item of a running mission that only its closed sessions held (a child that finished and
  // closed) is work nobody runs now: folded with it, by its line, once - never where a live session holds it.
  const liveKeys = new Set();
  for (const p of byProject.values()) for (const m of p.missions) for (const i of m.items) if (i.live) liveKeys.add(i.key);
  const folded = new Set();
  for (const p of [...byProject.values()]) {
    for (const m of p.missions) {
      for (const i of m.items) {
        if (i.live || liveKeys.has(i.key) || folded.has(i.key)) continue;
        folded.add(i.key);
        const lineId = i.line ? i.line.id : null;
        const into = nodeOf(lineProject(i.line)).notRunning;
        let g = into.find((x) => (x.line ? x.line.id : null) === lineId);
        if (!g) { g = { line: i.line || null, items: [] }; into.push(g); }
        g.items.push({ key: i.key, ref: i.ref, title: i.title, stage: i.stage, station: i.station, cls: i.cls, updatedAt: i.updatedAt == null ? null : i.updatedAt });
        g.items.sort((a, b) => IDLE_CLASSES.indexOf(a.cls) - IDLE_CLASSES.indexOf(b.cls));
      }
    }
  }

  // Projects: the most owed first, then the most missions running, then configured order; `other` last.
  // A project with nothing running, nothing owed and nothing waiting to be started is left out.
  const configured = [...byProject.keys()];
  const owedIn = (p) => [...p.cards, ...p.todo].filter(owesAnswer).length + p.missions.reduce((n, m) => n + m.owed, 0);
  const out = [...byProject.values()]
    .map((p) => ({ ...p, owed: owedIn(p), running: p.missions.length }))
    .filter((p) => p.running || p.cards.length || p.todo.length || p.notRunning.length)
    .sort((a, b) => (a.id === OTHER) - (b.id === OTHER) || b.owed - a.owed || b.running - a.running
      || configured.indexOf(a.id) - configured.indexOf(b.id));

  // The person's debts in screen order: a project's own cards and to-dos, then each mission's own, then its items'.
  const order = [];
  const push = (list) => { for (const c of list) if (owesAnswer(c)) order.push(c.id); };
  for (const p of out) {
    push(p.cards); push(p.todo);
    for (const m of p.missions) {
      push(m.cards); push(m.todo);
      for (const i of m.items) { push(i.cards); push(i.todo); }
    }
  }
  return { projects: out, order, now: nowOf(out, order), machines: ev.machines || [], servers: ev.servers || [], complete: ev.complete === true,
    generatedAt: ev.generatedAt || null };
}

module.exports = { OTHER, PILLS, missionProjectOf, pillOf, buildHome };
