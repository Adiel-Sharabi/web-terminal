'use strict';
// --- #868 Owner notices held for quiet hours ------------------------------------------------
// A session's status push is held by server.js pushNotify (#467). Every other notice to the owner (a request waiting
// for Approve, a message that was lost, an account switch, the weekly retrospective) is held here: PLAIN DATA, so the
// list can be written to disk and survives a hot reload during the night. Pure: no I/O.
//
// An entry is {key, kind, at, ...what its sender needs}; kind 'owner' also carries {id, server, name, text, request}.

/** More than a night can raise: past it the oldest goes, and the dashboard still shows its item. */
const MAX = 50;

/** One entry per key: a later one replaces it (a second account notice, a newer word about the same session). */
function hold(list, entry) {
  return [...list.filter((e) => e.key !== entry.key), entry].slice(-MAX);
}

/** The key of an owner notice: a request by its id (two can wait for one session), anything else one per session. */
function ownerKey({ id, server, text, request }) {
  if (request && request.requestId) return `req|${request.requestId}`;
  return `own|${server}|${id == null ? String(text) : id}`;
}

/**
 * What to do now with a held list. [isHeld](entry) asks the quiet rule again (a mute may have ended, a session may now
 * ignore quiet hours); [stillDue](entry) asks whether it is still news. -> {send, keep}; what is neither is dropped.
 */
function release(list, { isHeld, stillDue }) {
  const send = [], keep = [];
  for (const e of list) {
    if (isHeld(e)) keep.push(e);
    else if (stillDue(e)) send.push(e);
  }
  return { send, keep };
}

/** A list read back from disk: only well-formed entries. */
function parse(text) {
  let list;
  try { list = JSON.parse(text); } catch { return []; }
  return Array.isArray(list) ? list.filter((e) => e && typeof e.key === 'string' && typeof e.kind === 'string').slice(-MAX) : [];
}

module.exports = { MAX, hold, ownerKey, release, parse };
