'use strict';
// #1034 - each Claude account's use of its week over time, and where its pace leads.
//
// Scripts only: Claude pushes its weekly percentage to every server with its status line
// (POST /api/claude-status), so nothing here ever asks a model or Anthropic. This is the pure
// part; server.js owns the log, the peers and the routes.
//
// WHOSE READING IS IT? A payload names no account, and a session may report the account before
// a switch for hours, with a fresh timestamp (#974). It does name the weekly window's RESET
// TIME, which is per account. So readings are filed by window, never by "who is logged in
// here", and a window is given its account by a PROVEN reading (lib/account-autoswitch.js
// countsSince: a response that began after the last switch). An account's weeks end at the same
// moment of the week, so that moment (the PHASE) is what an account owns: a window nobody proved
// belongs to its phase's account, and the FIRST proof of a phase stands. A later one that says
// otherwise is a session still on the old account after a login this server did not see change.
//
// A window's use only grows, so a session that re-renders an old number is outvoted by the
// running maximum. (If Anthropic ever lowered a percentage inside one window, this would show
// the old one until that window ends.)
//
// THE PERCENTAGE IS A WHOLE NUMBER, so a short pace is coarse: a rise under ROUGH_BELOW points
// is marked `rough`. Watched live it rises one point at a time; a jump of several means nobody was
// reporting in between (machines asleep, the account used elsewhere), so it is spread evenly over that
// gap, never counted as used in the minute it was first seen.

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
const PACE_HOURS = Object.freeze([1, 2, 3, 6, 24]);
const KEEP_MS = 22 * 24 * HOUR;     // three weeks of points
const MAX_POINTS = 2000;            // per machine; a week is at most 100 rises per account
const WINDOW_STEP = 5 * 60 * 1000;  // reset times this close are one window (they fall on the hour)
const ROUGH_BELOW = 3;
const SPARE_BELOW = 90;             // a forecast under this leaves allowance unused
const ADVISE_BELOW = 95;            // an account this far spent is not one to send work to

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pctOf = (v) => { const n = num(v); return n !== null && n >= 0 && n <= 100 ? n : null; };
const windowKey = (reset) => Math.round(reset / WINDOW_STEP);
const phaseKey = (reset) => windowKey(reset) % (WEEK / WINDOW_STEP);
const accountOf = (v) => (typeof v === 'string' && /^[^\s\u0000-\u001f<>]{1,100}$/.test(v) ? v : null);

/** One stored or received point, re-read field by field; null when it is not one. A reading of a
 *  window that had ended, or that ends more than a week later, is not one either. */
function cleanPoint(p) {
  if (!p || typeof p !== 'object') return null;
  const at = num(p.at), reset = num(p.reset), pct = pctOf(p.pct);
  if (at === null || reset === null || pct === null || at <= 0) return null;
  if (reset <= at || reset - at > WEEK + HOUR) return null;
  const account = accountOf(p.account);
  return { at, reset, pct, ...(account ? { account } : {}) };
}

/** This machine's points and what it last saw of each window. [points] are the stored ones. */
function createRecorder(points = [], now = Date.now()) {
  const kept = [];
  const windows = new Map(); // key -> { max, seen }
  const owners = new Map();  // phase -> the account that first proved it
  const fold = (p) => {
    const k = windowKey(p.reset), phase = phaseKey(p.reset);
    const w = windows.get(k) || { max: -1, seen: 0 };
    windows.set(k, w);
    const proof = !!p.account && !owners.has(phase);
    if (proof) owners.set(phase, p.account);
    else if (p.account !== owners.get(phase)) delete p.account;
    w.seen = Math.max(w.seen, p.at);
    const news = p.pct > w.max || proof;
    w.max = Math.max(w.max, p.pct);
    if (news) kept.push(p);
    return news;
  };
  const prune = (t) => {
    while (kept.length && (t - kept[0].at > KEEP_MS || kept.length > MAX_POINTS)) kept.shift();
    for (const [k, w] of windows) if (t - w.seen > KEEP_MS) windows.delete(k);
  };
  points.map(cleanPoint).filter(Boolean).sort((a, b) => a.at - b.at).forEach(fold);
  prune(now);
  return {
    /** Folds one reading in; returns the point to store, or null when it says nothing new. */
    note(reading) {
      const p = cleanPoint(reading);
      if (!p || !fold(p)) return null;
      prune(p.at);
      return p;
    },
    points: () => kept.slice(),
    seen: () => [...windows].map(([k, w]) => ({ reset: k * WINDOW_STEP, at: w.seen })),
  };
}

