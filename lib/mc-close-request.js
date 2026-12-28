'use strict';
// #771 - a close REQUEST: an agent (the Duet bridge, which reads text other people wrote) asks the owner to close a
// session it has finished with. POST /api/mc/close-request files it as the supervisor's `close-request` card on the
// authority, hanging on the session it is FOR; only the owner's Approve on that card (POST /api/supervisor/cards/:id)
// closes, once, through the gated close every close goes through (lib/closeout.js closeRefusal, re-checked by the
// session's own server at the kill). The allowance, the expiry and "the credential that asked never approves" are the
// one request gate's (lib/mc-start-request.js requestRefusal). docs/mission-control.md "Close requests".
//
// NOT the supervisor's own R5 `close` card (#469): that one has no asker and never expires. Both are in the card
// store, as different classes, and approving either closes (the other retires on the scans after).
//
// Pure: the server passes the scan's nodes, the cards and the clock.
const { SESSION_ID_RE, parseFrom, expired, expiresAt } = require('./mc-start-request');
const closeoutLib = require('./closeout');
const { oneLine } = require('./one-line');
const { successorIn } = require('./handed-off');
const { isAlone } = require('./mc-no-approve');

const KEYS = Object.freeze(['session', 'from']);
/** How far up an asker's family a walk goes: a bound beside the visited set, for a graph no one built honestly. */
const FAMILY_DEPTH_MAX = 64;

/** The request body: `{session, from}`, nothing else. [session] is the session to close (a full id, never a name or a
 *  prefix), [from] the one that asks. No text: everything the card shows is read by the server from the scan, so the
 *  asker has no words of its own on the owner's screen. A [scoped] credential (#769) may leave `from` out (`from` is
 *  then null). Returns `{value: {session, from}}` or `{error}`. */
