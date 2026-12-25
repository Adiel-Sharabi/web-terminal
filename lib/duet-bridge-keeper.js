'use strict';
// #774 - the Duet bridge KEEPER: the pure half. scripts/duet-bridge-keeper.js does the I/O (the registry files, the
// server, ntfy, the boot task); every RULE lives here so tests/duet-bridge-keeper.spec.js proves it with a fake clock and
// fake observations, no machine, no network.
//
// The keeper keeps the bridge (lib/duet-bridge.js, #773) running across reboots and web-terminal restarts and says so when it
// cannot. It owns no policy about WHAT the bridge does, and it NEVER types into the bridge: its composer may hold the owner's
// draft. A dropped Remote-Control link while claude is alive is not restarted (claude reconnects itself; an idle lost link has
// no file signal) and no screen text is read to guess otherwise (a detector that matches text is the bug class of #138).
//
// `step(state, observation, now) -> {state, actions}` is the whole machine. An action is `restart`, `push` or `log`; the I/O
// performs it and reports back through `noteResult`. Liveness is the claude PROCESS: `claude-home/sessions/<pid>.json` exists,
// the pid is alive and its start time is the one the file recorded (a recycled pid is another process).

const path = require('path');
const { isRestartMarker } = require('./duet-bridge');

const POLL_MS = 60000;
/** K3: no ALIVE claude for this many polls in a row before a restart (covers the kit's 90 s start budget and a restore re-running the wrapper). */
const DOWN_CONFIRM_POLLS = 3;
/** K4: a server that does not answer, with no claude alive, alerts once after this long. */
const SERVER_DOWN_ALERT_MS = 10 * 60000;
/** `processStart` answering "cannot tell" for this long alerts once (and never restarts). */
const CANNOT_TELL_ALERT_MS = 60 * 60000;
/** K6: a start must show an ALIVE claude within this long, and then stay alive for STABLE_MS to count as a success. */
const START_WINDOW_MS = 120000;
const STABLE_MS = 10 * 60000;
/** A restart that keeps being held back (a peer's bridge, a lock, a server that does not answer) alerts once after this long. */
const SKIP_ALERT_MS = 30 * 60000;
const MAX_RESTARTS_PER_DAY = 5;
const MAX_FAILURES = 3;
/** K6: the wait after the n-th consecutive failed attempt (n = 1, 2, ...), in minutes; the last value repeats. MAX_FAILURES ends the run of
 *  failures at the 3rd, so the entries from the 3rd on are reached only if that limit is raised. */
const BACKOFF_MIN = Object.freeze([1, 2, 5, 15, 15]);
/** K10: a gap between two polls below 0 or above this many poll intervals is a clock JUMP (sleep/resume, a clock set). */
const JUMP_FACTOR = 3;
const TOKEN_CHECK_MS = 6 * 3600000;
const LOGIN_DAYS = Object.freeze({ soon: 7, near: 2 });
const TOKEN_DAYS = Object.freeze({ soon: 14, near: 3 });
const HEARTBEAT_STALE_POLLS = 3;

const DAY_MS = 86400000;
const backoffMs = (failures) => BACKOFF_MIN[Math.min(Math.max(1, failures), BACKOFF_MIN.length) - 1] * 60000;
const MAX_BACKOFF_MS = Math.max(...BACKOFF_MIN) * 60000;

/** K10: the LOCAL calendar day of [now] (`YYYY-MM-DD`), so DST and a zone change move midnight correctly. Injectable. */
const localDay = (now) => new Date(now).toLocaleDateString('sv');

// ---------------------------------------------------------------- liveness (K2)

/** Windows FILETIME (100 ns since 1601), as claude writes `procStart`, to epoch ms. The number is above 2^53 once parsed: it carries ~1.6 us of
 *  rounding, so it is only ever compared within a millisecond, never as the raw integer. */
const FILETIME_EPOCH_MS = 11644473600000;
/** A registry file's `procStart` as epoch ms, or null. claude writes it as a STRING of digits ("134421647248963999", measured on 2.1.353): that is cut to WHOLE ms by exact
 *  integer arithmetic, the way `lease.processStart` reads a start time (9 of 9 live claudes on Home differed by under 1 ms, always positive), so rounding never moves a
 *  live claude to the edge of the 1 ms tolerance. A finite number (a fixture, an older claude) is converted as it is. Anything else (a word, a float, an exponent, an
 *  object, a run longer than 20 digits) is null = unknown, never a guess. */
function procStartMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v / 1e4 - FILETIME_EPOCH_MS;
  if (typeof v === 'string' && /^\d{1,20}$/.test(v)) return Number(BigInt(v) / 10000n) - FILETIME_EPOCH_MS;
  return null;
}
const filetimeMs = procStartMs;
const START_TOLERANCE_MS = 1;

const sameDir = (a, b) => {
  const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return Boolean(a) && Boolean(b) && norm(a) === norm(b);
};

/** The registry files that name the bridge's conversation: those whose `sessionId` is [lastSession], or, with no [lastSession], those started in the bridge folder [cwd].
 *  A file of another session (an owner `login` run) is never the bridge. The I/O reads a process's start time only for these. */
function bridgeFiles({ files, lastSession, cwd }) {
  const last = String(lastSession || '').trim().toLowerCase();
  return (files || []).filter((f) => f && typeof f === 'object' && Number.isInteger(f.pid) && (last ? String(f.sessionId || '').toLowerCase() === last : sameDir(f.cwd, cwd)));
}

/** Is the bridge's claude alive? `'alive' | 'dead' | 'unknown'`; `unknown` is never turned into a restart (a restart beside a live claude resumes one thread twice).
 *  [files]: the parsed `claude-home/sessions/<pid>.json` objects (anything else is skipped). [procs]: `{[pid]: {alive, known, startMs}}` (kill(0), then
 *  `processStart`). [lastSession]: the recorded conversation id or ''. [cwd]: the bridge folder, used only when there is no [lastSession]. */
function claudeVerdict({ files, procs, lastSession, cwd, platform }) {
  let unknown = false;
  for (const f of bridgeFiles({ files, lastSession, cwd })) {
    const p = procs && procs[f.pid];
    if (!p || p.alive === false) continue;
    const ms = procStartMs(f.procStart);
    if (!p.known || platform !== 'win32' || ms === null || typeof p.startMs !== 'number') { unknown = true; continue; }
    if (Math.abs(ms - p.startMs) <= START_TOLERANCE_MS) return 'alive';
  }
  return unknown ? 'unknown' : 'dead';
}

/** A kit `restart` that died between writing its marker and removing it (the keeper killed, the machine reset) leaves the marker behind, and the keeper
 *  does nothing under a marker (K14): the bridge would stay down for ever. Such a marker is stale when it is OURS (the kit's restart words, nothing else),
 *  older than the kit's start budget with room to spare, and no claude lives. A `stop`, a `move`, the owner's own marker, a hand-edited one: never. */
const RESTART_MARKER_STALE_MS = 5 * 60000;
function restartMarkerStale(marker, now, { claude }) {
  if (claude !== 'dead' || !marker || typeof marker !== 'object') return false;
  if (!isRestartMarker(marker) || typeof marker.at !== 'number' || !Number.isFinite(marker.at)) return false;
  return now - marker.at > RESTART_MARKER_STALE_MS;
}

// ---------------------------------------------------------------- the single-instance lock (K17)

/** Is the keeper lock `{pid, procStart}` stale? Only when its pid is dead or that pid now started at another time (a recycled pid). Unknown = held, unless the heartbeat has stopped (a reboot recycled the pid). */
function lockStale(lock, { alive, startMs, heartbeatStale: beatStale = false }) {
  if (!lock || typeof lock !== 'object' || !Number.isInteger(lock.pid)) return true;
  if (!alive) return true;
  if (typeof lock.startMs !== 'number' || typeof startMs !== 'number') return beatStale; // identity unknown: held, unless the heartbeat has stopped (a reboot recycled the pid)
  return Math.abs(lock.startMs - startMs) > START_TOLERANCE_MS;
}

/** The heartbeat is older than a few polls: the keeper is not running. */
const heartbeatStale = (hb, now, pollMs = POLL_MS) => !hb || typeof hb.at !== 'number' || now - hb.at > HEARTBEAT_STALE_POLLS * pollMs;

