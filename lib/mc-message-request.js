'use strict';
// #756 - a message REQUEST: an agent that may not type into a session (the Duet bridge, which reads text other
// people wrote) asks, and only the owner's Approve types it, once. POST /api/mc/message-request files it as the
// supervisor's `message` card on the authority. The card hangs on the session it is FOR, and its text is the
// message, so Approve and "Edit, then send" are the paths every typing card takes (POST /api/supervisor/cards/:id
// -> the gated prompt, lib/safe-prompt.js). The allowance, the expiry and "the credential that asked never
// approves" are the start request's (lib/mc-start-request.js). docs/mission-control.md "Message requests".
//
// Pure: the server passes the rows and the clock.
const { promptOf } = require('./safe-prompt');
const { hides, visible } = require('./visible-text');
const { SESSION_ID_RE, expired, expiresAt, parseFrom } = require('./mc-start-request');

const KEYS = Object.freeze(['session', 'text', 'from']);
/** The request body: `{session, text, from}`, nothing else. [session] is the session to type into, [from] the one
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
  return { value: { session, text: b.text.trim(), from } };
}

/** What GET /api/mc/message-request/:id answers for message card [k] at [now]. [acting]: a decision is being carried
 *  out right now, so it is not expired whatever the clock says (it may be being sent). */
function statusOf(k, now, acting = false) {
  const base = { id: k.id, server: k.server || null, session: { sessionId: k.sessionId, name: k.name || null } };
  if (!k.decision) {
    if (!acting && expired(k, now)) return { ...base, status: 'expired' };
    return { ...base, status: 'pending', expiresAt: expiresAt(k), ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  }
  // `send`: the owner sent words of their own instead. 'uncertain': it went out and no answer came, so it may have landed.
  if (k.decision === 'approve' || k.decision === 'send') {
    return { ...base, status: k.outcome === 'uncertain' ? 'uncertain' : 'sent', edited: k.decision === 'send' };
  }
  if (k.decision === 'retire') return { ...base, status: k.outcome === 'expired' ? 'expired' : 'withdrawn', reason: k.outcome || null };
  return { ...base, status: 'dismissed' };
}

module.exports = { parseRequest, statusOf, hides, visible };
