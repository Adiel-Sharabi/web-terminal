'use strict';
// #756 - a message REQUEST: an agent that may not type into a session (the Duet bridge, which reads text other
// people wrote) asks, and only the owner's Approve types it, once. POST /api/mc/message-request files it as the
// supervisor's `message` card on the authority. The card hangs on the session it is FOR, and its text is the
// message, so Approve and "Edit, then send" are the paths every typing card takes (POST /api/supervisor/cards/:id
// -> the gated prompt, lib/safe-prompt.js). The allowance, the expiry and "the credential that asked never
// approves" are the start request's (lib/mc-start-request.js). docs/mission-control.md "Message requests".
//
// #763 - ONE Approve sends it. A session that cannot take it at that moment (it is working, it waits for an answer, unsent
// text stands in its box, its machine is away) keeps the message approved, and every scan tries again (server.js mcSendings).
// It comes back to the owner once, with why, when the reason cannot clear by itself or an hour has passed since the press.
//
// Pure: the server passes the rows and the clock.
const { promptOf } = require('./safe-prompt');
const { hides, visible } = require('./visible-text');
const { BY, isAlone } = require('./mc-no-approve');
const { turnEndedAt } = require('./handoff');
const { SESSION_ID_RE, TTL_MS, WAITS_FOR, expired, expiresAt, parseFrom } = require('./mc-start-request');

const KEYS = Object.freeze(['session', 'text', 'answer', 'from']);
/** The request body: `{session, text, answer, from}`, nothing else. `answer: true` (#763): the text is the owner's own answer to that session, so it
 *  waits for their Approve, unless they let Duet pass their answers on (`answer`, lib/mc-no-approve.js), and is typed as their word. [session] is the session to type into, [from] the one
 *  that asks: full ids. A [scoped] credential (#769) may leave `from` out (#771; `from` is then null): the card names
 *  the credential alone. The text is checked as the gated prompt will check it, so what is filed can be typed.
 *  Returns `{value: {session, text, from}}` or `{error}`. */
function parseRequest(body, { scoped = false } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: a message request takes ${KEYS.join(', ')}` };
  if (typeof b.session !== 'string' || !SESSION_ID_RE.test(b.session)) return { error: 'session is required: the id of the session to write to' };
  const f = parseFrom(b, scoped);
  if (f.error) return { error: f.error };
  const session = b.session.toLowerCase(), from = f.from;
  if (session === from) return { error: 'a session cannot ask to write to itself' };
  const p = promptOf({ text: b.text });
  if (p.error) return { error: p.error };
  if (hides(b.text)) return { error: 'text must not hold hidden or direction-changing characters' };
  if (b.answer !== undefined && typeof b.answer !== 'boolean') return { error: 'answer must be true or left out' };
  return { value: { session, text: b.text.trim(), from, ...(b.answer ? { answer: true } : {}) } };
}

/** What GET /api/mc/message-request/:id answers for message card [k] at [now]. [acting]: a decision is being carried
 *  out right now, so it is not expired whatever the clock says (it may be being sent). `approved` while an approved message
 *  waits for its session (`waitsFor`: why, a refusal code); `unsent` when it came back to the owner. Never the text. */
function statusOf(k, now, acting = false) {
  const base = { id: k.id, server: k.server || null, session: { sessionId: k.sessionId, name: k.name || null } };
  if (!k.decision) {
    if (!acting && expired(k, now)) return { ...base, status: 'expired' };
    return { ...base, status: 'pending', expiresAt: expiresAt(k), ...(k.sending ? { approved: true, waitsFor: k.sending.why } : {}), ...(isAlone(k) ? { withoutApprove: true } : {}), ...(k.stopped ? { unsent: k.stopped.why, ...(k.sendingBy === BY ? { withoutApprove: true } : {}) } : {}), ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  }
  // `send`: the owner sent words of their own instead. 'uncertain': it went out and no answer came, so it may have landed.
  if (k.decision === 'approve' || k.decision === 'send') {
    return { ...base, status: k.outcome === 'uncertain' ? 'uncertain' : 'sent', edited: k.decision === 'send', ...(k.withoutApprove ? { withoutApprove: true } : {}) };
  }
  if (k.decision === 'retire') return { ...base, status: k.outcome === 'expired' ? 'expired' : 'withdrawn', reason: k.outcome || null, ...(k.withoutApprove ? { withoutApprove: true } : {}), ...(k.note ? { said: k.note } : {}) };
  return { ...base, status: 'dismissed' };
}

/** Why message card [k]'s session cannot take a prompt, as its node [n] in the last scan shows it (null: not in it), or null
 *  when it may: a retry asks the session's own server only then. That server has the last word either way. */
function scanBlock(n) {
  if (!n) return 'not-in-scan';
  if (n.status === 'waiting') return 'waiting';
  // `working` with its own turn over: only its helpers run, and it can take a message (lib/safe-prompt.js `turnOver`).
  if (n.status && n.status !== 'idle' && !(n.status === 'working' && turnEndedAt(n) !== null)) return 'not-idle';
  return n.composerDraft ? 'draft' : null;
}

/** Whether refusal [why] of an approved message is waited out: it clears by itself, or once the owner acts in that session,
 *  and the press ([since]) is under an hour old at [now]. An unknown code is never waited on: it comes back with its words. */
function waitsOut(why, since, now) {
  return Object.prototype.hasOwnProperty.call(WAITS_FOR, why) && now - since < TTL_MS;
}

/** What ends the card (#763): the session can never take a message again, or its machine cannot be reached from here at all, so another
 *  Approve would only come back with the same words. */
const LASTING = Object.freeze(['handed-off', 'no-agent', 'agent-gone', 'no-such-server', 'no stored token']);

/** Why a message for scan node [n] is refused AT FILING: `{error, refused, successor?}`, or null. A session that handed off takes no prompt
 *  (lib/check-in.js handoffBlock), whoever approves it: the asker is told which session goes on with the work, and the owner gets no card. */
function filingRefusal(n) {
  if (n.handoffBlock !== 'handed-off') return null;
  const to = n.handedOff && n.handedOff.to;
  return { refused: 'handed-off', ...(to ? { successor: to } : {}),
    error: `that session takes no more messages: ${to ? `it handed its work to ${to}. Write to that one, or ask to close this one` : 'its hand-off to a new session did not finish. The owner can go on in it'}` };
}

/** What an approved message that came back says: refused with [why], and [refusal] is that code in plain words. */
function unsentText(why, refusal) {
  return WAITS_FOR[why] ? `Not sent: for an hour the session could not take it (${WAITS_FOR[why]}).` : `Not sent. ${refusal}`;
}

module.exports = { parseRequest, statusOf, scanBlock, waitsOut, LASTING, filingRefusal, unsentText, hides, visible };