// ---------------------------------------------------------------- the words (K11)

/** Generic words only: never a host, a server name, a path, a topic, a token, an account or a session id. */
const MESSAGES = Object.freeze({
  'start-failed': 'It could not be restarted. Look at it when you can.',
  'server-down': 'The server it needs has not answered for a while.',
  stuck: 'It is waiting at a start screen that needs you.',
  'frozen-wait': 'It is down and waits for the usage freeze to end.',
  'login-7d': 'Its login runs out within a week. Renew it on the Claude logins page.',
  'login-2d': 'Its login runs out within two days. Renew it on the Claude logins page.',
  'login-expired': 'Its login has expired, so it stays down. Renew it on the Claude logins page.',
  'token-14d': 'A bridge token runs out within two weeks.',
  'token-3d': 'A bridge token runs out within three days.',
  'token-refused': 'A bridge token was refused.',
  'cannot-tell': 'The keeper cannot tell whether it runs, so it does nothing.',
  'start-blocked': 'It is down and every restart is being held back.',
  'stopped-but-running': 'It is marked stopped but still running.',
  'gave-up-failures': 'It failed to restart three times. The keeper stopped trying.',
  'gave-up-cap': 'It was restarted five times today. The keeper stopped trying.',
  back: 'It is running again.',
});
const TITLE = 'Duet bridge';
/** The `trouble` reasons that are an OUTAGE: a later `back` push answers them (a login or token threshold is a warning, not an outage). */
const OUTAGE_REASONS = new Set(['start-failed', 'server-down', 'stuck', 'frozen-wait', 'cannot-tell', 'start-blocked']);

/** The `trouble` reasons nothing but the owner ends: above ntfy's default priority, or the gate drops them in quiet hours (#958). */
const NEEDS_OWNER = new Set(['login-2d', 'login-expired', 'token-3d', 'token-refused', 'start-blocked']);

/** The push for an action `{kind: 'trouble'|'gave-up'|'back', reason}`: `{title, message, priority, tags}`. */
function pushMessage({ kind, reason }) {
  const key = kind === 'back' ? 'back' : kind === 'gave-up' ? `gave-up-${reason === 'cap' ? 'cap' : 'failures'}` : reason;
  const message = MESSAGES[key] || 'Look at it when you can.';
  return { title: TITLE, message, priority: kind === 'back' ? 2 : kind === 'gave-up' || NEEDS_OWNER.has(reason) ? 4 : 3, tags: [kind === 'back' ? 'white_check_mark' : 'warning'] };
}

// ---------------------------------------------------------------- thresholds (K15)

/** The login's alert level for the expiry [expiresAt]: 0 none, 1 within 7 days, 2 within 2 days, 3 expired. */
function loginRank(expiresAt, now) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return 0;
  const days = (expiresAt - now) / DAY_MS;
  return days <= 0 ? 3 : days < LOGIN_DAYS.near ? 2 : days < LOGIN_DAYS.soon ? 1 : 0;
}
const LOGIN_REASON = ['', 'login-7d', 'login-2d', 'login-expired'];

/** A token's alert level: 0 none, 1 within 14 days, 2 within 3 days, 3 refused. [t]: `{refused, expiresAt}`. */
function tokenRank(t, now) {
  if (t && t.refused) return 3;
  if (!t || typeof t.expiresAt !== 'number' || !Number.isFinite(t.expiresAt)) return 0;
  const days = (t.expiresAt - now) / DAY_MS;
  return days < TOKEN_DAYS.near ? 2 : days < TOKEN_DAYS.soon ? 1 : 0;
}
const TOKEN_REASON = ['', 'token-14d', 'token-3d', 'token-refused'];

// ---------------------------------------------------------------- the machine

function initialState(now, day = localDay(now)) {
  return {
    mode: 'starting-up', since: now, lastPollAt: null, day, restartsToday: 0, failures: 0, lastRestartAt: null, nextAttemptAt: 0,
    downPolls: 0, serverDownSince: null, unknownSince: null, skippedSince: null, lastSeenUpAt: null, attempt: null, sent: {}, login: null, tokens: {},
    frozen: false, stopped: false, newThread: false,
  };
}

