'use strict';
// #882 - a message the person asked for in Mission Control that its session cannot take at that moment:
// HELD, and told by itself as soon as it can. THE one owner for the three that are pressed once: an action's
// Done, a to-do's park message and "Tell it". An approved message REQUEST (#756, server.js mcSendStep) has
// its own card; what is waited out, and for how long, is the same rule for both (lib/mc-message-request.js
// scanBlock, lib/mc-start-request.js WAITS_FOR and TTL_MS).
//
// A record: {state, why, at, since, to: {server, sessionId, name}, body: {text, tag, expectWaitAt?},
// action?: {at, what}, card?}. `state`: `held` (waits for its session) - `sending` (on disk before the
// request goes out: after a crash it may have landed, so it is never sent again) - `delivered` -
// `uncertain` (no proof it was not typed: never sent again) - `refused` (not told, and why).
//
// Pure: the server passes the session node, the clock and what the gated prompt answered.
const { WAITS_FOR, TTL_MS } = require('./mc-start-request');
const { scanBlock } = require('./mc-message-request');
const { sameAction } = require('./session-brief');

/** Not yet told and not given up, or possibly told: a second press sends nothing. */
const open = (rec) => Boolean(rec) && ['held', 'sending', 'uncertain'].includes(rec.state);

/** Whether refusal [why] keeps a [kind] message held, [since] the press: it clears by itself or once the
 *  person acts in that session, under an hour. `stale` for a Done (an older server, told of the wait the
 *  session had a moment ago) is judged again on the next scan. */
function heldOn(kind, why, since, now) {
  return (Object.prototype.hasOwnProperty.call(WAITS_FOR, why) || (kind === 'done' && why === 'stale')) && now - since < TTL_MS;
}

/** One try at [rec] with its session's scan node [node] (null: not listed). [serverRead]: the node's server
 *  answered that scan, so a session it does not list is asked about (a closed one answers `gone`).
 *  [retry]: a scan's try, not the person's press. `{send: body}` (what to ask the session's own server),
 *  `{hold: why}` (blocked by what the scan shows: not asked) or `{end: why}` (not to be told any more). */
function attempt(kind, rec, { node = null, serverRead = true, retry = false, now }) {
  const n = node && !node.closed ? node : null;
  // The hour is over: not typed now, however free the session is (this server may have been off since the press).
  if (retry && !heldOn(kind, rec.why, rec.since, now)) return { end: rec.why };
  // Its machine did not answer: asked now, the request would read as "may have been typed", which is final.
  // Waited for, at the press too.
  if (!serverRead) return { hold: 'not-in-scan' };
  if (retry && n && scanBlock(n)) return { hold: scanBlock(n) };
  // The owner pressed for it, so the typing quiet period is the short one (lib/safe-prompt.js OWNER_QUIET_MIN).
  const body = { ...rec.body, owner: true };
  if (kind !== 'done') return { send: body };
  // Which wait a Done answers is decided when it is typed: the session's own server judges `action`. A server
  // from before it ignores the field, so what the scan shows is applied here too.
  body.action = rec.action;
  const w = n && !scanBlock(n) ? n.wait : null;
  if (w && !sameAction(w, rec.action)) return { end: 'superseded' };
  if (w && Number.isInteger(w.at)) { body.expectWaitAt = w.at; body.clearWait = true; }
  // At the press the scan may show no wait to name: the pressed one still is, so a server that ignores
  // `action` refuses (held, then judged by a scan) rather than type it into a later wait.
  else if (!retry && rec.action.at) body.expectWaitAt = rec.action.at;
  return { send: body };
}

/** What became of one try (server.js deliverGatedPrompt's answer [d]): the record to keep, or `{drop: true}`
 *  (with the record the press is answered from) when nothing is left to say. */
function outcome(kind, rec, d, { node = null, now }) {
  const next = (state, why = null) => ({ rec: { ...rec, state, why, at: now } });
  // `mayHaveLanded`: a peer's answer that does not rule out that it typed it.
  if (d.delivered || d.uncertain || d.mayHaveLanded) {
    const out = next(d.delivered ? 'delivered' : 'uncertain');
    return kind === 'tell' && d.delivered ? { ...out, drop: true } : out; // #547: nothing is kept of a Tell that arrived
  }
  let why = d.gone ? 'session-closed' : String(d.why || 'refused');
  if (why === 'not-idle' && node && scanBlock(node) === 'waiting') why = 'waiting';
  return ended(kind, rec, why, now);
}

/** [rec] refused with [why]: held on, or not told. */
function ended(kind, rec, why, now) {
  const next = (state, w) => ({ rec: { ...rec, state, why: w, at: now } });
  if (heldOn(kind, why, rec.since, now)) return next('held', why);
  // The session moved on: the Done, or the note about its wait, says nothing to it any more.
  if (why === 'superseded' || (kind === 'tell' && why === 'stale')) return { ...next('refused', why), drop: true };
  // A park message about a wait that is over: there is nothing to park, and nothing to press again.
  if (kind === 'park' && why === 'stale') return { ...next('none', 'moved-on'), quiet: true };
  return next('refused', why);
}

/** A record still `sending` that nothing is sending: a restart cut it. It may have landed, so never sent again. */
const cut = (rec, now) => ({ rec: { ...rec, state: 'uncertain', why: null, at: now } });

/** The words of the one push when a held message ends with nobody at the screen. */
function lostText(kind, name, state, words) {
  const who = `"${name}"`;
  const what = kind === 'done' ? `Your Done for ${who}` : kind === 'park' ? `That you moved its wait to your to-do list, for ${who},` : `Where you answered it, for ${who},`;
  return state === 'uncertain' ? `${what} may not have arrived. Look at the session.` : `${what} was not delivered: ${words}`;
}

module.exports = { open, heldOn, attempt, outcome, ended, cut, lostText };
