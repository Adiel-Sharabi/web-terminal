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
const { owesAnswer } = require('./mc-efforts');

const OTHER = 'other';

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
  for (const g of Array.isArray(ev.idle) ? ev.idle : []) {
    const pid = g.line && typeof g.line.project === 'string' && g.line.project ? g.line.project : OTHER;
    nodeOf(pid).notRunning.push(g);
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
  return { projects: out, order, machines: ev.machines || [], servers: ev.servers || [], complete: ev.complete === true,
    generatedAt: ev.generatedAt || null };
}

module.exports = { OTHER, missionProjectOf, buildHome };