/** One poll. [obs]: `{server: 'up'|'down', claude: 'alive'|'dead'|'unknown', row: null|{state}, stopped, frozen, standby, hasLastSession,
 *  login?: {expiresAt}|null, tokens?: [{id, expiresAt, refused}]}`. [opts]: `{pollMs, localDay}`. -> `{state, actions}`. */
function step(prev, obs, now, opts = {}) {
  const s = { ...prev, sent: { ...prev.sent }, attempt: prev.attempt ? { ...prev.attempt } : null, tokens: { ...prev.tokens }, login: prev.login ? { ...prev.login } : null };
  const actions = [];
  const pollMs = opts.pollMs || POLL_MS;
  const say = (kind, reason) => {
    actions.push({ type: 'push', kind, reason });
    if (kind === 'gave-up' || OUTAGE_REASONS.has(reason)) s.sent.outage = true;
  };
  let jumped = false;
  const mode = (m) => { if (s.mode !== m) { s.mode = m; s.since = now; } };
  const alive = obs.claude === 'alive';
  const stuck = Boolean(obs.row && obs.row.state === 'stuck');
  s.frozen = Boolean(obs.frozen);
  s.stopped = Boolean(obs.stopped);
  const skipSince = s.skippedSince; // a poll that reaches no restart ends the run of held-back starts (restored where the restart is made)
  const skipSent = Boolean(s.sent.skipped);
  s.skippedSince = null; s.sent.skipped = false;

  // K10: the clock. A jump (sleep/resume, a clock set) restarts the debounce and never counts toward a timer.
  if (s.lastPollAt !== null) {
    const gap = now - s.lastPollAt;
    if (gap < 0 || gap > JUMP_FACTOR * pollMs) {
      jumped = true;
      s.downPolls = 0;
      if (s.serverDownSince !== null) s.serverDownSince = now;
      if (s.unknownSince !== null) s.unknownSince = now;
      if (s.attempt) s.attempt.at = gap < 0 ? Math.min(s.attempt.at, now) : s.attempt.at + gap;
      s.nextAttemptAt = Math.min(s.nextAttemptAt, now + MAX_BACKOFF_MS);
    }
  }
  s.lastPollAt = now;
  const day = (opts.localDay || localDay)(now);
  if (s.day !== day) {
    s.day = day;
    s.restartsToday = 0;
    if (s.mode === 'gave-up' || s.failures >= MAX_FAILURES) { s.failures = 0; s.sent.gaveUp = false; s.nextAttemptAt = 0; } // whatever mode it is in at midnight (the server was down, a clock jump)
  }

  // K14: the stop marker wins over everything: the keeper does nothing (no start, no freeze alert, no login nag).
  if (obs.stopped) {
    s.downPolls = 0; s.attempt = null; s.serverDownSince = null; s.unknownSince = null;
    s.sent = { stopAlive: s.sent.stopAlive }; // a stop the owner asked for is no outage: no `back` is owed
    if (alive && !s.sent.stopAlive) { s.sent.stopAlive = true; say('trouble', 'stopped-but-running'); }
    if (!alive) s.sent.stopAlive = false;
    mode('stopped');
    return { state: s, actions };
  }
  s.sent.stopAlive = false;

  // K15: login and token thresholds, one push per level, keyed by the expiry value (a renewal re-arms them).
  const lg = obs.login;
  if (lg && typeof lg.expiresAt === 'number') {
    const rank = loginRank(lg.expiresAt, now);
    const seen = s.login && s.login.expiry === lg.expiresAt ? s.login.rank : 0;
    if (rank > seen) say('trouble', LOGIN_REASON[rank]);
    s.login = { expiry: lg.expiresAt, rank: Math.max(rank, seen) };
  }
  for (const t of obs.tokens || []) {
    const rank = tokenRank(t, now);
    const was = s.tokens[t.id];
    const seen = was && was.expiry === (t.expiresAt || null) ? was.rank : 0;
    if (rank > seen) say('trouble', TOKEN_REASON[rank]);
    s.tokens[t.id] = { expiry: t.expiresAt || null, rank: Math.max(rank, seen) };
  }
  const loginExpired = Boolean(lg && typeof lg.expiresAt === 'number' && loginRank(lg.expiresAt, now) === 3);

  // K6: a start in flight is judged here: it failed if no claude came within START_WINDOW_MS, or one came and died inside STABLE_MS.
  const fail = () => {
    s.failures += 1; s.attempt = null; s.nextAttemptAt = now + backoffMs(s.failures);
    if (s.failures >= MAX_FAILURES) { if (!s.sent.gaveUp) { s.sent.gaveUp = true; say('gave-up', 'failures'); } } else if (!s.sent.trouble) { s.sent.trouble = true; say('trouble', 'start-failed'); }
  };
  if (s.attempt) {
    const age = now - s.attempt.at;
    if (alive && s.attempt.aliveAt === null) s.attempt.aliveAt = now;
    if (stuck) s.attempt = null; // a start screen waits for the owner: not a failure, and not the keeper's to restart
    else if (obs.claude === 'unknown') { /* cannot tell (the start-time read failed): neither a success nor a failure; the age keeps running */ }
    else if (!alive && s.attempt.aliveAt !== null && age < STABLE_MS) fail();
    else if (!alive && s.attempt.aliveAt === null && age >= START_WINDOW_MS) fail();
    else if (alive && age >= STABLE_MS) { s.failures = 0; s.attempt = null; }
  }

  // UP: a live claude is up whatever the server says (the worker holds the PTY), and a stuck row is the owner's to unstick (K7).
  if (alive || stuck) {
    s.downPolls = 0; s.serverDownSince = null; s.unknownSince = null; s.sent.server = false; s.sent.cannotTell = false; s.sent.frozen = false;
    if (alive) {
      s.lastSeenUpAt = now;
      if (s.mode === 'gave-up' || s.failures >= MAX_FAILURES) { s.failures = 0; s.nextAttemptAt = 0; } // the owner started it by hand
    }
    if (stuck) { if (!s.sent.stuck) { s.sent.stuck = true; say('trouble', 'stuck'); } mode('stuck'); return { state: s, actions }; }
    s.sent.stuck = false;
    if (!s.attempt && s.sent.outage) { say('back', null); s.sent.trouble = false; s.sent.gaveUp = false; s.sent.outage = false; } // one `back` for every outage the owner was told of
    mode(s.attempt ? 'starting' : 'up');
    return { state: s, actions };
  }
  s.sent.stuck = false;

  // K4: no claude alive and the server does not answer: wait, one alert after SERVER_DOWN_ALERT_MS, no attempt counted.
  if (obs.server === 'down') {
    if (s.serverDownSince === null) s.serverDownSince = now;
    s.downPolls = 0;
    if (!s.sent.server && now - s.serverDownSince >= SERVER_DOWN_ALERT_MS) { s.sent.server = true; say('trouble', 'server-down'); }
    mode('server-down');
    return { state: s, actions };
  }
  s.serverDownSince = null; s.sent.server = false;

  // `processStart` could not be read: cannot tell = never restart.
  if (obs.claude === 'unknown') {
    if (s.unknownSince === null) s.unknownSince = now;
    s.downPolls = 0;
    if (!s.sent.cannotTell && now - s.unknownSince >= CANNOT_TELL_ALERT_MS) { s.sent.cannotTell = true; say('trouble', 'cannot-tell'); }
    mode('unknown');
    return { state: s, actions };
  }
  s.unknownSince = null; s.sent.cannotTell = false;

  // DOWN. K8: only the bridge's HOME host acts: a conversation was recorded here, or a live bridge was seen here before.
  if (!obs.hasLastSession && s.lastSeenUpAt === null) { s.downPolls = 0; mode('not-started'); return { state: s, actions }; }
  if (obs.frozen) {
    s.downPolls = 0; // K13: freeze time counts as no attempt and no failure; the debounce starts again once it lifts
    if (!s.sent.frozen) { s.sent.frozen = true; say('trouble', 'frozen-wait'); }
    mode('frozen');
    return { state: s, actions };
  }
  s.sent.frozen = false;
  s.downPolls = jumped ? 0 : s.downPolls + 1; // the poll right after a clock jump is not one of the three
  if (s.downPolls < DOWN_CONFIRM_POLLS) { mode('down'); return { state: s, actions }; }
  if (s.attempt) { mode('starting'); return { state: s, actions }; } // the start in flight is still inside its window
  if (obs.standby) { mode('standby'); return { state: s, actions }; } // K9: another host runs the bridge
  if (loginExpired) { s.sent.outage = true; mode('login-expired'); return { state: s, actions }; } // down because its login ran out: tell the owner when it is back
  if (s.failures >= MAX_FAILURES || s.restartsToday >= MAX_RESTARTS_PER_DAY) {
    mode('gave-up');
    if (!s.sent.gaveUp) { s.sent.gaveUp = true; say('gave-up', s.failures >= MAX_FAILURES ? 'failures' : 'cap'); }
    return { state: s, actions };
  }
  if (now < s.nextAttemptAt) { mode('waiting'); return { state: s, actions }; }
  s.skippedSince = skipSince; s.sent.skipped = skipSent;
  s.restartsToday += 1; s.lastRestartAt = now; s.newThread = !obs.hasLastSession;
  s.attempt = { at: now, aliveAt: null, newThread: s.newThread };
  actions.push({ type: 'restart', newThread: s.newThread });
  mode('starting');
  return { state: s, actions };
}

