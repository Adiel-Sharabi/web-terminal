'use strict';
// #739 - a start REQUEST: Start work (lib/mc-start.js, POST /api/mc/start) that waits for the
// owner. POST /api/mc/start-request files it as the supervisor's `start` card on the authority;
// only the owner's Approve on that card (POST /api/supervisor/cards/:id) runs Start work, once.
// The caller's own word that the owner agreed counts for nothing: the server starts on Approve
// only, and never on the credential that asked. docs/mission-control.md "Start requests".
//
// Pure: the server passes the cards, the clock and the caller's identity.
const crypto = require('crypto');
const { safeText } = require('./mc-start');

/** A request the owner does not answer in this long can no longer be approved. WT_START_REQUEST_TTL_MS
 *  is the test rig's way to age one (never below a second). */
const TTL_MS = (() => { const t = Number(process.env.WT_START_REQUEST_TTL_MS); return Number.isFinite(t) && t >= 1000 ? t : 60 * 60 * 1000; })();
/** At most this many requests wait at once, and this many are filed in an hour. */
const PENDING_MAX = 3;
const PER_HOUR_MAX = 10;
/** The card classes that are a REQUEST of an agent to the owner: only the owner's Approve acts on one, never the
 *  credential that asked, and it expires (TTL_MS). ONE table, ONE gate (requestRefusal below), so a class added here
 *  gets both checks; tests/mc-request-gate.spec.js walks every entry. Per class:
 *    noun, pending, perHour   its own allowance (rateRefusal)
 *    word, key, nothing       how a refusal reads: "This <word> request expired, so <nothing>." under answer key <key>
 *    unless                   the end of the card's `why`
 *    decisions, refusal       what its card takes, and what a decision it does not take is answered (decisionRefusal)
 *  `message`: lib/mc-message-request.js (#756). `close-request`: lib/mc-close-request.js (#771). `ado-change`: lib/mc-ado-request.js (#777); the supervisor's own R5
 *  card (cls `close`, #469) is NOT a request: it has no asker, and the owner's Approve on it never expires. */
const REQUEST_CLASSES = Object.freeze({
  start: Object.freeze({ noun: 'start requests', pending: PENDING_MAX, perHour: PER_HOUR_MAX,
    word: 'start', key: 'started', nothing: 'nothing was started', unless: 'Nothing starts unless you approve.',
    decisions: Object.freeze(['approve', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'a start request is approved, put off or dismissed', reason: 'A start request can only be approved, put off or dismissed.' }) }),
  message: Object.freeze({ noun: 'message requests', pending: 5, perHour: 30,
    word: 'message', key: 'delivered', nothing: 'nothing was sent', unless: 'Nothing is sent unless you approve.',
    decisions: Object.freeze(['approve', 'send', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'a message request is approved, edited, put off or dismissed', reason: 'A message request can be approved, sent in your own words, put off or dismissed.' }) }),
  'close-request': Object.freeze({ noun: 'close requests', pending: 5, perHour: 20,
    word: 'close', key: 'closed', nothing: 'nothing was closed', unless: 'Nothing is closed unless you approve.',
    decisions: Object.freeze(['approve', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'a close request is approved, put off or dismissed', reason: 'A close request can only be approved, put off or dismissed.' }) }),
  'ado-change': Object.freeze({ noun: 'Azure DevOps requests', pending: 5, perHour: 20,
    word: 'Azure DevOps change', key: 'applied', nothing: 'nothing was changed in Azure DevOps', unless: 'Nothing changes in Azure DevOps unless you approve.',
    decisions: Object.freeze(['approve', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'an Azure DevOps request is approved, put off or dismissed', reason: 'An Azure DevOps request can only be approved, put off or dismissed.' }) }),
});
const isRequest = (k) => Boolean(k && Object.prototype.hasOwnProperty.call(REQUEST_CLASSES, k.cls));
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The task rides in the launch command (no one is there to paste it): Start work's own limit. */
const TASK_MAX = 500;
/** No `subjects`: a work item's tracker title would ride into the new session's first prompt, and the
 *  card could not show it (anyone can write a title on a public tracker). The task is the whole prompt. */
const KEYS = Object.freeze(['project', 'server', 'task', 'from']);

/** `from`, the session that asks, read off request body [b] for every request class: `{from}` (lowercased; null when a
 *  [scoped] credential left it out) or `{error}`. `from` is the caller's own word, so it is a name for the card and no
 *  proof of anything. A full bearer or a cookie must send it (#739, #756); a scoped credential (#769) may leave it out
 *  (#771: a bridge with no asking session), and then the card names the credential alone. */