/** The percentage used at [t] by a rising [series] of a window that began at [start]; null when
 *  the readings do not reach back that far. */
function usedAt(series, start, t) {
  if (t <= start) return 0;
  let i = -1;
  while (i + 1 < series.length && series[i + 1][0] <= t) i++;
  if (i < 0) return series.length && series[0][1] <= 1 ? 0 : null; // first seen at 0 or 1%: before it, nothing
  const [at, pct] = series[i];
  const next = series[i + 1];
  return next && next[1] - pct > 1 ? pct + (next[1] - pct) * ((t - at) / (next[0] - at)) : pct;
}

/** Where a pace leads: `out` (spent before the reset), `spare` (allowance left unused), `even`. */
function forecast({ used, reset, now, perHour }) {
  const atReset = used + perHour * ((reset - now) / HOUR);
  const emptyAt = used >= 100 ? now : perHour > 0 && atReset >= 100 ? Math.round(now + ((100 - used) / perHour) * HOUR) : null;
  return { atReset: Math.round(atReset * 10) / 10, emptyAt, verdict: emptyAt !== null ? 'out' : atReset < SPARE_BELOW ? 'spare' : 'even' };
}

function paceOver(hours, { series, start, used, reset, now }) {
  const since = now - hours * HOUR;
  const from = usedAt(series, start, since);
  if (from === null) return { hours, gained: null, perHour: null, atReset: null, emptyAt: null, verdict: null, rough: false };
  const span = Math.min(hours, (now - start) / HOUR);
  const gained = Math.round(Math.max(0, used - from) * 10) / 10;
  const perHour = span > 0 ? gained / span : 0;
  return { hours, gained, perHour: round3(perHour), ...forecast({ used, reset, now, perHour }), rough: gained < ROUGH_BELOW };
}
const round3 = (v) => Math.round(v * 1000) / 1000;

/** The pace that says most about the rest of the week: the last 24 hours', else the whole week's so far. */
const longPace = (a) => a.paces.find((p) => p.hours === 24 && !p.week && p.verdict !== null) || a.paces.find((p) => p.week) || null;

/** Every machine's points filed by weekly window, each window with the account that owns it, oldest reset first. */
function foldMachines(machines, now) {
  const windows = new Map(); // key -> { reset, points, seen }
  const votes = new Map();   // phase -> Map(account -> { n, at }): one vote per machine, its first proof
  const at = (reset) => {
    const k = windowKey(reset);
    if (!windows.has(k)) windows.set(k, { reset: k * WINDOW_STEP, points: [], seen: 0 });
    return windows.get(k);
  };
  for (const m of machines) {
    const proven = new Map();
    // A point from the future is a clock that is wrong, and would outlive the real window.
    for (const p of (m.points || []).map(cleanPoint).filter((x) => x && x.at <= now + HOUR)) {
      const w = at(p.reset);
      w.points.push(p);
      w.seen = Math.max(w.seen, p.at);
      const first = proven.get(phaseKey(p.reset));
      if (p.account && (!first || p.at < first.at)) proven.set(phaseKey(p.reset), p);
    }
    for (const [phase, p] of proven) {
      if (!votes.has(phase)) votes.set(phase, new Map());
      const v = votes.get(phase).get(p.account) || { n: 0, at: p.at };
      votes.get(phase).set(p.account, { n: v.n + 1, at: Math.min(v.at, p.at) });
    }
    for (const s of m.seen || []) {
      const reset = num(s && s.reset), t = num(s && s.at);
      if (reset !== null && t !== null && t <= now + HOUR && windows.has(windowKey(reset))) at(reset).seen = Math.max(at(reset).seen, t);
    }
  }
  const all = [...windows.values()].sort((a, b) => a.reset - b.reset);
  // Most machines win; between equals the earlier proof.
  const ownerOf = (phase) => [...(votes.get(phase) || [])].sort(([, a], [, b]) => b.n - a.n || a.at - b.at)[0]?.[0] || null;
  for (const w of all) w.account = ownerOf(phaseKey(w.reset));

  return all;
}

