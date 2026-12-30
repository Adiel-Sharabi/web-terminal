'use strict';
// --- #1021 The management share: an ESTIMATE ----------------------------------------------------
//
// What the sessions that manage other sessions spent THEMSELVES, as a share of all units. An estimate,
// and it says so wherever it is shown: the work done inside a manager and the search subagents it
// started cancel out (a manager's own units count whole, its subagents' not at all); the reviews and
// builds it starts are sessions or subagents of their own and are not in it.
//
// Pure, over the ledger's session records.

const MANAGER_NAME_RE = /orchestrat|\blead\b|supervisor|dispatcher|\bwatch(er|es|ing)?\b|\bmanager\b/i;
/** Never a manager, whatever they are called or whatever they started. */
const NEVER = Object.freeze(['bh-worker', 'pr-review', 'pipeline-check', 'headless', 'cloud', 'cloud-copy', 'external']);
// `spawnedBy` is mostly a display NAME: only a value of an id's shape names a parent.
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const low = (x) => String(x).toLowerCase();

/** A function saying whether a session record is a manager's, built over ALL records (a child may run on
 *  another machine or belong to another scope than its lead). A manager: the bug hunter's orchestrator, a
 *  name that says so, the parent of another session, or the hand-off successor of a manager. */
function managerTest(records) {
  const sessions = records.filter((r) => r.type === 'session');
  const parents = new Set();
  for (const r of sessions) {
    const own = r.wtId ? low(r.wtId) : null;
    if (r.parentWt && low(r.parentWt) !== own) parents.add(low(r.parentWt));
    if (r.spawnedBy && ID_RE.test(r.spawnedBy) && low(r.spawnedBy) !== own) parents.add(low(r.spawnedBy));
  }
  const may = (r) => !NEVER.includes(r.cls);
  // web-terminal ids known to be a manager's. A parent with no record of its own still counts for its successor.
  const known = new Set(sessions.filter((r) => r.wtId).map((r) => low(r.wtId)));
  const managers = new Set([...parents].filter((id) => !known.has(id)));
  const found = new Set();
  const is = (r) => may(r) && (r.cls === 'bh-orchestrator' || MANAGER_NAME_RE.test(r.name || '')
    || Boolean(r.wtId && parents.has(low(r.wtId))) || (r.replaces || []).some((id) => managers.has(low(id))));
  // successors of successors: until nothing new is found
  for (let grew = true; grew;) {
    grew = false;
    for (const r of sessions) {
      if (found.has(r) || !is(r)) continue;
      found.add(r);
      if (r.wtId) managers.add(low(r.wtId));
      grew = true;
    }
  }
  return (r) => found.has(r);
}

/** The session's own units (its subagents' left out) inside the window: [share] is the part of the session
 *  that lies in it. */
function ownUnits(r, share) {
  return Math.max(0, (r.units || 0) - ((r.sub && r.sub.units) || 0)) * share;
}

module.exports = { MANAGER_NAME_RE, NEVER, managerTest, ownUnits };