function parseRequest(body, { scoped = false } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: a close request takes ${KEYS.join(', ')}` };
  if (typeof b.session !== 'string' || !SESSION_ID_RE.test(b.session)) return { error: 'session is required: the id of the session to close' };
  const f = parseFrom(b, scoped);
  if (f.error) return { error: f.error };
  const session = b.session.toLowerCase();
  if (f.from && session === f.from) return { error: 'a session cannot ask to close itself' };
  return { value: { session, from: f.from } };
}

/** Is session [targetId] an ANCESTOR of the asking session [asker] (its row, or its id): its parent, its lead, theirs
 *  in turn? Closing the session that supervises you escapes that supervision, so it is refused: `'family'`, else null.
 *  Both links are walked (`parentId` and `leadId`), with a visited set, so a cycle (a -> b -> a) ends. [aliases] is the
 *  scan's `{oldId: newId}`: a lead that handed off is still the lead. The asker's own children are no ancestors.
 *  `from` is the caller's own word (D8), so this guards an honest mistake and is no boundary. */
function familyRefusal(nodes, asker, targetId, aliases = {}) {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).filter((n) => n && n.id).map((n) => [n.id, n]));
  const live = (id) => { let x = id; for (let i = 0; i < 8 && aliases && Object.prototype.hasOwnProperty.call(aliases, x); i++) x = aliases[x]; return x; };
  const goal = live(targetId);
  const start = asker && typeof asker === 'object' ? asker : byId.get(asker);
  if (!start) return null;
  const seen = new Set([start.id]);
  const queue = [start];
  for (let step = 0; queue.length && step < FAMILY_DEPTH_MAX; step++) {
    const n = queue.shift();
    for (const up of [n.parentId, n.leadId]) {
      if (typeof up !== 'string' || !up) continue;
      const id = live(up);
      if (id === goal || up === targetId) return 'family';
      if (seen.has(id)) continue;
      seen.add(id);
      const next = byId.get(id);
      if (next) queue.push(next);
    }
  }
  return null;
}

/** Why a close request for [n] (its scan node) is refused AT FILING, in the gate's own words (a key of
 *  lib/supervisor-cases.js REFUSALS), or null: what the scan shows will fail and cannot fix itself inside the hour
 *  without the session acting. ONE rule with the close itself (lib/closeout.js standingRefusal). A session with no
 *  close-out yet is filed all the same: R5 may get a clean answer within minutes, and Approve checks it all again.
 *  A session that HANDED OFF is judged by handedOffRefusal instead: it can never report done or answer a close-out, because nothing
 *  may type into it again (lib/check-in.js handoffBlock). [graph]: the last scan, where its successor is looked up. */
function filingRefusal(n, graph = null) {
  if (n.handedOff) {
    // What could not be read now may be readable within the request's hour: filed, and an approved close waits for it (WAITS).
    const why = handedOffRefusal(n, graph);
    return why === 'work-unknown' ? null : why;
  }
  return closeoutLib.standingRefusal({ by: n.by, waitOn: n.wait && n.wait.on, asks: Number(n.openAsks) > 0, approved: true });
}

/** Why the leftover of a hand-off [n] cannot be closed, or null: what kept it open must be over NOW, whatever it said then. Its
 *  successor, or the one that replaced it, is a live session of [graph] (`successor-gone`), no live session still names it as its lead
 *  (`live-child`: the successor has not adopted it), and it asks the owner nothing (`open-asks`). While some server did not answer the
 *  scan, nobody can say either (`work-unknown`). Running work, unsent text and a new turn are its own server's to check, at the kill
 *  (lib/closeout.js closeRefusal), and so is its successor again. */
function handedOffRefusal(n, graph) {
  if (Array.isArray(n.children) && n.children.length) return 'live-child';
  if (Number(n.openAsks) > 0 || (n.wait && n.wait.on === 'you') || n.possibleAsk) return 'open-asks';
  if (!(graph && graph.complete)) return 'work-unknown';
  return successorIn(graph.nodes, n.handedOff.to) ? null : 'successor-gone';
}

/** What the owner's Approve waives for [n] beside what they read: a hand-off's leftover has no clean close-out and never will. */
const standingWaive = (n) => (n && n.handedOff ? ['not-done', 'not-clean'] : []);

/** #763 - why the close of [n] is the owner's own call, though they let closes go without their Approve (lib/mc-no-approve.js), or null:
 *  they marked it (`favorite`), they turned a close of it down before ([cards]: `dismissed`), its last reply may have asked them something
 *  it did not report (`open-asks`: closing would drop it unseen), or it is a hand-off's leftover that may hold work its successor does not
 *  have (`unsaved`: something other than a last turn that did not end kept it open, or nobody knows what, or it ran a turn since). At filing it is then an ordinary
 *  request; one already under way ends. */
function ownersCall(n, cards = {}) {
  if (n.favorite) return 'favorite';
  if (Object.values(cards || {}).some((k) => k && (k.cls === 'close-request' || k.cls === 'close') && k.sessionId === n.id && k.decision === 'dismiss')) return 'dismissed';
  if (n.possibleAsk) return 'open-asks';
  const h = n.handedOff;
  return h && (h.after || h.because !== 'still-busy') ? 'unsaved' : null;
}

/** What ended a close that went with no Approve, where the words the owner reads (stoppedText) would be wrong for its asker; else null. */
const ALONE_TEXT = Object.freeze({
  'open-asks': 'Not closed: it holds a question for the owner.',
  waiting: 'Not closed: it has a question open for the owner on its screen.',
  'old-server': 'Not closed: its machine runs an older version that cannot close it this way. Restart that server, then ask again.',
  favorite: 'Not closed: it is marked as a favorite, so only the owner closes it.',
  dismissed: 'Not closed: the owner turned down closing it before, so only they close it.',
  unsaved: 'Not closed: it may hold work the session that took over does not have, so only the owner closes it.',
  'not-allowed-now': 'Not closed: closing needs the owner\'s Approve again.',
});
const aloneText = (why) => (Object.prototype.hasOwnProperty.call(ALONE_TEXT, why) ? ALONE_TEXT[why] : null);

/** The pending request card for target [targetId] (any asker), or null: a second one for it is a duplicate. */
function pendingFor(cards, targetId, now) {
  return Object.values(cards || {}).find((k) => k && k.cls === 'close-request' && !k.decision && k.sessionId === targetId && !expired(k, now)) || null;
}

/** The card's own text: what it proposes, as the supervisor's note and the push read it. */
function cardText(n) {
  return `Close "${oneLine(n.name || n.id.slice(0, 8), 60)}" on ${oneLine(n.server, 60)}`;
}

/** How the target's close-out stands, as the card says it: 'clean', 'blocked' or 'not yet'. */
function closeoutWord(n) {
  const r = n && closeoutLib.recordOf(n.closeout);
  return r && r.state === 'clean' ? 'clean' : r && r.state === 'blocked' ? 'blocked' : 'not yet';
}

/** Why a hand-off kept its session open, in words: its own, or what a reason code of lib/handoff.js closeDecision means. */
const KEPT = Object.freeze({ 'unsaved-work': 'something would have been lost', 'in-use': 'someone worked on in it', 'still-busy': 'its last turn did not end in time' });
const keptText = (s) => KEPT[s] || oneLine(s, 200);

/** What a yes to request card [k] does, in plain words (the app's button reads Close, an older one Approve), as its target [n] stands in the last scan (null: not in it).
 *  Recomputed at every view: the owner reads the session as it is now, never as it was when filed. */
function doesOf(k, n) {
  const name = `"${oneLine(k.name || String(k.sessionId || '').slice(0, 8), 60)}"`;
  const srv = oneLine(k.server, 60) || 'its machine';
  const tail = `On ${srv}: if it does not answer, nothing is closed.`;
  if (!n) {
    return `This closes ${name} (${k.sessionId}) on ${srv}, if it passes every check then. It is not in the last scan, so how it stands is not known now: an approved close waits until it shows. ${tail}`;
  }
  const work = Number(n.liveWork) || 0;
  const kids = Array.isArray(n.children) ? n.children.length : 0;
  const asks = Number(n.openAsks) || 0;
  const checked = `This closes ${name} (${k.sessionId}) on ${srv}, if it passes every check again then: it is ${n.status || 'in an unknown state'}, `
    + `${work} running ${work === 1 ? 'job' : 'jobs'}, unsent text in its box: ${n.composerDraft ? 'yes' : 'no'}, ${kids} live child ${kids === 1 ? 'session' : 'sessions'}${asks ? `, ${asks} open ${asks === 1 ? 'question' : 'questions'} for you` : ''}`;
  const end = `${n.possibleAsk ? 'Its last reply may ask you something: look at it first. ' : ''}${n.composerDraft ? 'The unsent text in its box is not kept. ' : ''}${k.stopped && k.stopped.anyway ? 'Close anyway ends it whatever it holds or runs by then. ' : ''}Its conversation stays on disk and can be resumed. ${tail}`;
  if (n.handedOff) {
    return `${checked}. It handed its work to "${oneLine(n.handedOff.name || n.handedOff.to.slice(0, 8), 60)}" (${n.handedOff.to.slice(0, 8)}). `
      + `${n.handedOff.because ? `It stayed open then because: ${keptText(n.handedOff.because)}. ` : ''}${n.handedOff.after ? 'It ran another turn after it wrote its hand-off, which the new session may not know of: look at it first. ' : ''}${end}`;
  }
  return `${checked}, close-out ${closeoutWord(n)}. `
    + (closeoutWord(n) === 'clean' ? '' : closeoutWord(n) === 'blocked' ? 'It says something is still open: you see what before it closes. ' : 'It is first asked whether anything is left open, and closes by itself on a clean answer' + (isAlone(k) ? '. ' : ', or when it cannot answer. '))
    + (n.by === 'agent' ? '' : isAlone(k) ? 'It counts as your own session. ' : 'It counts as your own session: only you close it. ') + end;
}

/** What GET /api/mc/close-request/:id answers for close-request card [k] at [now]: `{id, server, session:{sessionId,name},
 *  status, reason?, expiresAt?}`, never the card's text. [acting]: a decision is being carried out right now, so it is
 *  not expired whatever the clock says (it may be closing). `ended`: the session is gone and this card closed nothing
 *  (it was gone at Approve, or the scans proved it gone or replaced); `uncertain`: it may have closed. `said` (#763): why one that went with
 *  no Approve ended, in the server's words, which may quote the session's own. */
function statusOf(k, now, acting = false) {
  const base = { id: k.id, server: k.server || null, session: { sessionId: k.sessionId, name: k.name || null } };
  if (!k.decision) {
    if (!acting && expired(k, now)) return { ...base, status: 'expired' };
    return { ...base, status: 'pending', expiresAt: expiresAt(k), ...(k.closing ? { closing: true } : {}), ...(isAlone(k) ? { withoutApprove: true } : {}), ...(k.stopped ? { stopped: k.stopped.why } : {}), ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  }
  if (k.decision === 'approve') {
    const alone = k.withoutApprove ? { withoutApprove: true } : {};
    if (k.outcome === 'closed') return { ...base, status: 'closed', ...alone };
    if (k.outcome === 'ended') return { ...base, status: 'ended', reason: 'already gone', ...alone };
    return { ...base, status: 'uncertain', ...alone };
  }
  if (k.decision === 'retire') {
    if (k.outcome === 'expired') return { ...base, status: 'expired' };
    if (k.outcome === 'session gone' || k.outcome === 'session replaced') return { ...base, status: 'ended', reason: k.outcome };
    return { ...base, status: 'withdrawn', reason: k.outcome || null, ...(k.withoutApprove ? { withoutApprove: true } : {}), ...(k.note ? { said: k.note } : {}) };
  }
  return { ...base, status: 'dismissed' };
}

// #763 - ONE Approve closes. What clears by itself is waited out (the close stays approved, each scan tries again); what is
// real unfinished work comes back to the owner once, saying what it is, with one choice: close anyway, or keep it. [cfg] below is
// lib/closeout.js closeoutConfig: `closingMs` is how long an approved close waits, `maxAsks` how often it asks.
/** What clears by itself: the session's turn ends, its answer comes, its machine answers. Codes of lib/closeout.js closeRefusal,
 *  lib/safe-prompt.js promptRefusal and the server's peer call. Any OTHER code comes back at once: unknown is never waited on. */
const WAITS = Object.freeze(['not-in-scan', 'not-clean', 'asked', 'stale', 'not-idle', 'compacting', 'busy', 'work-unknown', 'typing', 'in-flight', 'check-in',
  'not-ready', 'capped', 'api-error', 'usage-freeze', 'restart-hold', 'handoff', 'in-progress', 'unreachable', 'worker-unavailable']);
/** What "close anyway" cannot help: the close never reaches the session, or it is not the owner's to waive from a card. */
const NOT_ANYWAY = Object.freeze(['viewer', 'favorite', 'owner', 'old-server', 'not-in-scan', 'unreachable', 'no-such-server', 'no stored token', 'worker-unavailable', 'restart-hold', 'handoff', 'in-progress', 'handed-off']);

/** What ends the card at the first Approve (#763): the close cannot be done from here and pressing again changes nothing, so it never comes
 *  back with the same words. Fixed there (an update, a link), it is asked for again. */
const LASTING = Object.freeze(['viewer', 'favorite', 'owner', 'old-server', 'no-such-server', 'no stored token', 'handed-off']);

/** #966 - what "close anyway" waives: every code of the close gate (lib/closeout.js closeRefusal) an owner can waive, whatever reason
 *  brought the card back. The gate answers ONE reason at a time, so waiving only the one that was read brought the card back with the next,
 *  press after press; and a session with text in its box can never be asked to close out, so its `draft` alone never closed it. */
const ANYWAY = Object.freeze(['draft', 'live-work', 'live-child', 'work-unknown', 'open-asks', 'successor-gone', 'not-done', 'not-clean', 'not-idle', 'compacting']);

/** #966 - a session that reports done and cannot answer the close-out question is closed all the same: the owner's one press is enough.
 *  UNASKED: it cannot be asked, or was and did not answer. UNASKED_LATE: it could not be so far; closed once the wait is over. Never here:
 *  what the owner must see first (`waiting`: a question for them on its screen; `blocked`, `not-done`, running work...). */
const UNASKED = Object.freeze(['no-answer', 'draft', 'menu', 'blocked-prompt', 'no-agent', 'agent-gone', 'capped', 'usage-freeze']);
const UNASKED_LATE = Object.freeze(['asked', 'not-clean', 'stale', 'not-ready', 'api-error', 'typing', 'in-flight', 'check-in', 'busy']);
/** What closing target [n] of card [k] unasked waives after refusal [why], or null: it is not closed that way. The gate still checks
 *  everything else at the kill. Unsent text is waived only when it was there when the card was filed (the card says so): text begun
 *  since comes back once instead. */
function unaskedWaive(why, k, n, { now, cfg }) {
  if (!n || !(UNASKED.includes(why) || (UNASKED_LATE.includes(why) && !waitsOut(why, k, { now, cfg })))) return null;
  const said = n.composerDraft && n.composerDraft.since <= k.at;
  if (why === 'draft' && !said) return null;
  return [...new Set(['not-clean', ...(said ? ['draft'] : []), ...standingWaive(n)])];
}

/** The sessions the owner kept open: they approved a close and then took it back, within a day. R5 neither asks nor closes them
 *  (it would close one minutes later, once the answer to the question the approval put comes back clean). */
const KEPT_MS = 24 * 60 * 60 * 1000;
function keptOpen(cards, now) {
  return Object.values(cards || {}).filter((k) => k && k.cls === 'close-request' && k.decision === 'dismiss' && (k.closing || k.stopped) && now - (k.decidedAt || 0) < KEPT_MS)
    .map((k) => k.sessionId);
}

/** What an approved close does now about target [n] (its node in scan [graph], or null): `{close: closeoutAt}`, `{ask: expectWaitAt}`
 *  (type the close-out question), `{leftover: true}` (a hand-off's leftover: closed with no close-out, standingWaive), or
 *  `{why, left?}`. [asks]: how often this approval asked it already. */
function closeStep(n, { now, cfg, asks = 0, graph = null }) {
  if (!n) return { why: 'not-in-scan' };
  const standing = n.handedOff ? handedOffRefusal(n, graph) : filingRefusal(n);
  if (standing) return { why: standing };
  if (n.handedOff) return { leftover: true };
  const r = closeoutLib.recordOf(n.closeout);
  if (r && r.state === 'clean') {
    const held = closeoutLib.sharedPrHold(n, graph && graph.nodes, Boolean(graph && graph.complete));
    if (held) return held.why === 'owner-unknown' ? { why: 'work-unknown' } : { why: 'blocked', left: held.left };
    return { close: r.at };
  }
  if (r && r.state === 'blocked') return { why: 'blocked', left: r.left };
  if (r) return { why: now - r.askedAt > cfg.closingMs ? 'no-answer' : 'asked' };
  if (asks >= cfg.maxAsks) return { why: 'no-answer' };
  return { ask: Number.isFinite(n.wait && n.wait.at) ? n.wait.at : null };
}

/** Whether refusal [why] is waited out, for card [k] approved (`k.closing`, or just now) at [now]. */
function waitsOut(why, k, { now, cfg }) {
  return WAITS.includes(why) && !(Number.isFinite(k.closing) && now - k.closing > cfg.closingMs);
}

/** What stopped an approved close, as the owner reads it, or null when only the general refusal text says it.
 *  [left] is the session's own words (lib/closeout.js recordOf: one line, cut). */
function stoppedText(why, left = '') {
  switch (why) {
    case 'blocked': return `Not closed: it says something is still open: ${left || 'it did not say what'}`;
    case 'asked':
    case 'not-clean':
    case 'no-answer': return 'Not closed: it was asked whether anything is left open, and has not answered yet.';
    case 'not-done': return 'Not closed: it is not finished any more. It started, or waits on, something new.';
    case 'changed': return 'Not closed: it has started something new since you read this card.';
    case 'viewer':
    case 'favorite':
    case 'owner':
    case 'old-server': return 'Not closed: its machine runs an older version that does not know your approval. Update it, or close the session there.';
    case 'successor-gone': return 'Not closed: the session that took over its work is not running any more, so this one may be all that is left of it.';
    case 'open-asks': return 'Not closed: it still holds decisions for you.';
    case 'draft': return 'Not closed: there is unsent text in its box.';
    case 'live-work': return 'Not closed: something is still running in it.';
    case 'live-child': return 'Not closed: a session it started is still open.';
    case 'waiting': return 'Not closed: it has a question open for you.';
    case 'menu': return 'Not closed: a menu is open on its screen, so it could not be asked whether anything is left open.';
    case 'blocked-prompt': return 'Not closed: its screen waits for an answer, so it could not be asked whether anything is left open.';
    case 'no-agent':
    case 'agent-gone': return 'Not closed: its agent has exited, so it cannot say whether anything is left open.';
    default: return null;
  }
}

/** A refusal that means the close never reached the session, in plain words ("nothing was closed"), or null for any
 *  other: lib/supervisor-cases.js refusalText says those, and its three `nothing was sent` lines are the other
 *  classes'. [why] is what supervisorClose answered, [server] the session's machine. */
function nothingClosedText(why, server = null) {
  const srv = server ? oneLine(server, 60) : null;
  if (why === 'unreachable') return `${srv || 'Its machine'} did not answer, so nothing was closed. Try again later.`;
  if (why === 'no-such-server') return `${srv || 'Its machine'} is not in this server's cluster list, so nothing was closed. Try again later.`;
  if (why === 'no stored token') return `This server holds no token for ${srv || 'that machine'}, so nothing was closed. Try again later.`;
  return null;
}

module.exports = { KEYS, parseRequest, familyRefusal, filingRefusal, ownersCall, aloneText, standingWaive, pendingFor, cardText, closeoutWord, doesOf, statusOf, WAITS, NOT_ANYWAY, ANYWAY, LASTING, unaskedWaive, keptOpen, closeStep, waitsOut, stoppedText, nothingClosedText };
