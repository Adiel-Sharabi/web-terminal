'use strict';
// --- #1021 step 2: what the bug hunt's manager costs, and how a dry run compares with it -----------
//
// Pure folds for scripts/bug-dispatch.js. `baseline`: the units of the manager's chain of sessions (the usage ledger's own `session`
// records, by local day) over the bug workers' runs that ended that day (its `bh-item` records), and how long a worker waited for its
// manager. `compare`: what the dispatcher would have done against what the runs show was done.

const MIN = 60e3;
const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const median = (l) => { const s = [...l].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null; };
const spread = (l) => ({ n: l.length, median: median(l), p90: l.length ? [...l].sort((a, b) => a - b)[Math.ceil(l.length * 0.9) - 1] : null, max: l.length ? Math.max(...l) : null });

/** The manager's chain: ledger sessions whose name starts with [manager] and that began at or after [from]. */
const chainOf = (records, { manager, from, to }) => records.filter((r) => r.type === 'session' && String(r.name || '').startsWith(manager) && Date.parse(r.start) >= from && Date.parse(r.start) < to);

/** `{days: [{day, units, items, perItem}], units, items, perItem, sessions}`. A session's units are counted whole by day, with its subagents'. */
function costPerItem(records, { manager, from, to }) {
  const days = {};
  const day = (d) => (days[d] = days[d] || { day: d, units: 0, items: 0 });
  const chain = chainOf(records, { manager, from, to });
  for (const r of chain) for (const [d, u] of Object.entries(r.byDay || {})) if (d <= dayOf(to)) day(d).units += Number(u) || 0;
  for (const r of records) {
    const t = r.type === 'bh-item' ? Date.parse(r.finishedAt) : NaN;
    if (t >= from && t < to) day(dayOf(t)).items++;
  }
  const list = Object.values(days).sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => ({ ...d, perItem: d.items ? d.units / d.items : null }));
  const units = list.reduce((n, d) => n + d.units, 0), items = list.reduce((n, d) => n + d.items, 0);
  return { days: list, units, items, perItem: items ? units / items : null, sessions: chain.length };
}

/** Minutes from a worker's final status to its close by the manager. [workers]: `{finishedAt, closedAt}` in ms. */
function handledIn(workers, { from, to }) {
  return spread(workers.filter((w) => w.finishedAt >= from && w.closedAt >= w.finishedAt && w.closedAt < to).map((w) => (w.closedAt - w.finishedAt) / MIN));
}

/** Minutes from a question put to the manager to the next words that session got. [waits]: `{at, answeredAt}` in ms, null = none yet. */
const answeredIn = (waits) => ({ ...spread(waits.filter((w) => w.answeredAt).map((w) => (w.answeredAt - w.at) / MIN)), open: waits.filter((w) => !w.answeredAt).length });

/** The dry run's lines against the real ones: per item, when each would have started and closed it. */
function compare(lines) {
  const items = {};
  const at = (l, k) => { const i = (items[l.item] = items[l.item] || { item: l.item }); if (!(k in i)) i[k] = l; };
  for (const l of lines) {
    if (!l || !l.item) continue;
    if (l.act === 'start') at(l, 'wouldStart');
    else if (l.act === 'close') at(l, 'wouldClose');
    else if (l.act === 'real-start') at(l, 'started');
    else if (l.act === 'real-close') at(l, 'closed');
    else if (l.act === 'manager' || l.act === 'case') at(l, 'asked');
  }
  const list = Object.values(items);
  const lead = (a, b) => spread(list.filter((i) => i[a] && i[b]).map((i) => ((i[b].realAt || i[b].at) - i[a].at) / MIN));
  const only = (a, b) => list.filter((i) => i[a] && !i[b]).map((i) => i.item);
  return {
    items: list, sameStart: list.filter((i) => i.wouldStart && i.started).map((i) => i.item), samePlace: list.filter((i) => i.wouldStart && i.started && i.wouldStart.server === i.started.server).map((i) => i.item),
    onlyScript: only('wouldStart', 'started'), onlyManager: only('started', 'wouldStart'), startLead: lead('wouldStart', 'started'), closeLead: lead('wouldClose', 'closed'), asked: list.filter((i) => i.asked).map((i) => i.item),
  };
}

module.exports = { dayOf, median, spread, chainOf, costPerItem, handledIn, answeredIn, compare };
