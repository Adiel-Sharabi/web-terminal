'use strict';
// #1043 - a machine on a reserve account it cannot leave stops at the account's STOP point and waits for the owner.
// The stop is the usage freeze (lib/usage-freeze.js) written with by: 'account-stop'; these are its rules, pure.
// server.js does the I/O and keeps one MARK per account beside the auto-switch state:
//   writing  the mark is saved, the freeze file not yet (a crash here leaves no stop: the mark is dropped)
//   on       our freeze is on
//   lifting  we are removing our own freeze (never read as the owner's go-ahead)
//   approved our freeze was removed by somebody else: the owner said go on, so no second stop until the week resets
const { pointFor, namedPoint } = require('./account-autoswitch');
const { STOP_BY } = require('./usage-freeze');

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The stop point of [account], or null. One below its switch point is refused: the machine would stop before it tried to leave. */
function stopPoint(cfg, account) {
  const stop = namedPoint(cfg && cfg.stopAtPctByAccount, account);
  return stop !== null && stop >= pointFor(cfg, account) ? stop : null;
}

/** Is [freeze] the one [mark] wrote? A file that cannot be read may be: nothing is concluded from it. */
const ours = (freeze, mark) => !!freeze && (freeze.unreadable === true || (freeze.by === STOP_BY && freeze.since === mark.since));

/** The marks as they stand against the freeze now. [marks] comes from the state file, so it is checked, not trusted. */
function settle(marks, freeze, now) {
  const out = {};
  for (const [key, m] of Object.entries(marks && typeof marks === 'object' && !Array.isArray(marks) ? marks : {})) {
    if (!m || typeof m !== 'object' || num(m.resetAt) === null) continue;
    let state = m.state;
    if (state === 'writing' || state === 'lifting') {
      if (!ours(freeze, m)) continue;
      if (state === 'writing') state = 'on';
    } else if (state === 'on' && !ours(freeze, m)) state = 'approved';
    else if (state !== 'on' && state !== 'approved') continue;
    if (state === 'approved' && m.resetAt <= now) continue;
    out[key] = { since: m.since, resetAt: m.resetAt, state };
  }
  return out;
}

/**
 * Why our own freeze may be removed, or null. The reason for it is gone when the week it protected has reset, or the machine is
 * on another account. [activeKey] is a login read just now, null when unknown (never a reason). A switch that ended with a
 * warning ([held]) proves nothing about which account is in use.
 */
function liftReason(mark, { key, activeKey, held, now }) {
  if (!mark || (mark.state !== 'on' && mark.state !== 'lifting')) return null;
  if (mark.state === 'lifting') return 'retry';
  if (mark.resetAt <= now) return 'week-reset';
  return activeKey && activeKey !== key && !held ? 'left' : null;
}

module.exports = { STOP_BY, stopPoint, settle, liftReason };