/** What the I/O reports after it tried a `restart` action: `started` (the runner accepted it: the attempt stays and the machine judges it),
 *  `runner-error` (a failure now), `skipped` (a lock, the marker, the freeze or a peer's bridge: refunded, no attempt, no failure). */
function noteResult(prev, result, now) {
  const s = { ...prev, sent: { ...prev.sent }, attempt: prev.attempt ? { ...prev.attempt } : null };
  const refund = () => { s.restartsToday = Math.max(0, s.restartsToday - 1); s.attempt = null; s.downPolls = Math.max(0, s.downPolls - 1); };
  const actions = [];
  if (result === 'skipped') {
    refund();
    if (s.skippedSince === null) s.skippedSince = now;
    if (!s.sent.skipped && now - s.skippedSince >= SKIP_ALERT_MS) { s.sent.skipped = true; s.sent.outage = true; actions.push({ type: 'push', kind: 'trouble', reason: 'start-blocked' }); }
  } else if (result === 'runner-error' && s.attempt) {
    s.failures += 1; s.attempt = null; s.nextAttemptAt = now + backoffMs(s.failures); s.sent.outage = true;
    if (s.failures >= MAX_FAILURES) { if (!s.sent.gaveUp) { s.sent.gaveUp = true; actions.push({ type: 'push', kind: 'gave-up', reason: 'failures' }); } } else if (!s.sent.trouble) { s.sent.trouble = true; actions.push({ type: 'push', kind: 'trouble', reason: 'start-failed' }); }
  }
  return { state: s, actions };
}

