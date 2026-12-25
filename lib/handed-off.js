'use strict';
// #763 - "did this session hand its work to another one, and stay open?" - the ONE reading of it, for a close request
// (lib/mc-close-request.js), the close gate (lib/closeout.js), the supervisor's scan (lib/supervisor.js) and the agents' list
// (lib/wt-mcp-tools.js). Its own file with no require: lib/handoff.js needs lib/session-brief.js, which needs lib/closeout.js.

/** The session that took over from session entry (or published brief) [b]: `{to, name, at, because, after}`, or null. Only a hand-off
 *  that ended `kept` counts: the successor confirmed that it is up, and the old session stayed open. It is asked once more an hour later (lib/handoff.js
 *  recheckBlock, #879); after that nothing looks at its reason again. A turn begun since, or an agent started again there (`agent-back`), is a session at work, not a leftover.
 *  [because]: its own words for what would have been lost, or the reason code (`in-use`: someone worked on in it).
 *  [after]: a turn ran AFTER it wrote its brief and before the hand-off ended (its last job's notice, or a person): the successor may
 *  not know of it, so whoever closes it is told. False when nothing shows one; a server from before 1.203.0 does not say. */
function handedOffTo(b) {
  const h = b && typeof b === 'object' ? b.handoff : null;
  if (!h || typeof h !== 'object' || h.state !== 'kept' || typeof h.successorId !== 'string' || !h.successorId || !Number.isFinite(h.at) || h.reason === 'agent-back') return null;
  if (Number.isFinite(b.turnAt) && b.turnAt > h.at) return null;
  const v = h.verdict && h.verdict.canClose === false ? h.verdict.why : h.keptBecause;
  return { to: h.successorId, name: h.successorName || null, at: h.at, because: v || h.reason || null,
    after: h.reason === 'in-use' || (Number.isFinite(b.turnAt) && Number.isFinite(h.verdictAt) && b.turnAt > h.verdictAt) };
}

/** The row among [rows] (session rows, or scan nodes) that goes on with the work of [to], or null: that session, or the one that replaced it. */
function successorIn(rows, to) {
  const all = Array.isArray(rows) ? rows : [];
  const replaced = (r) => r.replaces || (r.spawn && r.spawn.replaces);
  return all.find((r) => r && r.id === to) || all.find((r) => r && Array.isArray(replaced(r)) && replaced(r).includes(to)) || null;
}

module.exports = { handedOffTo, successorIn };
