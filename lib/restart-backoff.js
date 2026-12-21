'use strict';
// #793 - how long monitor.js waits before it starts a child (worker or web) that exited with an error.
//
// The backoff exists to slow a crash LOOP. It used to grow on every unclean exit and reset only on a
// clean one (code 0), so a long healthy life did not reset it: a hot reload kills server.js (exit code
// 4294967295), and after a handful of those spread over days every hot reload waited the 30 s maximum -
// Office answered 502 for half a minute each time (monitor.log 2026-12-21: `web crash restart in 30000ms`
// after uptime 15854 s). A run that lived at least `healthyMs` was not part of a loop: it starts again
// after `initial`, and the growth begins anew from there. Pure; the crash budget stays monitor.js's.

/**
 * @param {{backoffDelay: number, uptimeMs: number, healthyMs: number, initial: number, max: number, mult: number}} p
 * @returns {{delay: number, nextBackoff: number}} the wait now, and the child's backoff after it
 */
function nextRestartDelay({ backoffDelay, uptimeMs, healthyMs, initial, max, mult }) {
  const delay = uptimeMs >= healthyMs ? initial : backoffDelay;
  return { delay, nextBackoff: Math.min(delay * mult, max) };
}

module.exports = { nextRestartDelay };
