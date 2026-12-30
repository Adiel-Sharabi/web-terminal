'use strict';
// --- #1021 One alert when a machine of the cluster goes down ---------------------------------
// The supervisor's scan already asks every machine for its sessions once a minute; this decides, from those answers, when the
// owner is told, by script and with no model. One event = one alert: a machine that stays down is told once, and one that
// comes and goes is told again only after it was up for `rearmMin` without a break.
//
// Measured on the authority's own log, 2026-12-20 to 30: 7 outages of 10 minutes or more over six machines, 105 on a laptop
// that sleeps. So 10 minutes, and a machine named in `sleeps` is told of only when it ANSWERS and web-terminal on it does not.
// When NOTHING answers, two machines or more, the likely fault is the watcher's own network: that is one alert of its own (ALONE).
// Pure: no I/O, `now` is passed in.

const MIN = 60 * 1000;
const GAP_MS = 5 * MIN; // no scan for longer: whoever looks was itself down, so what it saw before proves nothing
const MIN_MISSES = 3;
const ALONE = ''; // the entry of "no machine answers"; no machine has this name
const RETRY_MIN = [1, 5, 15]; // an alert that could not be sent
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

/** What one poll says of a machine: 'up' (it answered, a refusal too), 'silent' (nothing answers there), 'broken' (the machine
 *  answers, web-terminal on it does not), 'stuck' (web-terminal answers, its sessions do not: [web], a second request that never
 *  touches the worker), or null: it was not asked. */
function readingOf({ ok, reason, web }) {
  if (ok) return 'up';
  const r = String(reason || '');
  if (r === 'no stored token') return null;
  if (/^HTTP [1-4]\d\d$|^not a session list$/.test(r)) return 'up';
  if (web) return 'stuck';
  return /^HTTP |ECONNREFUSED|ECONNRESET/.test(r) ? 'broken' : 'silent';
}

const _spell = (s) => (s && typeof s === 'object' && Number.isFinite(s.seenAt) ? {
  seenAt: s.seenAt, downSince: Number.isFinite(s.downSince) ? s.downSince : null, misses: Number.isFinite(s.misses) ? s.misses : 0,
  upSince: Number.isFinite(s.upSince) ? s.upSince : null, told: Number.isFinite(s.told) ? s.told : null,
} : null);
/** The state file read back: `[[name, spell]]` as a Map (a machine's name is never an object key). */
const readState = (raw) => new Map((Array.isArray(raw) ? raw : []).filter((e) => Array.isArray(e) && typeof e[0] === 'string').map(([n, s]) => [n, _spell(s)]).filter(([, s]) => s));

/**
 * One scan. [servers] `[{name, ok, reason, web, watch}]`, this machine left out by the caller; `watch: false` = asked only to
 * learn whether anything answers. -> `{ state, due, back }`: `due` `[{name, since, reading, names}]` are down long enough and
 * not told yet (the caller tells them and calls [told]); `back` are the names that answer again.
 */
function step(state, servers, cfg, now) {
  const next = new Map(); const due = []; const back = [];
  const gapMs = Math.max(GAP_MS, cfg.gapMs || 0);
  const note = (name, reading, asleep, names) => {
    const old = state.get(name) || null;
    if (reading === 'up') {
      const upSince = old && old.upSince !== null && now - old.seenAt <= gapMs ? old.upSince : now;
      const told = old && old.told !== null && now - upSince < cfg.rearmMin * MIN ? old.told : null;
      if (old && old.upSince === null) back.push(name);
      next.set(name, { seenAt: now, downSince: null, misses: 0, upSince, told });
      return;
    }
    // Not known, or a sleeping machine's silence: no spell runs. What counts is how long it was seen down.
    const none = !reading || asleep;
    const fresh = !old || old.downSince === null || (old.told === null && now - old.seenAt > gapMs);
    const spell = none ? { downSince: null, misses: 0 } : fresh ? { downSince: now, misses: 1 } : { downSince: old.downSince, misses: old.misses + 1 };
    const e = { seenAt: now, ...spell, upSince: null, told: old ? old.told : null };
    if (reading || old) next.set(name, e);
    if (e.told === null && e.downSince !== null && e.misses >= MIN_MISSES && now - e.downSince >= cfg.afterMin * MIN) due.push({ name, since: e.downSince, reading, ...(names ? { names } : {}) });
  };
  const seen = servers.map((s) => ({ name: s.name, watch: s.watch !== false, reading: readingOf(s), sleeps: cfg.sleeps.includes(s.name) }));
  const silent = seen.filter((s) => s.reading === 'silent' && !s.sleeps);
  const alone = silent.length > 1 && seen.every((s) => !s.reading || s.reading === 'silent');
  for (const s of seen) if (s.watch) note(s.name, alone && s.reading ? null : s.reading, s.reading === 'silent' && s.sleeps);
  if (alone || state.has(ALONE)) note(ALONE, alone ? 'silent' : seen.some((s) => s.reading) ? 'up' : null, false, silent.map((s) => s.name));
  return { state: next, due, back };
}

/** [names] were told of (or are held for the end of quiet hours). */
const told = (state, names, now) => new Map([...state].map(([n, s]) => [n, names.includes(n) ? { ...s, told: now } : s]));

/** The word about [names] never reached the owner (it was held, and they answered again first): their next outage is a new one. */
const untold = (state, names) => told(state, names, null);
/** May an alert that failed [n] times, last at [at], be sent again now? */
const mayRetry = (f, now) => !f || now - f.at >= RETRY_MIN[Math.min(f.n, RETRY_MIN.length) - 1] * MIN;

const keyOf = (name) => `machine-down|${name}`;
const WHAT = {
  stuck: 'Its web-terminal answers, but its sessions do not: the part that owns the terminals is stuck.',
  broken: 'The machine itself answers, its web-terminal does not.',
  silent: 'Nothing answers there: it is off, asleep or has no network.',
};
/** The alert of one [due] entry; no `dedupeMs`: [told] is what makes it one. */
function alertOf(d, { from, now }) {
  const min = Math.round((now - d.since) / MIN);
  const own = d.name === ALONE;
  return {
    kind: 'machine-down', key: keyOf(d.name), title: own ? `${from} reaches no other machine` : `${d.name} is down`, priority: 4, tags: ['warning'], server: from,
    message: own ? `No answer from ${d.names.join(', ')} for ${min} minutes. The network of ${from} may be down, or all of them are. You are told once.`
      : `No answer from ${d.name} for ${min} minutes (seen from ${from}). ${WHAT[d.reading]} You are told once.`,
  };
}

module.exports = { downConfig, readingOf, readState, step, told, untold, mayRetry, keyOf, alertOf, ALONE, GAP_MS, MIN_MISSES };
