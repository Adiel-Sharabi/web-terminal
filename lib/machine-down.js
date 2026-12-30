'use strict';
// --- #1021 One alert when a machine of the cluster goes down ---------------------------------
// The supervisor's scan already asks every machine for its sessions once a minute; this decides, from those answers, when the
// owner is told, by script and with no model. One event = one alert: a machine that stays down is told once, and one that
// comes and goes is told again only after it was up for `rearmMin` without a break.
//
// Measured on the authority's own log, 2026-12-20 to 30: 7 outages of 10 minutes or more over six machines, 105 on a laptop
// that sleeps. So 10 minutes, and a machine named in `sleeps` is told of only when it ANSWERS and web-terminal on it does not.
// Pure: no I/O, `now` is passed in.

const MIN = 60 * 1000;
const GAP_MS = 5 * MIN; // no scan for longer: whoever looks was itself down, so what it saw before proves nothing
const MIN_MISSES = 3;
const DEFAULTS = Object.freeze({ enabled: true, afterMin: 10, rearmMin: 30, sleeps: [], deputy: false });

const _num = (v, d, min) => (Number.isFinite(v) && v >= min ? v : d);
/** Config `machineDown`: `false` or `{enabled: false}` is off; anything malformed keeps its default. */
function downConfig(raw) {
  const c = raw === false ? { enabled: false } : raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: c.enabled !== false, deputy: c.deputy === true,
    afterMin: _num(c.afterMin, DEFAULTS.afterMin, 1), rearmMin: _num(c.rearmMin, DEFAULTS.rearmMin, 0),
    sleeps: Array.isArray(c.sleeps) ? c.sleeps.filter((s) => typeof s === 'string') : [],
  };
}

/** What one poll says of a machine: 'up', 'silent' (nothing answers there), 'broken' (it answers, web-terminal does not), or
 *  null: it says nothing about being down (no token for it, a refused login). */
function readingOf({ ok, reason }) {
  if (ok) return 'up';
  const r = String(reason || '');
  if (/^HTTP 5\d\d$/.test(r) || /ECONNREFUSED|ECONNRESET/.test(r)) return 'broken';
  if (/^HTTP |^no stored token|^not a session list/.test(r)) return null;
  return 'silent';
}

const _spell = (s) => (s && typeof s === 'object' && Number.isFinite(s.seenAt) ? {
  seenAt: s.seenAt, downSince: Number.isFinite(s.downSince) ? s.downSince : null, misses: Number.isFinite(s.misses) ? s.misses : 0,
  upSince: Number.isFinite(s.upSince) ? s.upSince : null, told: Number.isFinite(s.told) ? s.told : null,
} : null);
/** The state file read back: `[[name, spell]]` as a Map (a machine's name is never an object key). */
const readState = (raw) => new Map((Array.isArray(raw) ? raw : []).filter((e) => Array.isArray(e) && typeof e[0] === 'string').map(([n, s]) => [n, _spell(s)]).filter(([, s]) => s));

/**
 * One scan. [servers] `[{name, ok, reason}]`, this machine left out by the caller. -> `{ state, due, back }`: `due`
 * `[{name, since, reading}]` are down long enough and not told yet (the caller tells them and calls [told]); `back` are the
 * names that answer again, so an alert still held for one is dropped.
 */
function step(state, servers, cfg, now) {
  const next = new Map(); const due = []; const back = [];
  for (const s of servers) {
    const old = state.get(s.name) || null;
    const reading = readingOf(s);
    if (!reading) { if (old) next.set(s.name, { ...old, seenAt: now }); continue; }
    if (reading === 'up') {
      const upSince = old && old.upSince !== null && now - old.seenAt <= GAP_MS ? old.upSince : now;
      const told = old && old.told !== null && now - upSince < cfg.rearmMin * MIN ? old.told : null;
      if (old && old.downSince !== null) back.push(s.name);
      next.set(s.name, { seenAt: now, downSince: null, misses: 0, upSince, told });
      continue;
    }
    const asleep = reading === 'silent' && cfg.sleeps.includes(s.name);
    const fresh = !old || old.downSince === null || (old.told === null && now - old.seenAt > GAP_MS);
    // A sleeping machine's silence starts no spell: what counts is how long it has been awake and broken.
    const spell = asleep ? { downSince: null, misses: 0 } : fresh ? { downSince: now, misses: 1 } : { downSince: old.downSince, misses: old.misses + 1 };
    const e = { seenAt: now, ...spell, upSince: null, told: old ? old.told : null };
    next.set(s.name, e);
    if (e.told === null && e.downSince !== null && e.misses >= MIN_MISSES && now - e.downSince >= cfg.afterMin * MIN) due.push({ name: s.name, since: e.downSince, reading });
  }
  return { state: next, due, back };
}

/** [names] were told of (or are held for the end of quiet hours). */
const told = (state, names, now) => new Map([...state].map(([n, s]) => [n, names.includes(n) ? { ...s, told: now } : s]));

const keyOf = (name) => `machine-down|${name}`;
/** The alert of one machine; no `dedupeMs`: [told] is what makes it one. [stuck]: its login page answers though its sessions do not. */
function alertOf(d, { from, stuck = false, now }) {
  const min = Math.round((now - d.since) / MIN);
  const what = stuck ? 'Its web-terminal answers, but its sessions do not: the part that owns the terminals is stuck.'
    : d.reading === 'broken' ? 'The machine itself answers, its web-terminal does not.'
      : 'Nothing answers there: it is off, asleep or has no network.';
  return {
    kind: 'machine-down', key: keyOf(d.name), title: `${d.name} is down`, priority: 4, tags: ['warning'], server: from,
    message: `No answer from ${d.name} for ${min} minutes (seen from ${from}). ${what} You are told once.`,
  };
}

module.exports = { downConfig, readingOf, readState, step, told, keyOf, alertOf, GAP_MS, MIN_MISSES };
