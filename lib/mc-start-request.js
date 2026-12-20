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
/** The card classes that are a REQUEST of an agent to the owner, each with its own allowance: only the owner's
 *  Approve acts on one, never the credential that asked, and it expires (TTL_MS). `message`: lib/mc-message-request.js (#756). */
const REQUEST_CLASSES = Object.freeze({
  start: Object.freeze({ noun: 'start requests', pending: PENDING_MAX, perHour: PER_HOUR_MAX }),
  message: Object.freeze({ noun: 'message requests', pending: 5, perHour: 30 }),
});
const isRequest = (k) => Boolean(k && Object.prototype.hasOwnProperty.call(REQUEST_CLASSES, k.cls));
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The task rides in the launch command (no one is there to paste it): Start work's own limit. */
const TASK_MAX = 500;
/** No `subjects`: a work item's tracker title would ride into the new session's first prompt, and the
 *  card could not show it (anyone can write a title on a public tracker). The task is the whole prompt. */
const KEYS = Object.freeze(['project', 'server', 'task', 'from']);

/** The request body: `{project, server, task, from}`, nothing else. `from` is the asking session (its
 *  card hangs on it). Returns `{value: {start, from}}` or `{error}`; `start` is the body POST
 *  /api/mc/start takes, which the server then checks as Start work does. */
function parseRequest(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: a start request takes ${KEYS.join(', ')}` };
  if (typeof b.from !== 'string' || !SESSION_ID_RE.test(b.from)) return { error: 'from is required: the id of the session that asks' };
  if (typeof b.task !== 'string' || !b.task.trim()) return { error: 'task is required: what the new session should do, in words' };
  if (b.task.trim().length > TASK_MAX) return { error: `task must be at most ${TASK_MAX} characters` };
  const start = { project: b.project, server: b.server, brief: b.task.trim(), paste: false };
  return { value: { start, from: b.from.toLowerCase() } };
}

/** Why a new request of class [cls] is refused now ([cards] the supervisor's card store), or null. */
function rateRefusal(cards, now, cls = 'start') {
  const max = REQUEST_CLASSES[cls];
  const mine = Object.values(cards || {}).filter((k) => k && k.cls === cls);
  const pending = mine.filter((k) => !k.decision && !expired(k, now)).length;
  if (pending >= max.pending) return `${pending} ${max.noun} already wait for the owner: wait for an answer first`;
  const lastHour = mine.filter((k) => Number.isFinite(k.at) && now - k.at < 60 * 60 * 1000).length;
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

/** The card's own fields for checked request [start] (`checked`: Start work's check answer, which
 *  names the project and the machine) asked by session [n] with credential [label]: `{text, why, start}`.
 *  `from` is the caller's own word, so the card also names the credential that filed it. */
function cardOf(start, checked, n, label = null) {
  // The whole task: the brief Approve runs is this text, so the owner reads all of what will run (never a cut of it).
  const task = safeText(start.brief, TASK_MAX);
  const where = `${checked.server} in ${checked.projectName}`;
  return {
    text: `Start a session on ${where}: ${task}`,
    why: `Asked by "${safeText(n.name || n.id.slice(0, 8), 60)}"${label ? ` (filed with credential "${safeText(label, 40)}")` : ''}. Nothing starts unless you approve.`,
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

module.exports = { TTL_MS, SESSION_ID_RE, REQUEST_CLASSES, isRequest, PENDING_MAX, PER_HOUR_MAX, TASK_MAX, parseRequest, rateRefusal, expired, askerKey, canApprove, peerMayHaveActed, cardOf, statusOf };