function parseFrom(b, scoped = false) {
  if (scoped && b.from === undefined) return { from: null };
  if (typeof b.from !== 'string' || !SESSION_ID_RE.test(b.from)) {
    return { error: scoped ? 'from must be the id of the session that asks, or left out' : 'from is required: the id of the session that asks' };
  }
  return { from: b.from.toLowerCase() };
}

/** The request body: `{project, server, task, from}`, nothing else. `from` is the asking session (its
 *  card hangs on it; see parseFrom for when it may be left out). Returns `{value: {start, from}}` or `{error}`;
 *  `start` is the body POST /api/mc/start takes, which the server then checks as Start work does. */
function parseRequest(body, { scoped = false } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: a start request takes ${KEYS.join(', ')}` };
  const f = parseFrom(b, scoped);
  if (f.error) return { error: f.error };
  if (typeof b.task !== 'string' || !b.task.trim()) return { error: 'task is required: what the new session should do, in words' };
  if (b.task.trim().length > TASK_MAX) return { error: `task must be at most ${TASK_MAX} characters` };
  const start = { project: b.project, server: b.server, brief: b.task.trim(), paste: false };
  return { value: { start, from: f.from } };
}

/** Why a new request of class [cls] is refused now ([cards] the supervisor's card store), or null. */
function rateRefusal(cards, now, cls = 'start') {
  const max = REQUEST_CLASSES[cls];
  const mine = Object.values(cards || {}).filter((k) => k && k.cls === cls);
  const pending = mine.filter((k) => !k.decision && !expired(k, now)).length;
  if (pending >= max.pending) return `${pending} ${max.noun} already wait for the owner: wait for an answer first`;
  // #777: a `recard` is the owner's own change shown again after the item moved, never the asker's new request.
  const lastHour = mine.filter((k) => !k.recard && Number.isFinite(k.at) && now - k.at < 60 * 60 * 1000).length;
  if (lastHour >= max.perHour) return `${lastHour} ${max.noun} in the last hour: try again later`;
  return null;
}

/** Whether request card [k] can no longer be approved. */
function expired(k, now) {
  return isRequest(k) && Number.isFinite(k.at) && now - k.at >= TTL_MS;
}

/** Who asked, as stored on the card: a one-way key of the caller's identity (never the token). */
function askerKey(identity) {
  if (typeof identity !== 'string' || !identity) return null;
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

/** A request card's `why`: who asked, for request class [cls]. [asker] is the asking session's row, or null when a
 *  credential asked with no session (#771); [label] is the credential that filed it. `from` is the caller's own word,
 *  so the card also names the credential. The label is the owner's own, but cut and one-lined all the same. */
function askedWhy(cls, asker, label = null) {
  const unless = REQUEST_CLASSES[cls].unless;
  const cred = label ? safeText(label, 40) : '';
  if (!asker) return `Asked by ${cred ? `credential "${cred}"` : 'an unnamed credential'}. ${unless}`;
  return `Asked by "${safeText(asker.name || asker.id.slice(0, 8), 60)}"${cred ? ` (filed with credential "${cred}")` : ''}. ${unless}`;
}

/** The card's own fields for checked request [start] (`checked`: Start work's check answer, which
 *  names the project and the machine) asked by session [n] (null: none) with credential [label]: `{text, why, start}`. */
function cardOf(start, checked, n, label = null) {
  // The whole task: the brief Approve runs is this text, so the owner reads all of what will run (never a cut of it).
  const task = safeText(start.brief, TASK_MAX);
  const where = `${checked.server} in ${checked.projectName}`;
  return {
    text: `Start a session on ${where}: ${task}`,
    why: askedWhy('start', n, label),
    start: { body: start, project: checked.project, projectName: checked.projectName, server: checked.server, task, command: checked.command },
  };
}

/** A peer was asked to ACT (start a session, type a prompt) and did not say it had: could it have, anyway?
 *  [err] is what clusterFetch threw, [status] what the peer answered. A connection that was refused never
 *  reached it, and a plain refusal (a 4xx, its restart hold 503) did nothing. A timeout or a cut connection,
 *  a server error, or a success that does not say it did may have: the caller then records `uncertain`
 *  (a second Approve must never act a second time). What cannot be read counts as "may have". */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
function peerMayHaveActed({ err = null, status = null } = {}) {
  if (err) return !NOT_SENT_CODES.has(err.code);
  if (!Number.isInteger(status)) return true;
  if (status === 503) return false;
  return status < 300 || status >= 500;
}

/** Whether the caller with identity key [me] may approve a request that [askedBy] filed: both known, and not the same
 *  (the credential that asked never approves; an unknown one on either side is no proof it is the owner). */
function canApprove(askedBy, me) {
  return Boolean(askedBy && me && askedBy !== me);
}

/** THE request gate (#771): whether decision [decision] by the caller with identity key [me] on request card [card] is
 *  refused now, at [now]. Only an approve (or `send`: the owner's own words typed in its place) acts on a request, so
 *  only those are gated; every other decision, and a card that is no request, answers null. A refusal is
 *  `{status, json}` (the answer, keyed by the class's own `key`), with `retire` when the card can never apply again.
 *  Order: expired first (the clock is no one's opinion), then the asker (unknown on either side is no proof of the
 *  owner). The route calls this ONCE, before any class's own work: no class keeps a copy. */
function requestRefusal({ card, me, now, decision }) {
  if (!isRequest(card) || (decision !== 'approve' && decision !== 'send')) return null;
  const c = REQUEST_CLASSES[card.cls];
  if (expired(card, now)) {
    return { status: 409, retire: 'expired',
      json: { [c.key]: false, refused: 'expired', reason: `This ${c.word} request expired, so ${c.nothing}. Ask again.`, retired: true } };
  }
  if (!canApprove(card.askedBy, me)) {
    return { status: 403, json: { [c.key]: false, refused: 'asker', reason: `The caller that asked for this ${c.word} cannot approve it. Approve it in the app.` } };
  }
  return null;
}

/** A decision that request class of [card] does not take (`send` or `tell` where its table does not list it), as
 *  `{status: 400, json}`; null when the class takes it, or [card] is no request. Unknown decisions are the route's. */
function decisionRefusal(card, decision) {
  if (!isRequest(card) || (decision !== 'send' && decision !== 'tell')) return null;
  const c = REQUEST_CLASSES[card.cls];
  return c.decisions.includes(decision) ? null : { status: 400, json: { ...c.refusal } };
}

/** What GET /api/mc/start-request/:id answers for start card [k] at [now]. [acting]: an Approve is being carried
 *  out right now, so it is not expired whatever the clock says. */
function statusOf(k, now, acting = false) {
  const base = { id: k.id, server: k.start ? k.start.server : null, project: k.start ? k.start.project : null };
  if (!k.decision) {
    if (!acting && expired(k, now)) return { ...base, status: 'expired' };
    return { ...base, status: 'pending', expiresAt: (k.at || 0) + TTL_MS, ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  }
  // 'uncertain': Approve ran but the machine did not answer, so the session may exist (never "nothing started").
  if (k.decision === 'approve' && k.outcome === 'uncertain') return { ...base, status: 'uncertain' };
  if (k.decision === 'approve') return { ...base, status: 'started', session: k.started || null };
  if (k.decision === 'retire') return { ...base, status: k.outcome === 'expired' ? 'expired' : 'withdrawn', reason: k.outcome || null };
  return { ...base, status: 'dismissed' };
}

/// #829 - Later on a request: how long, and how long before its expiry it must be back. A card hidden until after it
/// expires is a silent dismissal, and every other Later is at least an hour, the whole life of a request.
const LATER_MS = 15 * 60 * 1000;
const LATER_MARGIN_MS = 5 * 60 * 1000;
const LATER_MIN_MS = 60 * 1000;
/** When request [card] put off at [now] is back, or null: too close to its expiry to put off. */
function laterUntil(card, now) {
  const until = Math.min(now + LATER_MS, (card.at || 0) + TTL_MS - LATER_MARGIN_MS);
  return until - now >= LATER_MIN_MS ? until : null;
}

/** #829 - what the app's pop-up needs of request [card] beyond the card itself. `asker`: the asking session's name or
 *  the credential's (the caller's own word, one line); `on`: the machine Approve acts on; `canSend`: whether the
 *  owner's own words may be typed in place of the request's. */
function requestView(card) {
  const on = (card.cls === 'start' && card.start && card.start.server) || card.server || null;
  return { asker: card.asker || null, on, expiresAt: (card.at || 0) + TTL_MS, canSend: REQUEST_CLASSES[card.cls].decisions.includes('send') };
}

/** #829 - what a phone alert about request [card] names (lib/fcm.js): ids and the class, never its words. */
function pushData(card) {
  return { requestId: card.id, requestClass: card.cls, askerId: card.askerId || null, expiresAt: (card.at || 0) + TTL_MS };
}

/** #829 - the asking session [asker] (a scan row, or null) or credential [label], as the card keeps it. */
function askerFields(asker, label = null) {
  if (asker) return { askerId: asker.id, asker: safeText(asker.name || asker.id.slice(0, 8), 60) };
  return { askerId: null, asker: label ? safeText(label, 40) : null };
}

module.exports = { laterUntil, requestView, pushData, askerFields, TTL_MS, SESSION_ID_RE, REQUEST_CLASSES, isRequest, PENDING_MAX, PER_HOUR_MAX, TASK_MAX, parseFrom, parseRequest, rateRefusal, expired, askerKey, canApprove, requestRefusal, decisionRefusal, peerMayHaveActed, askedWhy, cardOf, statusOf };