/** The heartbeat file's content (K18): no token, topic, email or path. */
function heartbeat(s, now, extra = {}) {
  return {
    at: now, state: s.mode, since: s.since, lastRestartAt: s.lastRestartAt, restartsToday: s.restartsToday, day: s.day, failures: s.failures,
    nextAttemptAt: s.nextAttemptAt || null, frozen: Boolean(s.frozen), stopped: Boolean(s.stopped), newThread: Boolean(s.newThread), lastSeenUpAt: s.lastSeenUpAt, ...extra,
  };
}

module.exports = {
  POLL_MS, DOWN_CONFIRM_POLLS, SERVER_DOWN_ALERT_MS, CANNOT_TELL_ALERT_MS, SKIP_ALERT_MS, START_WINDOW_MS, STABLE_MS, MAX_RESTARTS_PER_DAY, MAX_FAILURES, BACKOFF_MIN,
  JUMP_FACTOR, TOKEN_CHECK_MS, HEARTBEAT_STALE_POLLS, TITLE, MESSAGES,
  RESTART_MARKER_STALE_MS, backoffMs, localDay, filetimeMs, bridgeFiles, claudeVerdict, restartMarkerStale, lockStale, heartbeatStale, pushMessage, loginRank, tokenRank, initialState, step, noteResult, heartbeat,
};
