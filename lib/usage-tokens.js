'use strict';
// --- One session's tokens, out of the fleet ledger and into it ------------------------------
//
// OUT: what one web-terminal session used so far (`tokensOf`), for GET /api/sessions/:id/recap and so for wt_session.
// IN: the use of a chat that has no transcript on any of our machines (Claude in the cloud), which it reports itself
// with POST /api/usage/external (wt_usage). It is an ordinary `session` record, so every report counts it. The report
// holds TOTALS so far, keyed by source + id: a repeat replaces, and never adds up.
//
// Pure: the caller passes the records and the clock.

const { unitsOf } = require('./usage-weights');
const { localDay } = require('./usage-session');
const { oneRecordPerSession } = require('./usage-report');
const { sessionPrice, priceName } = require('./model-prices');
const { parseModel } = require('./model-flag');

const SOURCE_RE = /^[a-z][a-z0-9-]{1,30}$/;
const ID_RE = /^[A-Za-z0-9_-]{6,80}$/;
/** On top of the one model-name check (lib/model-flag.js): a family and a version (opus-5-6). The name is a key of the
 *  reports, so an alias (`opus`) or a bare word (`constructor`) is none. */
const VERSIONED = /^[a-z]+-\d/;
/** The report's count fields -> the ledger's. All four are required: a total that leaves one out is no total. */
const COUNTS = Object.freeze({ input: 'in', output: 'out', cacheWrite: 'cw', cacheRead: 'cr' });
const KEYS = Object.freeze(['source', 'id', 'model', ...Object.keys(COUNTS), 'cost']);
// Far over any one chat, and low enough that a wrong report cannot drown the fleet's own figures.
const COUNT_MAX = 5e9;
const COST_MAX = 1e5;
/** Reports that change something, an hour, for one server: the ledger only grows, and every machine keeps a copy. */
const PER_HOUR_MAX = 60;

/** The body of POST /api/usage/external: `{value: {sid, source, model, tok, usd}}` or `{error}`. */
function parseExternal(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).find((k) => !KEYS.includes(k));
  if (extra) return { error: `unknown field ${JSON.stringify(extra.slice(0, 30))}: give ${KEYS.join(', ')}` };
  if (typeof b.source !== 'string' || !SOURCE_RE.test(b.source)) return { error: 'source must be a short name in small letters, digits and -' };
  if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return { error: 'id must be the session\'s id: 6 to 80 letters, digits, _ or -' };
  const model = typeof b.model === 'string' ? priceName(b.model.trim()) : '';
  if (!parseModel(model).model || !VERSIONED.test(model)) return { error: 'model must be a model name, such as opus-5-6' };
  const tok = {};
  for (const [k, to] of Object.entries(COUNTS)) {
    if (!Number.isSafeInteger(b[k]) || b[k] < 0 || b[k] > COUNT_MAX) return { error: `${k} must be a whole number of tokens, the total so far` };
    tok[to] = b[k];
  }
  if (b.cost !== undefined && (typeof b.cost !== 'number' || !(b.cost >= 0 && b.cost <= COST_MAX))) return { error: 'cost must be dollars at list price, or left out' };
  // Such a chat caches for an hour (its reported cost is the 1-hour write price), and a report does not split them.
  tok.cw1h = tok.cw;
  return { value: { sid: `${b.source}:${b.id}`, source: b.source, model, tok, usd: b.cost === undefined ? null : b.cost } };
}

/** The units of each day once the total is [units]: what was added since [had] is today's; a total that shrank takes
 *  the difference off the newest days. The days always add up to [units]. */
function daysOf(had, units, today) {
  const days = { ...(had || {}) };
  let diff = units - Object.values(days).reduce((n, u) => n + u, 0);
  if (diff > 0) days[today] = (days[today] || 0) + diff;
  for (const d of Object.keys(days).sort().reverse()) {
    if (diff >= 0) break;
    const cut = Math.min(days[d], -diff);
    days[d] -= cut; diff += cut;
    if (!days[d]) delete days[d];
  }
  return days;
}

/** The ledger draft for checked report [v], from this [origin] at [now], or null when it says nothing new. [records]: the
 *  fleet's, so a report that reaches another server the next time goes on from the last one. */
function externalDraft(v, records, { origin, now }) {
  const prev = oneRecordPerSession(records.filter((r) => r.type === 'session' && r.sid === v.sid))[0] || null;
  const units = Math.round(unitsOf(v.tok));
  const same = prev && Object.hasOwn(prev.models || {}, v.model) && (prev.usd ?? null) === v.usd && Object.entries(v.tok).every(([k, n]) => (prev.tok || {})[k] === n);
  if (same) return null;
  const at = new Date(now).toISOString();
  return {
    type: 'session', key: `${origin}|${v.sid}`, sid: v.sid, start: (prev && prev.start) || at, end: at, project: null, wtId: null, name: v.source, cls: 'external',
    tok: v.tok, units, models: { [v.model]: { calls: 0, units } }, byDay: daysOf(prev && prev.byDay, units, localDay(now)), ...(v.usd === null ? {} : { usd: v.usd }),
  };
}

/** What web-terminal session [wtId] used so far, every conversation it ran and their subagents: `{in, out, cw, cr, usd, at}`, or
 *  null when the ledger has nothing of it yet. `usd` (list price) is null when a model has no price; `at`: when it was last counted. */
function tokensOf(records, wtId) {
  const id = String(wtId || '').toLowerCase();
  const mine = oneRecordPerSession(records.filter((r) => r.type === 'session' && id && String(r.wtId || '').toLowerCase() === id));
  if (!mine.length) return null;
  const t = { in: 0, out: 0, cw: 0, cr: 0, usd: 0, at: null };
  for (const r of mine) {
    for (const k of ['in', 'out', 'cw', 'cr']) t[k] += (r.tok && r.tok[k]) || 0;
    const p = sessionPrice(r);
    t.usd = t.usd === null || p.unpricedUnits > 0 ? null : t.usd + p.usd;
    if (!t.at || r.at > t.at) t.at = r.at;
  }
  if (t.usd !== null) t.usd = Math.round(t.usd * 100) / 100;
  return t;
}

module.exports = { PER_HOUR_MAX, COUNT_MAX, parseExternal, externalDraft, daysOf, tokensOf };