/**
 * The cluster's accounts from every machine's points.
 * [machines]: `[{ name, state, account, saved: [email], points, seen: [{reset, at}] }]`.
 */
function buildView({ machines, now }) {
  const all = foldMachines(machines, now);
  const by = new Map();
  const entry = (key, account) => { if (!by.has(key)) by.set(key, { key, account, windows: [], on: [] }); return by.get(key); };
  for (const w of all) entry(w.account || `?${phaseKey(w.reset)}`, w.account).windows.push(w);
  for (const m of machines) {
    for (const s of m.saved || []) if (accountOf(s)) entry(s, s);
    if (accountOf(m.account)) entry(m.account, m.account).on.push(m.name);
  }
  const accounts = [...by.values()].map((e) => accountView(e, now)).filter(Boolean)
    .sort((a, b) => String(a.account || '~').localeCompare(String(b.account || '~')));
  return { generatedAt: now, paceHours: PACE_HOURS, accounts, advice: adviceOf(accounts) };
}

function accountView({ key, account, windows, on }, now) {
  const live = windows.filter((w) => w.reset > now).pop() || null;
  const past = windows.filter((w) => w.reset <= now).pop() || null;
  if (!live && !past && !account) return null;
  // The week before the one shown, and only that one.
  const lastBefore = (start) => (past && windowKey(past.reset) === windowKey(start) ? { used: Math.max(...past.points.map((p) => p.pct)), reset: past.reset } : null);
  const base = { key, account, on, last: null };
  if (!live) {
    if (!past) return { ...base, used: null, reset: null, start: null, readAt: null, assumed: false, series: [], needPerHour: null, paces: [] };
    // Its week turned over and nothing has run on it since: nothing used, and the next reset
    // is the same moment of the week. Said as assumed, never as a reading.
    const reset = past.reset + WEEK * Math.ceil((now - past.reset + 1) / WEEK);
    return { ...base, last: lastBefore(reset - WEEK), used: 0, reset, start: reset - WEEK, readAt: null, assumed: true, series: [], needPerHour: round3(100 / ((reset - now) / HOUR)), paces: [] };
  }
  const start = live.reset - WEEK;
  const series = [];
  for (const p of live.points.sort((a, b) => a.at - b.at)) if (!series.length || p.pct > series[series.length - 1][1]) series.push([p.at, p.pct]);
  const used = series[series.length - 1][1];
  const facts = { series, start, used, reset: live.reset, now };
  return {
    ...base, last: lastBefore(start), used, reset: live.reset, start, readAt: live.seen, assumed: false, series,
    // The pace that would spend exactly all of it by the reset.
    needPerHour: round3((100 - used) / ((live.reset - now) / HOUR)),
    // The last one is the whole week so far: it needs no history, so it is always known.
    paces: [...PACE_HOURS.map((h) => paceOver(h, facts)), { ...paceOver((now - start) / HOUR, facts), hours: Math.round((now - start) / HOUR), week: true }],
  };
}

/**
 * Each account's use of its week as of each whole hour in (from, to], by the same window and owner
 * rules as buildView: `[{t, account, used, reset}]`, oldest first. An hour before a window's first
 * reading, or of a window nobody proved, has no row: not recorded is never zero. A window's last row
 * is the first hour at or after its reset: what it stood at when it ended.
 */
function hourlyRows({ machines, from, to }) {
  const rows = [];
  const windows = foldMachines(machines, to).filter((w) => w.account);
  for (const w of windows) w.points.sort((a, b) => a.at - b.at);
  for (let t = Math.floor(from / HOUR) * HOUR + HOUR; t <= to; t += HOUR) {
    for (const w of windows) {
      if (w.reset <= t - HOUR || w.reset - WEEK >= t) continue;
      let used = null;
      for (const p of w.points) { if (p.at > t) break; used = Math.max(used ?? 0, p.pct); }
      if (used !== null) rows.push({ t, account: w.account, used, reset: w.reset });
    }
  }
  return rows;
}

/** Of [rows], those [had] does not say already: a new hour of a window, or a higher number for one. */
function newRows(had, rows) {
  const key = (r) => `${r.account}|${r.t}|${windowKey(r.reset)}`;
  const top = new Map();
  for (const r of had) if (r && num(r.used) !== null) top.set(key(r), Math.max(top.get(key(r)) ?? -1, r.used));
  return rows.filter((r) => r.used > (top.get(key(r)) ?? -1));
}

/**
 * The points of its week each account spent in [from, to): `[{account, gained, used}]` by account.
 * A week of ours spans two of an account's windows: each window counts from what it stood at when
 * [from] came (0 for one that began after). `gained` is null when that is not recorded: a part is
 * never shown as the whole, so also for a window begun in a week whose start the log does not reach.
 * `used` is what the account stood at when the week ended: null when its last window had ended.
 */
function weekGains(rows, from, to) {
  const windows = new Map(); // account|window -> { account, reset, base, top, first }
  let fromTheStart = false; // the log holds an hour at or before the week's start
  for (const r of rows) {
    if (!r || !accountOf(r.account) || pctOf(r.used) === null || num(r.t) === null || num(r.reset) === null) continue;
    if (r.t <= from) fromTheStart = true;
    if (r.t > to || r.reset <= from) continue;
    const key = `${r.account}|${windowKey(r.reset)}`;
    const w = windows.get(key) || { account: r.account, reset: r.reset, base: null, top: null, first: r };
    windows.set(key, w);
    if (r.t <= from) w.base = Math.max(w.base ?? 0, r.used);
    if (r.t < w.first.t) w.first = r;
    w.top = Math.max(w.top ?? 0, r.used);
  }
  const by = new Map();
  for (const w of [...windows.values()].sort((a, b) => a.reset - b.reset)) {
    const a = by.get(w.account) || { account: w.account, gained: 0, used: 0 };
    by.set(w.account, a);
    const began = w.reset - WEEK;
    // first seen at 0 or 1%: before it, nothing (usedAt's rule)
    const base = began >= from
      ? (began === from || fromTheStart ? 0 : null) // what the window before it spent in this week is unrecorded
      : w.base ?? (w.first.used <= 1 ? 0 : null);
    if (base === null) a.gained = null;
    else if (a.gained !== null) a.gained += w.top - base;
    a.used = w.reset < to ? null : w.top;
  }
  return [...by.values()].map((a) => ({ ...a, gained: a.gained === null ? null : Math.round(a.gained * 10) / 10 }))
    .sort((a, b) => a.account.localeCompare(b.account));
}

/** Which account new work should go to: the one that must be used FASTEST to be used up by its
 *  reset, among those not already spoken for. `spent`: hardly anything left. `ease`: those whose
 *  long pace runs out before their reset, never on a rough pace (the first point of a week is a
 *  high pace). Null `use` when there is no choice to make. */
function adviceOf(accounts) {
  const known = accounts.filter((a) => a.account && a.used !== null);
  const spent = known.filter((a) => a.used >= ADVISE_BELOW);
  const ease = known.filter((a) => !spent.includes(a) && longPace(a)?.verdict === 'out' && !longPace(a).rough);
  const open = known.filter((a) => !spent.includes(a) && !ease.includes(a));
  const use = known.length > 1 ? open.sort((a, b) => b.needPerHour - a.needPerHour)[0] || null : null;
  return { use: use ? use.key : null, ease: ease.map((a) => a.key), spent: spent.map((a) => a.key) };
}

module.exports = { HOUR, WEEK, PACE_HOURS, KEEP_MS, MAX_POINTS, cleanPoint, createRecorder, usedAt, forecast, buildView, hourlyRows, weekGains, newRows };
